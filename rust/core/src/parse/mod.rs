//! The quick-add parser: rules for Hinglish, Hindi and English that work offline (`app/src/lib/parse.ts`). It answers
//! exactly as the web app does, quirks included; `rust/core/tests/parse.rs` checks it sentence by sentence.
use std::collections::HashMap;

use jiff::tz::TimeZone;
use regex::Regex;
use serde_json::Value;

use crate::{Record, Result, crypto, every::DAY_WINDOW};

mod english;
pub(crate) mod js;
mod quick;

use js::{Clock, cap, re, trim};

/// What a sentence would become: the record type, its fields and one line that says so.
#[derive(Clone, Debug, PartialEq)]
pub struct Proposal {
    pub kind: String,
    pub fields: Record,
    pub summary: String,
}

impl Proposal {
    fn new<const N: usize>(kind: &str, fields: [(&str, Value); N], summary: String) -> Self {
        Self {
            kind: kind.into(),
            fields: fields
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect(),
            summary,
        }
    }
}

pub const CATEGORIES: [&str; 10] = [
    "Food",
    "Groceries",
    "Travel",
    "Bills",
    "Shopping",
    "Health",
    "Fun",
    "Udhaar",
    "Income",
    "Other",
];

/// The category kept as "Udhaar" in old and new records, as it is shown.
pub fn category_name(category: &str) -> &str {
    if category == "Udhaar" {
        "Lent or borrowed"
    } else {
        category
    }
}

/// A whole number is written without ".0", and what JavaScript cannot write becomes null.
fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.2e18 {
        Value::from(value as i64)
    } else {
        Value::from(value)
    }
}

/// Whether the sentence asks to be reminded.
pub fn is_reminder_request(text: &str) -> bool {
    reminder_request().is_match(text)
}

fn reminder_request() -> &'static Regex {
    re!(
        r"\b(?:(?i-u:remind me|set (?:a )?(?:reminder|timer)|yaad (?:dila(?:na|anaa|o|ao| dena| do)))|(?i-u:alarm|reminder|timer) (?:(?i-u:l(?:a)?ga)\s*(?i-u:do|de|dena|o)|(?i-u:set (?:karo|kar do))))\b"
    )
}

/// A sentence that says "note" outright.
pub fn explicit_note(input: &str) -> Option<Proposal> {
    let start = re!(
        r"^(?:(?i-u:(?:ek |naya |new |add |create )?note(?: bana(?:o| do| de)?| add (?:karo|kar(?: do| de))| likho)?)\s*[:–—-]?\s+|(?i-u:note:)\s*|(?i-u:likh lo|likho|yaad rakh lo)\s*[:–—-]?\s+)([\s\S]+)$"
    );
    let content = trim(&start.captures(trim(input))?[1]).to_owned();
    if content.is_empty() {
        return None;
    }
    let colon = content.find(':').filter(|at| *at > 0);
    let title = match colon {
        Some(at) => trim(&content[..at]).to_owned(),
        None => content
            .split(js::is_space)
            .filter(|word| !word.is_empty())
            .take(7)
            .collect::<Vec<_>>()
            .join(" "),
    };
    let body = match colon {
        Some(at) => trim(&content[at + 1..]).to_owned(),
        None => content.clone(),
    };
    Some(Proposal::new(
        "note",
        [("title", cap(&title).into()), ("body", body.into())],
        "Note".into(),
    ))
}

pub fn parse_quick(text: &str, now: i64, zone: &TimeZone) -> Proposal {
    if let Some(note) = explicit_note(text) {
        return note;
    }
    let mut proposal = quick::parse(text, now, &Clock(zone));
    restore_case(text, &mut proposal.fields);
    proposal
}

/// Gives words their own capitals back (BP, SBI, Rahul).
fn restore_case(input: &str, fields: &mut Record) {
    let bare = |word: &str| re!(r"[^\p{L}\p{N}]").replace_all(word, "").into_owned();
    let original: HashMap<String, String> = input
        .split(js::is_space)
        .map(|word| (bare(&word.to_lowercase()), bare(word)))
        .collect();
    for key in ["title", "name", "place", "person"] {
        let Some(Value::String(text)) = fields.get_mut(key) else {
            continue;
        };
        *text = text
            .split(' ')
            .enumerate()
            .map(|(i, word)| match original.get(&word.to_lowercase()) {
                Some(own) if !own.is_empty() && *own != own.to_lowercase() => own.clone(),
                _ if i == 0 && key != "place" => cap(word),
                _ => word.to_owned(),
            })
            .collect::<Vec<_>>()
            .join(" ");
    }
}

