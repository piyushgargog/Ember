//! Doing what a reply says (what `app/src/screens/Assistant.tsx` does with it). New things are saved and changes made
//! at once, all under one Undo. Only moving things to Trash waits for the user's yes.
use serde_json::{Value, json};

use super::{
    Env, Proposal,
    agent::{AgentPlan, apply_plan},
    app_actions::{Run, SettingKey, apply_setting, check_setting},
    assistant::Reply,
    record_actions::apply_record_action,
    task_commands::{TaskChange, apply_task_change},
    text::{id, private, record_name, when_text},
};
use crate::{
    Error, Record, Result, Vault,
    jsval::{number_text, show, truthy},
    vault::Undo,
};

/// What was done.
pub struct Done {
    /// The ids of the new records, one for each saved proposal.
    pub saved: Vec<String>,
    /// One line for each change made.
    pub labels: Vec<String>,
    /// Takes back every record saved or changed, with [`Vault::undo`].
    pub undo: Undo,
    /// Give this to [`Vault::update_settings`] to take the settings back.
    pub settings_undo: Record,
    /// The new value of the device's "read bank SMS" switch, which is not part of the vault.
    pub sms_auto: Option<bool>,
    /// Jobs and screens for the app to carry out.
    pub runs: Vec<Run>,
    /// Why a setting was not changed.
    pub notes: Vec<String>,
    /// What still needs the user: a choice between several records, a time window, or a yes before deleting.
    pub pending: Reply,
}

