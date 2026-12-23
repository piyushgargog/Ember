//! Expiry dates on vault documents (`app/src/lib/expiry.ts`): when to remind and what is coming up.
use jiff::tz::TimeZone;
use serde_json::Value;

use crate::{
    Record,
    jsval::{DAY, add_days, date_of, num, string, truthy, wall},
};

pub const DEFAULT_EXPIRY_NOTICE: i64 = 30;
pub(crate) const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec",
];

/// `5 Sept`, as `toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })` writes it.
pub(crate) fn short_date(ms: f64, year: bool, zone: &TimeZone) -> String {
    let Some(date) = date_of(ms, zone) else {
        return "Invalid Date".into();
    };
    let text = format!("{} {}", date.day(), MONTHS[date.month() as usize - 1]);
    if year {
        format!("{text} {}", date.year())
    } else {
        text
    }
}

fn has_expiry(record: &Record) -> bool {
    string(record, "type") == "vault"
        && !truthy(record.get("deletedAt"))
        && !truthy(record.get("secureSpace"))
        && record.get("expires").is_some_and(Value::is_number)
}

fn acknowledged(record: &Record) -> bool {
    record
        .get("expiryAckedFor")
        .is_some_and(|acked| acked.is_number() && num(Some(acked)) == num(record.get("expires")))
}

pub(crate) fn reminder_at(record: &Record, zone: &TimeZone) -> f64 {
    let notice = match record.get("expiryNoticeDays") {
        None | Some(Value::Null) => DEFAULT_EXPIRY_NOTICE as f64,
        value => num(value),
    };
    date_of(num(record.get("expires")), zone)
        .and_then(|date| {
            // As `new Date(y, m, day - notice)`: the day of the month is cut to a whole number.
            let day = (f64::from(date.day()) - notice).trunc();
            day.is_finite()
                .then(|| add_days(date.first_of_month(), day as i64 - 1))?
        })
        .and_then(|date| wall(date, 600.0, zone))
        .map_or(f64::NAN, |at| at as f64)
}

/// 10 am, the chosen number of days before the expiry date. `None` for a record without a usable date.
pub fn expiry_reminder_at(record: &Record, zone: &TimeZone) -> Option<i64> {
    let at = reminder_at(record, zone);
    at.is_finite().then_some(at as i64)
}

/// Documents whose reminder time has come (or that already expired) and were not acknowledged.
pub fn expiring_soon<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    now: i64,
    zone: &TimeZone,
) -> Vec<&'a Record> {
    let mut out: Vec<&Record> = expiry_alerts_for(records)
        .into_iter()
        .filter(|record| {
            reminder_at(record, zone) <= now as f64
                && num(record.get("expires")) > (now - 30 * DAY) as f64
        })
        .collect();
    out.sort_by(|a, b| num(a.get("expires")).total_cmp(&num(b.get("expires"))));
    out
}

pub fn expiry_alerts_for<'a>(records: impl IntoIterator<Item = &'a Record>) -> Vec<&'a Record> {
    records
        .into_iter()
        .filter(|record| has_expiry(record) && !acknowledged(record))
        .collect()
}

/// "expires in 4 weeks".
pub fn expires_in(ms: i64, now: i64, zone: &TimeZone) -> String {
    let midnight = |ms: i64| {
        date_of(ms as f64, zone)
            .and_then(|date| wall(date, 0.0, zone))
            .unwrap_or(ms)
    };
    // Math.round: a half goes up.
    let round = |value: f64| (value + 0.5).floor() as i64;
    let days = round((midnight(ms) - midnight(now)) as f64 / DAY as f64);
    let plural = |count: i64| if count == 1 { "" } else { "s" };
    match days {
        ..0 => format!("expired {} day{} ago", -days, plural(-days)),
        0 => "expires today".into(),
        1..14 => format!("expires in {days} day{}", plural(days)),
        14..60 => format!("expires in {} weeks", round(days as f64 / 7.0)),
        _ => format!("expires {}", short_date(ms as f64, true, zone)),
    }
}
