//! What the assistant notices on its own when the app opens (`app/src/ai/proactive.ts`): a bill the bank SMS shows as
//! paid is marked paid (with Undo), and once a day it says what is overdue. It never deletes anything.
use std::collections::HashSet;

use jiff::tz::TimeZone;
use serde_json::Value;

use super::{
    model::{Model, generate},
    text::{date_string, id, js, kind, visible},
};
use crate::{
    Record, Result, Vault,
    actions::bill_paid,
    jsval::{DAY, num, show, string, truthy},
    vault::Undo,
};

fn words(text: &str) -> HashSet<String> {
    let lower = text.to_lowercase();
    js!(r"[^a-z0-9]+")
        .split(&lower)
        .into_iter()
        .filter(|word| {
            word.len() >= 3 && !js!(r"^(bill|payment|paid|the|for|upi|ltd|pvt)$").test(word)
        })
        .map(str::to_owned)
        .collect()
}

fn same_name(a: &str, b: &str) -> bool {
    !words(a).is_disjoint(&words(b))
}

fn paid_for(bill: &Record) -> bool {
    let due = bill.get("due").and_then(Value::as_f64);
    let history = bill.get("history").and_then(Value::as_array);
    history
        .into_iter()
        .flatten()
        .any(|payment| payment.get("forDue").and_then(Value::as_f64) == due)
}

#[derive(Debug, Clone)]
pub struct BillMatch<'a> {
    pub bill: &'a Record,
    pub spend: &'a Record,
    /// The names agree too.
    pub sure: bool,
}

/// Pairs each open bill near today with a payment of the same amount.
pub fn match_bills<'a>(
    records: &[&'a Record],
    now: i64,
    used: &HashSet<String>,
) -> Vec<BillMatch<'a>> {
    let now = now as f64;
    let day = DAY as f64;
    let spends: Vec<&Record> = records
        .iter()
        .copied()
        .filter(|r| {
            kind(r) == "expense"
                && visible(r)
                && string(r, "kind") == "spent"
                && num(r.get("at")) >= now - 10.0 * day
                && num(r.get("at")) <= now + 60_000.0
                && !used.contains(id(r))
        })
        .collect();
    let bills = records.iter().copied().filter(|r| {
        kind(r) == "bill"
            && visible(r)
            && num(r.get("remindDaysBefore")) >= 0.0
            && truthy(r.get("amount"))
            && num(r.get("due")) >= now - 10.0 * day
            && num(r.get("due")) <= now + 5.0 * day
            && !paid_for(r)
    });
    let mut taken = HashSet::new();
    let mut out = Vec::new();
    for bill in bills {
        let same: Vec<&Record> = spends
            .iter()
            .copied()
            .filter(|s| {
                !taken.contains(id(s))
                    && (num(s.get("amount")) - num(bill.get("amount"))).abs() <= 1.0
            })
            .collect();
        let named = same
            .iter()
            .copied()
            .find(|s| same_name(string(bill, "title"), string(s, "title")));
        let only = (same.len() == 1).then(|| same[0]);
        let Some(spend) = named.or(only) else {
            continue;
        };
        taken.insert(id(spend).to_owned());
        out.push(BillMatch {
            bill,
            spend,
            sure: named.is_some(),
        });
    }
    out
}

const ASK_SYSTEM: &str = "You check a personal money app. Answer only yes or no.";

/// The model decides the unsure ones: same amount, different name (a Wifi bill paid to "ACT Fibernet").
fn says_same(model: &dyn Model, found: &BillMatch, zone: &TimeZone) -> bool {
    let part = |record: &Record, date: &str| {
        (
            show(record.get("title")),
            show(record.get("amount")),
            date_string(num(record.get(date)), zone),
        )
    };
    let (bill, amount, due) = part(found.bill, "due");
    let (spend, paid, on) = part(found.spend, "at");
    let prompt = format!(
        "Bill: \"{bill}\", ₹{amount}, due {due}.\nPayment: \"{spend}\", ₹{paid}, on {on}.\nIs this payment most likely this bill being paid?"
    );
    generate(model, ASK_SYSTEM, &prompt, 8, None)
        .is_ok_and(|answer| js!(i r"^\W*(yes|haan|ha)\b").test(&answer))
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Nudge {
    pub overdue_tasks: usize,
    pub overdue_bills: usize,
    pub udhaar: usize,
}

/// What is overdue right now.
pub fn find_overdue<'a>(records: impl IntoIterator<Item = &'a Record>, now: i64) -> Nudge {
    let now = now as f64;
    let mut out = Nudge::default();
    for r in records.into_iter().filter(|r| visible(r)) {
        let due = num(r.get("due"));
        if kind(r) == "task"
            && !truthy(r.get("done"))
            && truthy(r.get("due"))
            && due < now
            && !truthy(r.get("every"))
        {
            out.overdue_tasks += 1;
        } else if kind(r) == "bill"
            && num(r.get("remindDaysBefore")) >= 0.0
            && due < now
            && !paid_for(r)
        {
            out.overdue_bills += 1;
        } else if kind(r) == "expense"
            && matches!(string(r, "kind"), "lent" | "borrowed")
            && !truthy(r.get("settled"))
            && truthy(r.get("dueBy"))
            && num(r.get("dueBy")) < now
        {
            out.udhaar += 1;
        }
    }
    out
}