fn new_id() -> Result<String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).map_err(|_| Error::invalid("No randomness"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// A new record with the defaults of its kind (`app/src/lib/blank.ts`). `None` for a kind the assistant may not add.
pub fn new_record(kind: &str, fields: &Record, id: &str, now: i64) -> Option<Record> {
    let defaults = match kind {
        "task" => {
            json!({ "title": "", "remind": true, "repeat": "none", "priority": "normal", "done": false })
        }
        "note" => {
            json!({ "title": "", "body": "", "checklist": [], "tags": [], "attachments": [] })
        }
        "bill" => {
            json!({ "title": "", "due": now + 86_400_000, "repeat": "monthly", "remindDaysBefore": 1, "history": [] })
        }
        "date" => {
            json!({ "title": "", "date": now, "kind": "birthday", "yearly": true, "remindDaysBefore": 1 })
        }
        "item" => json!({ "title": "", "place": "", "attachments": [] }),
        "expense" => {
            json!({ "title": "", "amount": null, "kind": "spent", "category": "Other", "at": now, "source": "manual" })
        }
        "med" => json!({ "name": "", "times": ["09:00"], "active": true, "taken": {} }),
        _ => return None,
    };
    let mut record = Record::new();
    record.insert("id".into(), id.into());
    record.insert("createdAt".into(), now.into());
    record.insert("updatedAt".into(), now.into());
    record.insert("type".into(), kind.into());
    if let Value::Object(defaults) = defaults {
        record.extend(defaults);
    }
    for (key, value) in fields {
        // The fields come from words someone typed or the model wrote: they cannot choose what the record is.
        let fixed = [
            "id",
            "type",
            "createdAt",
            "updatedAt",
            "secret",
            "secureSpace",
            "deletedAt",
        ];
        if !fixed.contains(&key.as_str()) {
            record.insert(key.clone(), value.clone());
        }
    }
    if record.get("amount").is_some_and(Value::is_null) {
        record.shift_remove("amount");
    }
    Some(record)
}

/// A series of reminders still missing its hours waits for them.
fn waits(proposal: &Proposal) -> bool {
    let every = proposal.fields.get("every");
    truthy(every) && !truthy(every.and_then(|every| every.get("from")))
}

fn act(
    vault: &mut Vault,
    reply: &Reply,
    env: &Env,
    done: &mut Vec<String>,
    labels: &mut Vec<String>,
    pending: &mut Reply,
) -> Result<()> {
    for proposal in &reply.proposals {
        if waits(proposal) {
            pending.proposals.push(proposal.clone());
            continue;
        }
        let id = new_id()?;
        let record = new_record(&proposal.kind, &proposal.fields, &id, env.now)
            .ok_or_else(|| Error::invalid("The assistant cannot add this"))?;
        vault.save(record)?;
        done.push(id);
    }
    if let Some(plan) = &reply.task_plan {
        if let [task] = plan.choices.as_slice() {
            apply_task_change(vault, task, plan.change, env.now, env.zone)?;
            let name = show(task.get("title"));
            labels.push(match plan.change {
                TaskChange::Complete => format!("{name}: done"),
                TaskChange::Reschedule { due } => {
                    format!("{name} → {}", when_text(due as f64, env.zone))
                }
            });
        } else {
            pending.task_plan = Some(plan.clone());
        }
    }
    if let Some(plan) = &reply.record_plan {
        let operation = plan.action.operation.as_str();
        match plan.matches.as_slice() {
            [record] if operation == "rename" || operation == "append_note" => {
                apply_record_action(vault, record, &plan.action, env.now)?;
                let name = record_name(record);
                let value = plan.action.value.clone().unwrap_or_default();
                labels.push(if operation == "rename" {
                    format!("{name} → {value}")
                } else {
                    format!("{name}: added to the note")
                });
            }
            _ => pending.record_plan = Some(plan.clone()),
        }
    }
    if let Some(plan) = &reply.repay_plan {
        let records = vault.records()?;
        let unchanged = plan.entries.iter().all(|entry| {
            records
                .get(id(entry))
                .is_some_and(|now| !private(now) && now.get("updatedAt") == entry.get("updatedAt"))
        });
        if !unchanged {
            return Err(Error::Changed);
        }
        let ids: Vec<&str> = plan.entries.iter().map(id).collect();
        vault.repay(&ids, plan.amount, env.now)?;
        let amount = number_text(plan.amount);
        labels.push(if plan.kind == "lent" {
            format!("{} → you: ₹{amount}", plan.person)
        } else {
            format!("You → {}: ₹{amount}", plan.person)
        });
    }
    if let Some(plan) = &reply.agent_plan {
        let (trash, safe): (Vec<_>, Vec<_>) = plan
            .changes
            .iter()
            .cloned()
            .partition(|c| c.step.action == "trash");
        apply_plan(vault, &safe, env)?;
        labels.extend(safe.iter().map(|c| c.label.clone()));
        if !trash.is_empty() {
            pending.agent_plan = Some(AgentPlan {
                changes: trash,
                skipped: plan.skipped.clone(),
            });
        }
    }
    Ok(())
}

/// Does what a reply says. When a record changed since it was read, nothing is changed at all.
///
/// Nothing is ever moved to Trash here: confirm `pending` with [`apply_plan`] or [`apply_record_action`].
pub fn carry_out(vault: &mut Vault, reply: &Reply, env: &Env) -> Result<Done> {
    let mut saved = Vec::new();
    let mut labels = Vec::new();
    let mut pending = Reply {
        used_model: reply.used_model,
        ..Reply::default()
    };
    let undo =
        vault.with_undo(|vault| act(vault, reply, env, &mut saved, &mut labels, &mut pending))?;
    let mut settings_undo = Record::new();
    let mut sms_auto = None;
    let mut notes = Vec::new();
    for setting in &reply.settings {
        match check_setting(setting) {
            Ok(change) => {
                if change.key == SettingKey::SmsAuto {
                    sms_auto = change.value.as_ref().and_then(Value::as_bool);
                }
                for (key, value) in apply_setting(vault, &change)?.unwrap_or_default() {
                    settings_undo.entry(key).or_insert(value);
                }
                labels.push(change.label);
            }
            Err(why) => notes.push(why),
        }
    }
    Ok(Done {
        saved,
        labels,
        undo,
        settings_undo,
        sms_auto,
        runs: reply.runs.clone(),
        notes,
        pending,
    })
}
