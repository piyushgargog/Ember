use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::VaultError;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelReply<'a> {
    pub reply: &'a str,
    pub proposals: Vec<&'a str>,
    pub action: Option<ModelAction>,
    pub reminder: Option<ModelReminder>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelReminder {
    title: String,
    after_seconds: u32,
}

impl ModelReminder {
    fn valid(&self) -> bool {
        !self.title.trim().is_empty()
            && self.title.chars().count() <= 256
            && (1..=31 * 86400).contains(&self.after_seconds)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Find,
    Edit,
    Rename,
    AppendNote,
    Trash,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum RecordKind {
    Task,
    Note,
    Bill,
    Date,
    Item,
    Expense,
    Med,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelAction {
    operation: Operation,
    query: String,
    kind: Option<RecordKind>,
    value: Option<String>,
}

impl ModelAction {
    fn valid(&self) -> bool {
        let query = self.query.trim();
        if query.len() > 512
            || (query.is_empty()
                && (!matches!(self.operation, Operation::Find) || self.kind.is_none()))
        {
            return false;
        }
        match self.operation {
            Operation::Rename | Operation::AppendNote => self
                .value
                .as_ref()
                .is_some_and(|value| !value.trim().is_empty() && value.len() <= 4096),
            _ => self.value.is_none(),
        }
    }
}

/// Read only supported output fields from the local model. Proposals still require confirmation.
pub fn model_reply(value: &Value) -> Option<ModelReply<'_>> {
    let object = value.as_object()?;
    let reply = object
        .get("reply")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let proposals = object
        .get("add")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.get("text").and_then(Value::as_str))
        .filter(|entry| !entry.trim().is_empty())
        .take(8)
        .collect();
    let action = object
        .get("action")
        .and_then(|action| match action {
            Value::String(operation) => ModelAction::deserialize(json!({
                "operation": operation,
                "query": object.get("query"),
                "kind": object.get("kind"),
                "value": object.get("value"),
            }))
            .ok(),
            _ => ModelAction::deserialize(action).ok(),
        })
        .filter(ModelAction::valid);
    let reminder = object
        .get("reminder")
        .and_then(|reminder| ModelReminder::deserialize(reminder).ok())
        .filter(ModelReminder::valid);
    Some(ModelReply {
        reply,
        proposals,
        action,
        reminder,
    })
}

type Versions = Map<String, Value>;

pub fn compare_versions(left: &Versions, right: &Versions) -> Result<&'static str, VaultError> {
    fn is_newer(left: &Versions, right: &Versions) -> Result<bool, VaultError> {
        let mut newer = false;
        for (device, value) in left {
            let left = counter(value)?;
            let right = right
                .get(device)
                .map(counter)
                .transpose()?
                .unwrap_or_default();
            newer |= left > right;
        }
        Ok(newer)
    }
    Ok(match (is_newer(left, right)?, is_newer(right, left)?) {
        (true, true) => "concurrent",
        (true, false) => "newer",
        (false, true) => "older",
        (false, false) => "same",
    })
}

fn counter(value: &Value) -> Result<u64, VaultError> {
    value
        .as_u64()
        .filter(|value| *value < (1 << 53))
        .ok_or(VaultError::InvalidEncoding)
}

pub fn merge_versions(mut left: Versions, right: Versions) -> Result<Versions, VaultError> {
    // Older clients use insertion order for conflict copy identifiers.
    for (device, value) in right {
        let incoming = counter(&value)?;
        let local = left
            .get(&device)
            .map(counter)
            .transpose()?
            .unwrap_or_default();
        left.insert(device, Value::from(incoming.max(local)));
    }
    Ok(left)
}

const NAG_MINUTES: i64 = 15;
const DAY_MILLIS: i64 = 86_400_000;
const MAX_PENDING: usize = 450;

#[derive(Deserialize)]
pub struct AlarmInput {
    key: String,
    at: i64,
    /// Ring again every 15 minutes until acknowledged. Interval reminders ring once.
    #[serde(default = "nag_by_default")]
    nag: bool,
}

fn nag_by_default() -> bool {
    true
}

#[derive(Serialize)]
pub struct Alarm {
    pub source: usize,
    pub id: u32,
    pub at: i64,
}