pub fn nudge_text(nudge: Nudge) -> Option<String> {
    let parts: Vec<String> = [
        (nudge.overdue_tasks, "task"),
        (nudge.overdue_bills, "bill"),
        (nudge.udhaar, "loan"),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, what)| format!("{count} {what}{}", if count == 1 { "" } else { "s" }))
    .collect();
    (!parts.is_empty()).then(|| format!("Overdue: {}", parts.join(", ")))
}

pub struct Proactive {
    /// What was marked paid, as `Title ₹amount`.
    pub paid: Vec<String>,
    pub nudge: Option<String>,
    /// Takes the payments back, with `Vault::undo`.
    pub undo: Undo,
}

/// A bill and the payment that settled it.
#[derive(Debug, Clone)]
pub struct PaidBill {
    bill: Record,
    spend: Record,
}

/// Payments already tied to a bill by an earlier look.
fn used_payments(settings: &Record) -> Vec<String> {
    let seen = settings.get("gemmaPaid").and_then(Value::as_array);
    let mut used: Vec<String> = Vec::new();
    for spend in seen.into_iter().flatten().filter_map(Value::as_str) {
        if !used.iter().any(|have| have == spend) {
            used.push(spend.to_owned());
        }
    }
    used
}

/// The bills that the payments show as paid. Needs only copies of the records, so the vault stays free while the
/// model thinks.
pub fn paid_bills(
    records: &[&Record],
    settings: &Record,
    model: &dyn Model,
    now: i64,
    zone: &TimeZone,
) -> Vec<PaidBill> {
    let skip: HashSet<String> = used_payments(settings).into_iter().collect();
    match_bills(records, now, &skip)
        .into_iter()
        .filter(|found| found.sure || says_same(model, found, zone))
        .map(|found| PaidBill {
            bill: found.bill.clone(),
            spend: found.spend.clone(),
        })
        .collect()
}

/// One look around. Bills are matched every time; the overdue nudge comes at most once a day. Call it only while
/// the vault is open.
pub fn proactive_pass(
    vault: &mut Vault,
    model: &dyn Model,
    now: i64,
    zone: &TimeZone,
) -> Result<Proactive> {
    let records: Vec<_> = vault.records()?.values().cloned().collect();
    let records: Vec<&Record> = records.iter().map(|r| &**r).collect();
    let sure = paid_bills(&records, vault.settings()?, model, now, zone);
    note_paid(vault, &sure, now, zone)
}

/// Marks the bills of [`paid_bills`] as paid, and says once a day what is overdue.
pub fn note_paid(
    vault: &mut Vault,
    sure: &[PaidBill],
    now: i64,
    zone: &TimeZone,
) -> Result<Proactive> {
    let mut used = used_payments(vault.settings()?);
    let mut paid = Vec::new();
    let undo = vault.with_undo(|vault| {
        for found in sure {
            let Some(current) = vault.records()?.get(id(&found.bill)) else {
                continue;
            };
            // Changed meanwhile: leave it.
            if current.get("updatedAt") != found.bill.get("updatedAt") {
                continue;
            }
            let amount = found.spend.get("amount").and_then(Value::as_f64);
            let bill = bill_paid(current, amount, now, zone);
            vault.save(bill)?;
            used.push(id(&found.spend).to_owned());
            paid.push(format!(
                "{} ₹{}",
                show(found.bill.get("title")),
                show(found.spend.get("amount"))
            ));
        }
        Ok(())
    })?;
    let today = date_string(now as f64, zone);
    let said = vault.settings()?.get("lastNudge").and_then(Value::as_str) == Some(&today);
    let nudge = if said {
        None
    } else {
        nudge_text(find_overdue(vault.records()?.values().map(|r| &**r), now))
    };
    let mut patch = Record::new();
    if !paid.is_empty() {
        let recent = used.split_off(used.len().saturating_sub(300));
        patch.insert("gemmaPaid".into(), recent.into());
    }
    if nudge.is_some() {
        patch.insert("lastNudge".into(), today.into());
    }
    if !patch.is_empty() {
        vault.update_settings(patch)?;
    }
    Ok(Proactive { paid, nudge, undo })
}
