//! What falls on each day of a month (`app/src/lib/agenda.ts`).
use std::collections::BTreeMap;

use jiff::{civil::Date, tz::TimeZone};
use serde_json::Value;

use crate::{
    Record,
    format::indian,
    jsval::{date_of, num, show, string, truthy, wall},
    today::next_occurrence,
    udhaar::{due_at, is_udhaar, remaining},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgendaKind {
    Task,
    Bill,
    Date,
    Expiry,
    Udhaar,
}

#[derive(Debug, Clone)]
pub struct AgendaItem<'a> {
    pub record: &'a Record,
    pub kind: AgendaKind,
    pub at: i64,
    pub label: String,
    /// Set for tasks.
    pub done: bool,
}

fn rupees(n: f64) -> String {
    format!("₹{}", indian(n, 3))
}

/// Items of one month (1 to 12), by day of month, each day sorted by time. Secure Space is never included.
pub fn month_agenda<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    year: i16,
    month: i8,
    zone: &TimeZone,
) -> BTreeMap<i8, Vec<AgendaItem<'a>>> {
    let mut days: BTreeMap<i8, Vec<AgendaItem>> = BTreeMap::new();
    let bounds = Date::new(year, month, 1).ok().and_then(|first| {
        let next = first.last_of_month().tomorrow().ok()?;
        Some((wall(first, 0.0, zone)?, wall(next, 0.0, zone)?))
    });
    let Some((start, end)) = bounds else {
        return days;
    };
    let mut put = |record: &'a Record, kind, at: f64, label: String, done| {
        if at < start as f64 || at >= end as f64 || !at.is_finite() {
            return;
        }
        let at = at as i64;
        let Some(date) = date_of(at as f64, zone) else {
            return;
        };
        days.entry(date.day()).or_default().push(AgendaItem {
            record,
            kind,
            at,
            label,
            done,
        });
    };
    // A repeating item's times in the month, starting from its next due time.
    let repeats = |due: f64, repeat: &str, anchor: Option<i64>| {
        let mut out = Vec::new();
        if !due.is_finite() {
            return out;
        }
        let mut at = due as i64;
        if repeat != "none" && at < start {
            at = next_occurrence(at, repeat, start - 1, anchor, zone);
        }
        while at < end && out.len() < 62 {
            out.push(at);
            if repeat == "none" {
                break;
            }
            at = next_occurrence(at, repeat, at, anchor, zone);
        }
        out
    };
    let title = |record: &Record| show(record.get("title"));
    for record in records {
        if truthy(record.get("deletedAt")) {
            continue;
        }
        let kind = string(record, "type");
        let anchor = record.get("anchorDay").and_then(Value::as_i64);
        let due = num(record.get("due"));
        if kind == "task" && truthy(record.get("due")) && !truthy(record.get("every")) {
            let done = truthy(record.get("done"));
            let repeat = if done {
                "none"
            } else {
                string(record, "repeat")
            };
            for at in repeats(due, repeat, anchor) {
                put(record, AgendaKind::Task, at as f64, title(record), done);
            }
        } else if kind == "bill" && num(record.get("remindDaysBefore")) >= 0.0 {
            let label = if truthy(record.get("amount")) {
                let amount = record.get("amount");
                let amount = match amount.and_then(Value::as_str) {
                    Some(text) => format!("₹{text}"),
                    None => rupees(num(amount)),
                };
                format!("{}, {amount}", title(record))
            } else {
                title(record)
            };
            for at in repeats(due, string(record, "repeat"), anchor) {
                put(record, AgendaKind::Bill, at as f64, label.clone(), false);
            }
        } else if kind == "date" {
            let date = num(record.get("date"));
            let at = if truthy(record.get("yearly")) {
                date_of(date, zone)
                    .and_then(|date| {
                        // 29 February is 1 March in other years.
                        Date::new(year, date.month(), date.day())
                            .or_else(|_| Date::new(year, 3, 1))
                            .ok()
                    })
                    .and_then(|date| wall(date, 0.0, zone))
                    .map_or(f64::NAN, |at| at as f64)
            } else {
                date
            };
            put(record, AgendaKind::Date, at, title(record), false);
        } else if kind == "vault"
            && truthy(record.get("expires"))
            && !truthy(record.get("secureSpace"))
        {
            let label = format!("{} expires", title(record));
            let at = num(record.get("expires"));
            put(record, AgendaKind::Expiry, at, label, false);
        } else if is_udhaar(record) && remaining(record) > 0.0 {
            let who = match record.get("person") {
                None | Some(Value::Null) if string(record, "kind") == "lent" => {
                    "Someone".to_owned()
                }
                None | Some(Value::Null) => "someone".to_owned(),
                person => show(person),
            };
            let left = rupees(remaining(record));
            let label = if string(record, "kind") == "lent" {
                format!("{who} owes you {left}")
            } else {
                format!("You owe {who} {left}")
            };
            put(
                record,
                AgendaKind::Udhaar,
                due_at(record, zone),
                label,
                false,
            );
        }
    }
    for list in days.values_mut() {
        list.sort_by_key(|item| item.at);
    }
    days
}