/// Use the same stable IDs as the installed Android receiver and old queued alarms.
pub fn alarm_id(key: &str) -> u32 {
    let hash = key.chars().fold(7i32, |hash, character| {
        let code_unit = character.encode_utf16(&mut [0; 2])[0] as i32;
        hash.wrapping_mul(31).wrapping_add(code_unit)
    });
    hash.unsigned_abs() % 1_999_999_000
}

pub fn plan_alarms(alerts: &[AlarmInput], protected: &BTreeSet<u32>, now: i64) -> Vec<Alarm> {
    let mut plan = Vec::new();
    for (source, alert) in alerts.iter().enumerate() {
        let count = if !alert.nag {
            1
        } else if alert.at.saturating_sub(now) > 3 * DAY_MILLIS {
            2
        } else {
            8
        };
        for repeat in 0..count {
            let at = alert.at.saturating_add(repeat * NAG_MINUTES * 60_000);
            let id = alarm_id(&format!("{}:{repeat}", alert.key));
            if at > now && !protected.contains(&id) {
                plan.push(Alarm { source, id, at });
            }
        }
    }
    plan.sort_by_key(|alarm| alarm.at);
    plan.truncate(MAX_PENDING);
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn local_model_proposals_are_bounded_and_typed() {
        let value = json!({"reply":"Theek hai","add":[{"text":42},null,{"text":" "},{"text":"kal 8 baje yaad dilana"}]});
        let reply = model_reply(&value).unwrap();
        assert_eq!(reply.reply, "Theek hai");
        assert_eq!(reply.proposals, ["kal 8 baje yaad dilana"]);
        let value = json!({"add": (0..10).map(|index| json!({"text": index.to_string()})).collect::<Vec<_>>()});
        assert_eq!(model_reply(&value).unwrap().proposals.len(), 8);
    }

    #[test]
    fn accepts_the_flat_action_shape_from_browser_gemma() {
        let reply =
            json!({"action":"append_note","query":"From Rust build","value":"checked offline"});
        let parsed = model_reply(&reply).unwrap().action.unwrap();
        assert!(matches!(parsed.operation, Operation::AppendNote));
        assert_eq!(parsed.query, "From Rust build");
        assert_eq!(parsed.value.as_deref(), Some("checked offline"));
        assert!(
            model_reply(&json!({"action":"purge","query":"From Rust build"}))
                .unwrap()
                .action
                .is_none()
        );
    }

    #[test]
    fn version_merges_keep_existing_wire_order_and_both_edits() {
        let left = json!({"phone": 2, "shared": 3})
            .as_object()
            .unwrap()
            .clone();
        let right = json!({"desktop": 1, "shared": 2})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(compare_versions(&left, &right).unwrap(), "concurrent");
        let combined = merge_versions(left, right).unwrap();
        assert_eq!(
            serde_json::to_string(&combined).unwrap(),
            r#"{"phone":2,"shared":3,"desktop":1}"#
        );
    }

    #[test]
    fn alarm_plan_skips_protected_and_past_entries() {
        let alerts = serde_json::from_value::<Vec<AlarmInput>>(json!([
            { "key": "task:example:60", "at": 60 },
            { "key": "task:future:500000000", "at": 500_000_000 }
        ]))
        .unwrap();
        let blocked = alarm_id("task:example:60:1");
        let plan = plan_alarms(&alerts, &BTreeSet::from([blocked]), 65);
        assert_eq!(plan.len(), 8);
        assert_eq!(plan[0].id, alarm_id("task:example:60:2"));
        assert_eq!(plan[0].at, 1_800_060);
        assert_eq!(plan[7].source, 1);
    }

    #[test]
    fn interval_pings_ring_once() {
        let alerts = serde_json::from_value::<Vec<AlarmInput>>(json!([
            { "key": "every:water:3600000", "at": 3_600_000, "nag": false },
            { "key": "every:water:7200000", "at": 7_200_000, "nag": false }
        ]))
        .unwrap();
        let plan = plan_alarms(&alerts, &BTreeSet::new(), 0);
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[0].id, alarm_id("every:water:3600000:0"));
        assert_eq!(plan[1].at, 7_200_000);
    }
}
