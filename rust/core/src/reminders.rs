//! Which reminders a set of records gives, and what Done, Snooze and Stop do (`app/src/lib/reminders.ts`).
use std::collections::HashSet;

use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    Record, Result, Vault,
    actions::{bill_paid, date_acked, date_key, med_taken, occurrence, snoozed},
    every_slots::{every_label, every_slots, with_window},
    expiry::{expires_in, reminder_at, short_date},
    jsval::{self, DAY, add_days, date_of, num, number_text, show, string, truthy, wall},
    udhaar::{apply_repayment, due_at, is_udhaar, remaining},
};

pub const NAG_MIN: i64 = 15;
pub const NAG_COUNT: i64 = 8;
pub const WINDOW_DAYS: i64 = 10;
const CATCH_UP_MS: i64 = 5 * 60_000;
/// How many pings of one interval series are planned at a time.
pub const MAX_PINGS: usize = 150;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub key: String,
    pub rec_id: String,
    pub title: String,
    pub body: String,
    pub at: i64,
    /// The medicine slot, `YYYY-MM-DD HH:MM`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    /// An interval reminder's period in milliseconds. It rings once and shows its title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub every: Option<i64>,
}

/// Alerts before `to`, soonest first. Overdue ones are included; `from` bounds interval and medicine pings and
/// decides whether a snooze still counts.
pub fn alerts_for<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    from: i64,
    to: i64,
    zone: &TimeZone,
) -> Vec<Alert> {
    let mut out = Vec::new();
    for record in records {
        add_alerts(record, from, to, zone, &mut out);
    }
    out.sort_by_key(|alert| alert.at);
    out
}

