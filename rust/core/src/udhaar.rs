//! Money lent and borrowed (`app/src/lib/udhaar.ts`): what is still open, when to remind, and part-payments.
use std::{collections::HashMap, sync::LazyLock};

use jiff::tz::TimeZone;
use regex::Regex;
use serde_json::{Value, json};

use crate::{
    Error, Record, Result, Vault,
    jsval::{self, DAY, date_of, json_number, num, string, truthy, wall},
};

pub fn is_udhaar(record: &Record) -> bool {
    string(record, "type") == "expense"
        && matches!(string(record, "kind"), "lent" | "borrowed")
        && !truthy(record.get("deletedAt"))
}

pub fn repaid_sum(record: &Record) -> f64 {
    let paid = record.get("repaid").and_then(Value::as_array);
    // `+` from +0: Rust's `sum` of nothing is -0.
    paid.into_iter()
        .flatten()
        .fold(0.0, |sum, payment| sum + num(payment.get("amount")))
}

pub fn remaining(record: &Record) -> f64 {
    if truthy(record.get("settled")) {
        0.0
    } else {
        jsval::max(0.0, num(record.get("amount")) - repaid_sum(record)) + 0.0
    }
}

pub(crate) fn due_at(record: &Record, zone: &TimeZone) -> f64 {
    if truthy(record.get("dueBy")) {
        return num(record.get("dueBy"));
    }
    date_of(num(record.get("at")) + (7 * DAY) as f64, zone)
        .and_then(|date| wall(date, 600.0, zone))
        .map_or(f64::NAN, |at| at as f64)
}

/// The day it was promised back, or a week after it was given, at 10 am. `None` for an entry without a date.
pub fn udhaar_due_at(record: &Record, zone: &TimeZone) -> Option<i64> {
    let at = due_at(record, zone);
    at.is_finite().then_some(at as i64)
}

/// Applies a repayment to the oldest open entries first and returns the ones it changed.
pub fn apply_repayment(entries: &[&Record], amount: f64, now: i64) -> Vec<Record> {
    let mut oldest = entries.to_vec();
    oldest.sort_by(|a, b| {
        let difference = num(a.get("at")) - num(b.get("at"));
        difference
            .partial_cmp(&0.0)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut left = amount;
    let mut out = Vec::new();
    for entry in oldest {
        let open = remaining(entry);
        if left <= 0.0 || open <= 0.0 {
            continue;
        }
        let paid = jsval::min(open, left);
        left -= paid;
        let mut entry = entry.clone();
        let mut repaid = entry
            .get("repaid")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        repaid.push(json!({ "at": now, "amount": json_number(paid) }));
        entry.insert("repaid".into(), repaid.into());
        entry.insert("settled".into(), (paid >= open).into());
        out.push(entry);
    }
    out
}

pub struct Balance<'a> {
    pub person: String,
    pub owes_you: f64,
    pub you_owe: f64,
    pub entries: Vec<&'a Record>,
}

fn person(record: &Record) -> &str {
    jsval::trim(string(record, "person"))
}

/// Open balances per person, biggest first. Names match without regard to case.
pub fn balances<'a>(records: impl IntoIterator<Item = &'a Record>) -> Vec<Balance<'a>> {
    let mut out: Vec<Balance> = Vec::new();
    let mut by_person = HashMap::new();
    for record in records {
        if !is_udhaar(record) || remaining(record) <= 0.0 {
            continue;
        }
        let name = Some(person(record))
            .filter(|name| !name.is_empty())
            .unwrap_or("Someone");
        let at = *by_person.entry(name.to_lowercase()).or_insert_with(|| {
            out.push(Balance {
                person: name.to_owned(),
                owes_you: 0.0,
                you_owe: 0.0,
                entries: Vec::new(),
            });
            out.len() - 1
        });
        if string(record, "kind") == "lent" {
            out[at].owes_you += remaining(record);
        } else {
            out[at].you_owe += remaining(record);
        }
        out[at].entries.push(record);
    }
    let size = |balance: &Balance| jsval::max(balance.owes_you, balance.you_owe);
    out.sort_by(|a, b| {
        size(b)
            .partial_cmp(&size(a))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

pub struct RepayPlan<'a> {
    pub person: String,
    /// `lent` or `borrowed`.
    pub kind: &'static str,
    pub amount: f64,
    pub entries: Vec<&'a Record>,
    pub open: f64,
}

// `\b`, `\d` and `\s` as JavaScript has them: ASCII words and digits.
fn pattern(text: &str) -> Regex {
    Regex::new(&text.replace(r"\b", r"(?-u:\b)")).expect("fixed pattern")
}

static CURRENCY: LazyLock<Regex> = LazyLock::new(|| pattern(r"₹|rs\.?|rupaye|rupees?"));
static BACK: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"\b(?:wapas|waapas|vapas|lauta(?-u:\w)*|return(?-u:\w)*|back)\b"));
static NOT_A_NAME: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"^(maine|mene|humne|usne|unhone|main|mai|mujhe|i|he|she|they|paise|paisa)$")
});
static NAMED: LazyLock<[(Regex, &str, bool); 5]> = LazyLock::new(|| {
    [
        (pattern(r"\b([a-z]+) ne\b"), "lent", true),
        (
            pattern(r"\b([a-z]+) (?:(?:paid|gave)(?: me)? back|returned)\b"),
            "lent",
            true,
        ),
        (pattern(r"\bback from ([a-z]+)\b"), "lent", false),
        (pattern(r"\b([a-z]+) ko\b"), "borrowed", true),
        (pattern(r"\bpaid (?:back )?([a-z]+)\b"), "borrowed", false),
    ]
});
static AMOUNT: LazyLock<Regex> = LazyLock::new(|| pattern(r"\b([0-9][0-9,]*)\b"));

