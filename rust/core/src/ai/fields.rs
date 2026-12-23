//! Which fields the model may change on each kind of record, and how its words become a safe value
//! (`app/src/ai/fields.ts`). Anything not listed (ids, history, attachments, sync data, secrets) is out of reach.
use jiff::{civil::Date, tz::TimeZone};
use serde_json::Value;

use super::{
    Env,
    text::{day_time, first16, js, len16, round, to_number},
};
use crate::{
    Record,
    jsval::{json_number, number_text, string, trim, wall},
    today::local,
};

const TEXT: usize = 4096;
const REPEATS: [&str; 5] = ["none", "daily", "weekly", "monthly", "yearly"];
pub(super) const KINDS: [&str; 7] = ["task", "bill", "note", "date", "item", "expense", "med"];

#[derive(Clone, Copy)]
enum Coerce {
    Text(usize),
    Money,
    Days,
    OneOf(&'static [&'static str]),
    YesNo,
    /// A time said in words; `true` refuses times already gone.
    When(bool),
    Times,
}
use Coerce::*;

type Fields = &'static [(&'static str, Coerce)];

const TASK: Fields = &[
    ("title", Text(256)),
    ("notes", Text(TEXT)),
    ("due", When(true)),
    ("repeat", OneOf(&REPEATS)),
    ("priority", OneOf(&["low", "normal", "high"])),
    ("remind", YesNo),
];
const BILL: Fields = &[
    ("title", Text(256)),
    ("amount", Money),
    ("due", When(true)),
    ("repeat", OneOf(&REPEATS)),
    ("remindDaysBefore", Days),
    ("notes", Text(TEXT)),
];
const EXPENSE: Fields = &[
    ("title", Text(256)),
    ("amount", Money),
    ("at", When(false)),
    ("category", Text(40)),
    ("kind", OneOf(&["spent", "income", "lent", "borrowed"])),
    ("person", Text(80)),
    ("dueBy", When(true)),
];
const NOTE: Fields = &[
    ("title", Text(256)),
    ("body", Text(20000)),
    ("pinned", YesNo),
];
const DATE: Fields = &[
    ("title", Text(256)),
    ("date", When(false)),
    (
        "kind",
        OneOf(&["birthday", "anniversary", "expiry", "other"]),
    ),
    ("remindDaysBefore", Days),
    ("notes", Text(TEXT)),
];
const ITEM: Fields = &[
    ("title", Text(256)),
    ("place", Text(256)),
    ("notes", Text(TEXT)),
];
const MED: Fields = &[
    ("name", Text(120)),
    ("dose", Text(80)),
    ("times", Times),
    ("active", YesNo),
    ("notes", Text(TEXT)),
];

fn table(kind: &str) -> Fields {
    match kind {
        "task" => TASK,
        "bill" => BILL,
        "expense" => EXPENSE,
        "note" => NOTE,
        "date" => DATE,
        "item" => ITEM,
        "med" => MED,
        _ => &[],
    }
}

/// The fields of one kind of record the model may set.
pub(super) fn names(kind: &str) -> Vec<&'static str> {
    table(kind).iter().map(|(name, _)| *name).collect()
}