fn add_alerts(record: &Record, from: i64, to: i64, zone: &TimeZone, out: &mut Vec<Alert>) {
    if truthy(record.get("deletedAt")) {
        return;
    }
    let until = num(record.get("snoozedUntil"));
    let snooze = if until != 0.0 && until > from as f64 {
        until
    } else {
        0.0
    };
    let id = show(record.get("id"));
    let title = show(record.get("title"));
    let kind = string(record, "type");
    let mut push = |key: String, title: String, body: String, at: f64| {
        // NaN (a missing date) fails this and is left out, as in the web app.
        if at < to as f64 {
            out.push(Alert {
                key,
                rec_id: id.clone(),
                title,
                body,
                at: at as i64,
                slot: None,
                every: None,
            });
        }
    };
    let every = record.get("every").filter(|value| truthy(Some(value)));
    if kind == "task"
        && let Some(every) = every
    {
        let start = jsval::max(from as f64, num(record.get("createdAt")));
        let Some(every) = every.as_object() else {
            return;
        };
        if truthy(record.get("done")) || start.is_nan() {
            return;
        }
        let acked = num(every.get("lastAck"));
        let period = num(every.get("minutes")) * 60_000.0;
        let body = every_label(&with_window(every));
        for at in every_slots(every, start as i64, to, MAX_PINGS, zone) {
            if truthy(every.get("lastAck")) && at as f64 <= acked {
                continue;
            }
            out.push(Alert {
                key: format!("every:{id}:{at}"),
                rec_id: id.clone(),
                title: title.clone(),
                body: body.clone(),
                at,
                slot: None,
                every: Some(period as i64),
            });
        }
    } else if kind == "task" {
        if truthy(record.get("done")) || !truthy(record.get("remind")) || !truthy(record.get("due"))
        {
            return;
        }
        let body = if string(record, "priority") == "high" {
            "Important task"
        } else {
            "Task"
        };
        push(
            format!("task:{id}:{}", show(record.get("due"))),
            title,
            body.into(),
            jsval::max(num(record.get("due")), snooze),
        );
    } else if kind == "bill" {
        let days = num(record.get("remindDaysBefore"));
        if days < 0.0 {
            return;
        }
        let due = num(record.get("due"));
        let amount = if truthy(record.get("amount")) {
            format!(" — ₹{}", show(record.get("amount")))
        } else {
            String::new()
        };
        push(
            format!("bill:{id}:{}", show(record.get("due"))),
            format!("{title}{amount}"),
            format!("Bill due {}", short_date(due, false, zone)),
            jsval::max(due - days * DAY as f64, snooze),
        );
    } else if kind == "date" {
        let Some(day) = occurrence(record, from - 2 * DAY, zone) else {
            return;
        };
        let acked = record.get("ackedFor");
        if acked.is_some_and(|acked| acked.is_number() && num(Some(acked)) == day as f64) {
            return;
        }
        let at = day as f64 - num(record.get("remindDaysBefore")) * DAY as f64 + 9.0 * 3_600_000.0;
        let mut what = string(record, "kind").chars();
        let what: String = what
            .next()
            .map(|first| first.to_uppercase().chain(what).collect())
            .unwrap_or_default();
        push(
            format!("date:{id}:{day}"),
            title,
            format!("{what} on {}", short_date(day as f64, false, zone)),
            jsval::max(at, snooze),
        );
    } else if kind == "vault"
        && record.get("expires").is_some_and(Value::is_number)
        && !truthy(record.get("secureSpace"))
    {
        let expires = num(record.get("expires"));
        let acked = record.get("expiryAckedFor");
        if acked.is_some_and(|acked| acked.is_number() && num(Some(acked)) == expires) {
            return;
        }
        push(
            format!("expiry:{id}:{}", show(record.get("expires"))),
            format!("{title} {}", expires_in(expires as i64, from + DAY, zone)),
            "Document expiry".into(),
            jsval::max(reminder_at(record, zone), snooze),
        );
    } else if is_udhaar(record) {
        let left = remaining(record);
        if left <= 0.0 {
            return;
        }
        let due = due_at(record, zone);
        let who = Some(jsval::trim(string(record, "person")))
            .filter(|who| !who.is_empty())
            .unwrap_or(if string(record, "kind") == "lent" {
                "Someone"
            } else {
                "someone"
            });
        let left = number_text(left);
        push(
            format!("udhaar:{id}:{}", number_text(due)),
            if string(record, "kind") == "lent" {
                format!("{who} owes you ₹{left}")
            } else {
                format!("You owe {who} ₹{left}")
            },
            "Lent and borrowed".into(),
            jsval::max(due, snooze),
        );
    } else if kind == "med" && truthy(record.get("active")) {
        med_alerts(record, from, to, snooze, zone, out);
    }
}

fn med_alerts(
    med: &Record,
    from: i64,
    to: i64,
    snooze: f64,
    zone: &TimeZone,
    out: &mut Vec<Alert>,
) {
    let id = show(med.get("id"));
    let times = med.get("times").and_then(Value::as_array);
    let taken = med.get("taken");
    let dose = if truthy(med.get("dose")) {
        format!(" ({})", show(med.get("dose")))
    } else {
        String::new()
    };
    let title = format!("💊 {}{dose}", show(med.get("name")));
    let created = num(med.get("createdAt"));
    let mut start = from - DAY;
    let mut day = date_of(start as f64, zone);
    while let Some(date) = day {
        if start >= to {
            break;
        }
        for time in times.into_iter().flatten().filter_map(Value::as_str) {
            let mut parts = time.split(':').map(|part| match part.trim() {
                "" => 0.0,
                part => part.parse().unwrap_or(f64::NAN),
            });
            let hour = parts.next().unwrap_or(f64::NAN);
            let minute = parts.next().unwrap_or(f64::NAN);
            let slot = format!("{} {time}", date_key(date));
            if truthy(taken.and_then(|taken| taken.get(&slot))) {
                continue;
            }
            let Some(at) = wall(date, hour.trunc() * 60.0 + minute.trunc(), zone) else {
                continue;
            };
            if (at as f64) < created - 60_000.0 {
                continue;
            }
            let at = jsval::max(at as f64, snooze);
            if at < to as f64 {
                out.push(Alert {
                    key: format!("med:{id}:{slot}"),
                    rec_id: id.clone(),
                    title: title.clone(),
                    body: format!("Medicine at {time}"),
                    at: at as i64,
                    slot: Some(slot),
                    every: None,
                });
            }
        }
        day = add_days(date, 1);
        let Some(midnight) = day.and_then(|date| wall(date, 0.0, zone)) else {
            break;
        };
        start = midnight;
    }
}