/// The category a spend most likely belongs to.
pub fn guess_category(text: &str) -> &'static str {
    let x = text.to_lowercase();
    let groups = [
        (
            re!("petrol|diesel|fuel|uber|ola|rapido|metro|bus|auto|cab|train"),
            "Travel",
        ),
        (
            re!("zomato|swiggy|food|khana|lunch|dinner|chai|coffee|restaurant|pizza|burger"),
            "Food",
        ),
        (
            re!("grocery|sabzi|blinkit|zepto|bigbasket|milk|doodh|ration"),
            "Groceries",
        ),
        (
            re!("amazon|flipkart|myntra|shopping|kapde|clothes|meesho"),
            "Shopping",
        ),
        (
            re!("recharge|bill|electricity|bijli|wifi|internet|rent|kiraya|gas"),
            "Bills",
        ),
        (
            re!("doctor|medicine|dawai|hospital|pharmacy|chemist"),
            "Health",
        ),
        (re!("movie|netflix|spotify|game|party"), "Fun"),
    ];
    groups
        .into_iter()
        .find(|(words, _)| words.is_match(&x))
        .map_or("Other", |(_, category)| category)
}

/// "Mon, 14 Dec".
pub fn fmt_day(ms: i64, zone: &TimeZone) -> String {
    js::day_label(Some(ms), &Clock(zone))
}

/// "Mon, 14 Dec, 5:00 pm".
pub fn fmt_when(ms: i64, zone: &TimeZone) -> String {
    js::when_label(Some(ms), &Clock(zone))
}

/// What a note written while locked becomes (`app/src/sync/inboxSync.ts`). Times count from `written` ("10 min
/// baad"), not from the unlock; only the day money changed hands is `now`, as in the web app.
pub fn locked_note(text: &str, written: i64, now: i64, zone: &TimeZone) -> Proposal {
    // Several lines, a long text or a link (shared from another app) is something to keep, not a task to guess at.
    if text.contains('\n') || re!("https?://").is_match(text) || text.encode_utf16().count() > 300 {
        let line: Vec<u16> = text
            .split('\n')
            .next()
            .unwrap_or_default()
            .encode_utf16()
            .take(60)
            .collect();
        let title = String::from_utf16_lossy(&line);
        return Proposal::new(
            "note",
            [("title", title.into()), ("body", text.into())],
            "Note".into(),
        );
    }
    let mut proposal = parse_quick(text, written, zone);
    if proposal.fields.contains_key("person") && proposal.kind == "expense" {
        proposal.fields.insert("at".into(), now.into());
    }
    if let Some(Value::Object(every)) = proposal.fields.get_mut("every")
        && !every.contains_key("from")
    {
        every.insert("from".into(), DAY_WINDOW.0.into());
        every.insert("to".into(), DAY_WINDOW.1.into());
    }
    proposal
}

/// A new record of a type with its defaults, then `fields` on top (`app/src/lib/blank.ts`).
pub fn blank(kind: &str, fields: Record, now: i64) -> Result<Record> {
    let defaults = match kind {
        "task" => {
            serde_json::json!({ "title": "", "remind": true, "repeat": "none", "priority": "normal", "done": false })
        }
        "note" => {
            serde_json::json!({ "title": "", "body": "", "checklist": [], "tags": [], "attachments": [] })
        }
        "bill" => {
            serde_json::json!({ "title": "", "due": now + 86_400_000, "repeat": "monthly", "remindDaysBefore": 1, "history": [] })
        }
        "date" => {
            serde_json::json!({ "title": "", "date": now, "kind": "birthday", "yearly": true, "remindDaysBefore": 1 })
        }
        "vault" => {
            serde_json::json!({ "title": "", "kind": "login", "attachments": [], "secret": true })
        }
        "item" => serde_json::json!({ "title": "", "place": "", "attachments": [] }),
        "expense" => {
            serde_json::json!({ "title": "", "kind": "spent", "category": "Other", "at": now, "source": "manual" })
        }
        "med" => serde_json::json!({ "name": "", "times": ["09:00"], "active": true, "taken": {} }),
        _ => serde_json::json!({}),
    };
    let mut record = Record::from_iter([
        ("id".to_owned(), crypto::random_id::<12>()?.into()),
        ("createdAt".to_owned(), now.into()),
        ("updatedAt".to_owned(), now.into()),
        ("type".to_owned(), kind.into()),
    ]);
    if let Value::Object(defaults) = defaults {
        record.extend(defaults);
    }
    record.extend(fields);
    Ok(record)
}