/// "Rahul ne 200 wapas kiye" (money you lent comes back) or "maine Amit ko 300 wapas kiye" (you repay).
/// No amount means everything still open. Only matches people with an open entry of that kind.
pub fn plan_repayment<'a>(
    input: &str,
    records: impl IntoIterator<Item = &'a Record>,
) -> Option<RepayPlan<'a>> {
    let lower = input.to_lowercase();
    let plain = CURRENCY.replace_all(&lower, " ");
    let mut said = String::from(" ");
    for c in plain.chars() {
        if !jsval::space(c) {
            said.push(c);
        } else if !said.ends_with(' ') || said.len() == 1 {
            said.push(' ');
        }
    }
    // One space at each end, plus one for any space the input had there.
    said.push(' ');
    if !BACK.is_match(&said) {
        return None;
    }
    let (name, kind) = NAMED.iter().find_map(|(pattern, kind, check)| {
        let name = pattern.captures(&said)?.get(1)?.as_str();
        (!check || !NOT_A_NAME.is_match(name)).then_some((name, *kind))
    })?;
    let entries: Vec<&Record> = records
        .into_iter()
        .filter(|record| {
            is_udhaar(record)
                && string(record, "kind") == kind
                && remaining(record) > 0.0
                && person(record).to_lowercase() == name
        })
        .collect();
    let first = entries.first()?;
    let open = entries
        .iter()
        .fold(0.0, |sum, entry| sum + remaining(entry));
    let amount = AMOUNT
        .captures(&said)
        .and_then(|found| found[1].replace(',', "").parse::<f64>().ok());
    let amount = jsval::min(amount.unwrap_or(open), open);
    (amount > 0.0).then(|| RepayPlan {
        person: person(first).to_owned(),
        kind,
        amount,
        open,
        entries,
    })
}

impl Vault {
    /// Records a repayment across these entries, oldest first.
    pub fn repay(&mut self, ids: &[&str], amount: f64, now: i64) -> Result<()> {
        let records = self.records()?;
        let entries = ids
            .iter()
            .map(|id| records.get(*id).map(|record| &**record))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| Error::invalid("This entry is gone"))?;
        for entry in apply_repayment(&entries, amount, now) {
            self.save(entry)?;
        }
        Ok(())
    }
}