/// Alerts that are due now (and not older than a day).
pub fn due_now<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    now: i64,
    zone: &TimeZone,
) -> Vec<Alert> {
    let mut due = alerts_for(records, now - DAY, now + 1, zone);
    due.retain(|alert| alert.at <= now && now - alert.at < alert.every.unwrap_or(DAY));
    due
}

/// Tasks a sync just brought in that were due a few minutes ago.
pub fn newly_synced_due_tasks<'a>(
    alerts: &'a [Alert],
    incoming: &HashSet<String>,
    now: i64,
) -> Vec<&'a Alert> {
    alerts
        .iter()
        .filter(|alert| {
            alert.key.starts_with("task:")
                && incoming.contains(&alert.rec_id)
                && alert.at <= now
                && now - alert.at <= CATCH_UP_MS
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Done,
    Snooze15,
    Snooze60,
    Stop,
}

/// What an action on an alert changes.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Nothing,
    /// The record as it should be saved.
    Save(Box<Record>),
    /// The task is to be marked done (`Vault::complete_task`).
    Complete,
}

pub fn outcome(
    record: &Record,
    alert: &Alert,
    action: Action,
    now: i64,
    zone: &TimeZone,
) -> Outcome {
    let kind = string(record, "type");
    let save = |record| Outcome::Save(Box::new(record));
    if kind == "task" && truthy(record.get("every")) {
        // One ping: Done or snooze just quiets it. Stop ends the whole series.
        if action == Action::Stop {
            return Outcome::Complete;
        }
        let mut every = record
            .get("every")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let before = match every.get("lastAck") {
            None | Some(Value::Null) => 0.0,
            value => num(value),
        };
        let last = jsval::max(before, alert.at as f64);
        every.insert("lastAck".into(), jsval::json_number(last));
        let mut task = record.clone();
        task.insert("every".into(), every.into());
        return save(task);
    }
    // As in the web app, Stop on anything but an interval series snoozes for an hour.
    if action != Action::Done {
        let minutes = if action == Action::Snooze15 { 15 } else { 60 };
        return save(snoozed(record, minutes, now));
    }
    if kind == "task" {
        Outcome::Complete
    } else if kind == "bill" {
        save(bill_paid(record, None, now, zone))
    } else if kind == "vault" && truthy(record.get("expires")) {
        let mut item = record.clone();
        item.insert("expiryAckedFor".into(), record["expires"].clone());
        save(item)
    } else if is_udhaar(record) {
        apply_repayment(&[record], remaining(record), now)
            .pop()
            .map_or(Outcome::Nothing, save)
    } else if kind == "date" {
        save(date_acked(record, now, zone))
    } else if let ("med", Some(slot)) = (kind, alert.slot.as_deref().filter(|s| !s.is_empty())) {
        save(med_taken(record, slot, now))
    } else {
        Outcome::Nothing
    }
}

/// Does Done, Snooze or Stop for an alert. A record that is gone is left alone.
pub fn act(
    vault: &mut Vault,
    alert: &Alert,
    action: Action,
    now: i64,
    zone: &TimeZone,
) -> Result<()> {
    let Some(record) = vault.records()?.get(&alert.rec_id) else {
        return Ok(());
    };
    match outcome(record, alert, action, now, zone) {
        Outcome::Nothing => Ok(()),
        Outcome::Save(record) => vault.save(*record).map(drop),
        Outcome::Complete => vault.complete_task(&alert.rec_id, zone),
    }
}
