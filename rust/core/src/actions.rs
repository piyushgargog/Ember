//! Paying a bill, acknowledging a date, taking a medicine and snoozing (`app/src/lib/actions.ts`). Marking a task
//! done is `Vault::complete_task`; undoing any of these is `Vault::with_undo` and `Vault::undo`.
use jiff::{civil::Date, tz::TimeZone};
use serde_json::{Map, Value};

use crate::{
    Error, Record, Result, Vault,
    jsval::{date_of, json_number, num, string, truthy, wall},
    today::{date_occurrence, local, next_occurrence},
};

pub const PAID_LABEL: &str = "Marked paid";
pub const UNDONE_LABEL: &str = "Undone";
pub const CHANGED_SINCE_LABEL: &str = "It changed since then, so it was left as it is.";

/// What to say, next to Undo, after marking this task (as it was before) done.
pub fn done_label(task: &Record) -> &'static str {
    if truthy(task.get("every")) {
        "Reminders stopped"
    } else if string(task, "repeat") != "none" && truthy(task.get("due")) {
        "Done. Next one scheduled"
    } else {
        "Marked done"
    }
}

/// The local day as `YYYY-MM-DD`, the first half of a medicine slot.
pub fn day_key(ms: i64, zone: &TimeZone) -> String {
    date_key(local(ms, zone).date())
}

pub(crate) fn date_key(date: Date) -> String {
    format!("{}-{:02}-{:02}", date.year(), date.month(), date.day())
}

/// `dateOccurrence`: `date_occurrence`, except in the one case where the two apps differ.
pub(crate) fn occurrence(record: &Record, now: i64, zone: &TimeZone) -> Option<i64> {
    date_of(num(record.get("date")), zone)?;
    let at = date_occurrence(record, now, zone);
    let (found, today) = (local(at, zone).date(), local(now, zone).date());
    // The web app moves this year's 1 March (for 29 February) on by a year, so it stays 1 March in a leap year.
    if found.month() == 2
        && found.day() == 29
        && found.year() > today.year()
        && !today.in_leap_year()
    {
        return wall(Date::new(found.year(), 3, 1).ok()?, 0.0, zone);
    }
    Some(at)
}

/// The bill after a payment: a repeating one moves on, a single one stops reminding. `amount` of `None` means
/// the bill's own.
pub fn bill_paid(bill: &Record, amount: Option<f64>, now: i64, zone: &TimeZone) -> Record {
    let mut payment = Map::new();
    payment.insert("paidAt".into(), now.into());
    if let Some(amount) = amount
        .map(json_number)
        .or_else(|| bill.get("amount").cloned())
    {
        payment.insert("amount".into(), amount);
    }
    if let Some(due) = bill.get("due") {
        payment.insert("forDue".into(), due.clone());
    }
    let mut history = bill
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    history.push(payment.into());
    let mut out = bill.clone();
    out.insert("history".into(), history.into());
    if string(bill, "repeat") == "none" {
        out.shift_remove("deletedAt");
        out.shift_remove("snoozedUntil");
        out.insert("remindDaysBefore".into(), (-1).into());
        return out;
    }
    let due = num(bill.get("due"));
    let anchor = match bill.get("anchorDay") {
        None | Some(Value::Null) => {
            date_of(due, zone).map_or(Value::Null, |date| date.day().into())
        }
        Some(anchor) => anchor.clone(),
    };
    let next = if due.is_finite() {
        let day = anchor.as_i64();
        let due = due as i64;
        next_occurrence(due, string(bill, "repeat"), due, day, zone).into()
    } else {
        Value::Null
    };
    out.insert("anchorDay".into(), anchor);
    out.insert("due".into(), next);
    out.shift_remove("snoozedUntil");
    out
}

/// The important date with this year's (or the next) occurrence acknowledged.
pub fn date_acked(record: &Record, now: i64, zone: &TimeZone) -> Record {
    let mut out = record.clone();
    let day = occurrence(record, now, zone).map_or(Value::Null, Value::from);
    out.insert("ackedFor".into(), day);
    out.shift_remove("snoozedUntil");
    out
}

/// The medicine with one `YYYY-MM-DD HH:MM` slot taken.
pub fn med_taken(med: &Record, slot: &str, now: i64) -> Record {
    let mut out = med.clone();
    let mut taken = med
        .get("taken")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    taken.insert(slot.into(), now.into());
    out.insert("taken".into(), taken.into());
    out
}

pub fn snoozed(record: &Record, minutes: i64, now: i64) -> Record {
    let mut out = record.clone();
    out.insert("snoozedUntil".into(), (now + minutes * 60_000).into());
    out
}

impl Vault {
    fn change(&mut self, id: &str, change: impl FnOnce(&Record) -> Record) -> Result<()> {
        let record = self.records()?.get(id);
        let record = record.ok_or_else(|| Error::invalid("This record is gone"))?;
        let changed = change(record);
        self.save(changed).map(drop)
    }

    pub fn pay_bill(
        &mut self,
        id: &str,
        amount: Option<f64>,
        now: i64,
        zone: &TimeZone,
    ) -> Result<()> {
        self.change(id, |bill| bill_paid(bill, amount, now, zone))
    }

    pub fn ack_date(&mut self, id: &str, now: i64, zone: &TimeZone) -> Result<()> {
        self.change(id, |record| date_acked(record, now, zone))
    }

    pub fn take_med(&mut self, id: &str, slot: &str, now: i64) -> Result<()> {
        self.change(id, |med| med_taken(med, slot, now))
    }

    pub fn snooze(&mut self, id: &str, minutes: i64, now: i64) -> Result<()> {
        self.change(id, |record| snoozed(record, minutes, now))
    }
}
