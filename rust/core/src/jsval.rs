//! How JavaScript reads, compares and prints the values in a record, for the logic ported from the web app.
use jiff::{Span, civil::Date, tz::TimeZone};
use serde_json::Value;

use crate::{Record, today::local};

pub(crate) const DAY: i64 = 86_400_000;

/// `if (value)`.
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(_) => true,
    }
}

/// A field used in arithmetic: a missing one is NaN, which fails every comparison, and `null` is 0.
pub(crate) fn num(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => f64::from(u8::from(*value)),
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// A field inside a template string.
pub(crate) fn show(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Number(value)) => number_text(value.as_f64().unwrap_or(f64::NAN)),
        Some(other) => other.to_string(),
    }
}

pub(crate) fn string<'a>(record: &'a Record, field: &str) -> &'a str {
    record
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// `Number.prototype.toString`.
pub(crate) fn number_text(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n == 0.0 {
        "0".into()
    } else if n.abs() >= 1e21 || n.abs() < 1e-6 {
        let text = format!("{n:e}");
        if text.contains("e-") {
            text
        } else {
            text.replace('e', "e+")
        }
    } else {
        n.to_string()
    }
}

/// A number as `JSON.stringify` writes it: whole numbers without `.0`.
pub(crate) fn json_number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 9e18 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

/// `Math.max`, which unlike `f64::max` gives NaN when either side is NaN.
pub(crate) fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

pub(crate) fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

pub(crate) fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub(crate) fn trim(text: &str) -> &str {
    text.trim_matches(space)
}

/// The local calendar day `ms` falls in; `None` for an invalid date.
pub(crate) fn date_of(ms: f64, zone: &TimeZone) -> Option<Date> {
    ms.is_finite().then(|| local(ms as i64, zone).date())
}

/// `new Date(year, month, day, 0, minutes)`: a clock time that a time zone change skips moves forward.
pub(crate) fn wall(date: Date, minutes: f64, zone: &TimeZone) -> Option<i64> {
    if !minutes.is_finite() {
        return None;
    }
    let when = date
        .to_datetime(Default::default())
        .checked_add(Span::new().try_minutes(minutes.trunc() as i64).ok()?)
        .ok()?;
    let zoned = zone.to_ambiguous_zoned_datetime(when).compatible().ok()?;
    Some(zoned.timestamp().as_millisecond())
}

pub(crate) fn add_days(date: Date, days: i64) -> Option<Date> {
    date.checked_add(Span::new().try_days(days).ok()?).ok()
}