/// Every field name, for the answer's schema.
pub(super) fn all_names() -> Vec<&'static str> {
    let mut out = Vec::new();
    for name in ["task", "bill", "expense", "note", "date", "item", "med"]
        .into_iter()
        .flat_map(names)
    {
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// The field list the model is told about: `task: title, notes, …; bill: …`.
pub(super) fn help() -> String {
    ["task", "bill", "expense", "note", "date", "item", "med"]
        .map(|kind| {
            let fields = names(kind).into_iter().map(|name| match name {
                "place" => "place (where it is kept now)",
                other => other,
            });
            format!("{kind}: {}", fields.collect::<Vec<_>>().join(", "))
        })
        .join("; ")
}

/// "₹16,000", "16k", "2 hazar", "1.5 lakh" as rupees; NaN when it is not an amount.
pub fn rupees(text: &str) -> f64 {
    let lower = text.to_lowercase();
    let plain = js!(r"[₹,]|rs\.?|inr|rupees?|rupaye").replace_all(&lower, "");
    let pattern = js!(r"^(-?\d+(?:\.\d+)?)\s*(k|hazar|hazaar|thousand|lakh|lac|l)?$");
    let Some(found) = pattern.captures(trim(&plain)) else {
        return f64::NAN;
    };
    let times = match found[2] {
        Some("k" | "hazar" | "hazaar" | "thousand") => 1e3,
        Some(_) => 1e5,
        None => 1.0,
    };
    to_number(found[1].unwrap_or_default()) * times
}

/// A change to a record: a `null` removes the field.
pub type Patch = Record;

pub struct Set {
    pub patch: Patch,
    pub shown: String,
}

fn set(key: &str, value: Value, shown: impl Into<String>) -> Result<Set, String> {
    let mut patch = Patch::new();
    patch.insert(key.into(), value);
    Ok(Set {
        patch,
        shown: shown.into(),
    })
}

/// `new Date(year, month - 1, day, hour, minute)`, which carries over values past their range.
fn date_time(parts: [i64; 5], zone: &TimeZone) -> Option<i64> {
    let [year, month, day, hour, minute] = parts;
    let year = if (0..100).contains(&year) {
        year + 1900
    } else {
        year
    };
    let months = year * 12 + month - 1;
    let first = Date::new(
        months.div_euclid(12).try_into().ok()?,
        (months.rem_euclid(12) + 1) as i8,
        1,
    )
    .ok()?;
    let date = crate::jsval::add_days(first, day - 1)?;
    wall(date, (hour * 60 + minute) as f64, zone)
}

fn when(key: &str, future: bool, value: &str, record: &Record, env: &Env) -> Result<Set, String> {
    // "2026-12-25" or "2026-12-25 18:00": an exact date keeps the record's old time when none is given.
    let exact = js!(r"^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?").captures(trim(value));
    let at = match exact {
        Some(found) => {
            let old = record.get(key).and_then(Value::as_f64);
            let old = old.map(|old| local(old as i64, env.zone));
            let part = |at: usize| found[at].and_then(|text| text.parse::<i64>().ok());
            let number = |at: usize| part(at).unwrap_or(0);
            let hour = part(4).unwrap_or_else(|| old.as_ref().map_or(9, |o| i64::from(o.hour())));
            let minute =
                part(5).unwrap_or_else(|| old.as_ref().map_or(0, |o| i64::from(o.minute())));
            date_time([number(1), number(2), number(3), hour, minute], env.zone)
        }
        None => env.due(&format!("{value} reminder")),
    };
    let at = at.ok_or("the time is not clear")?;
    if future && at <= env.now {
        return Err("that time has passed".into());
    }
    set(key, at.into(), day_time(at, env.zone))
}

/// "9 AM, 9 PM", "9am aur 21", "09:00" as `HH:MM`.
fn clock(text: &str) -> Option<String> {
    let text = trim(text).to_lowercase();
    // "raat 9 baje" is 21:00, "subah 9" is 09:00.
    let pm = js!(r"\b(?:pm|raat|shaam|night|evening)\b").test(&text);
    let am = js!(r"\b(?:am|subah|morning)\b").test(&text);
    let bare =
        js!(r"\b(?:am|pm|raat|shaam|night|evening|subah|morning|baje|bje|o'?clock|ko|ke|ka)\b")
            .replace_all(&text, " ");
    let found = js!(r"^(\d{1,2})(?:[:.](\d{2}))?$").captures(trim(&bare))?;
    let mut hour: u32 = found[1]?.parse().ok()?;
    let minute = found[2].unwrap_or("00");
    if pm && hour < 12 {
        hour += 12;
    }
    if am && hour == 12 {
        hour = 0;
    }
    (hour < 24 && to_number(minute) < 60.0).then(|| format!("{hour:02}:{minute}"))
}

fn coerce(how: Coerce, key: &str, value: &str, record: &Record, env: &Env) -> Result<Set, String> {
    let lower = || trim(value).to_lowercase();
    match how {
        Text(max) => {
            let text = trim(value);
            if text.is_empty() || len16(text) > max {
                return Err("the text is empty or too long".into());
            }
            set(key, text.into(), first16(text, 60))
        }
        Money => {
            let n = rupees(value);
            if !(n.is_finite() && n > 0.0 && n <= 1e9) {
                return Err("the amount is not clear".into());
            }
            let paise = json_number(round(n * 100.0) / 100.0);
            set(key, paise, format!("₹{}", number_text(n)))
        }
        Days => {
            let n = to_number(value);
            if !(n.fract() == 0.0 && (0.0..=365.0).contains(&n)) {
                return Err("a number of days from 0 to 365".into());
            }
            let n = n as i64;
            set(
                key,
                n.into(),
                format!("{n} day{} before", if n == 1 { "" } else { "s" }),
            )
        }
        OneOf(options) => {
            let text = lower();
            if !options.contains(&text.as_str()) {
                return Err(format!("one of {}", options.join(", ")));
            }
            set(key, text.clone().into(), text)
        }
        YesNo => match lower().as_str() {
            "true" | "yes" | "haan" | "han" | "on" | "1" => set(key, true.into(), "yes"),
            "false" | "no" | "nahi" | "nahin" | "off" | "0" => set(key, false.into(), "no"),
            _ => Err("yes or no".into()),
        },
        When(future) => when(key, future, value, record, env),
        Times => {
            let list: Vec<String> = js!(i r"\s*(?:,|\band\b|\baur\b|;)\s*")
                .split(value)
                .into_iter()
                .filter(|part| !part.is_empty())
                .filter_map(clock)
                .collect();
            let valid = |time: &String| js!(r"^([01]\d|2[0-3]):[0-5]\d$").test(time);
            if list.is_empty() || list.len() > 8 || !list.iter().all(valid) {
                return Err("times like 09:00, 21:00".into());
            }
            let mut times = list.clone();
            times.sort();
            times.dedup();
            set(key, times.into(), list.join(", "))
        }
    }
}

/// Names a small model uses for a field ("time" of a task is its due).
fn alias(kind: &str, field: &str, value: &str) -> String {
    let lower = trim(field).to_lowercase();
    let last = js!(r"^.*\.").replace_first(&lower, "");
    let plain = js!(r"[\s_-]+").replace_all(&last, "");
    let yes_no = js!(i r"^(true|false|yes|no|haan|nahi|on|off|1|0)$").test(trim(value));
    let time = match kind {
        "date" => "date",
        "expense" => "at",
        _ => "due",
    };
    let title = if kind == "med" { "name" } else { "title" };
    let note = if kind == "note" { "body" } else { "notes" };
    let name = match plain.as_str() {
        "time" | "date" | "when" | "duedate" | "deadline" | "remindat" | "due" => time,
        "reminder" if kind == "bill" || kind == "date" => "remindDaysBefore",
        "reminder" => time,
        "remind" if kind == "task" && !yes_no => "due",
        "remind" => "remind",
        "name" | "title" => title,
        "note" | "notes" | "text" => note,
        "remindbefore" | "reminddaysbefore" => "remindDaysBefore",
        "dueby" => "dueBy",
        "pin" | "pinned" => "pinned",
        same @ ("dose" | "times" | "active" | "amount" | "category" | "repeat" | "priority"
        | "place" | "person" | "kind" | "body" | "at") => same,
        _ => field,
    };
    name.to_owned()
}

/// Turns "set field to value" into a change, or a short reason why not.
pub fn set_field(record: &Record, field: &str, value: &str, env: &Env) -> Result<Set, String> {
    let kind = string(record, "type");
    let field = alias(kind, field, value);
    let Some((key, how)) = table(kind).iter().find(|(name, _)| *name == field) else {
        return Err(format!("a {kind} has no \"{field}\" to change"));
    };
    let mut out = coerce(*how, key, value, record, env)?;
    // A new time clears an old snooze, so the reminder rings at the new time.
    if field == "due" && (kind == "task" || kind == "bill") {
        out.patch.insert("snoozedUntil".into(), Value::Null);
        out.patch.insert("anchorDay".into(), Value::Null);
    }
    Ok(out)
}
