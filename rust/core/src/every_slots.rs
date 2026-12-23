//! The part of `app/src/lib/every.ts` that reminders need: when an interval reminder rings and how it is described.
use jiff::tz::TimeZone;
use serde_json::Value;

use crate::{
    Record,
    jsval::{add_days, date_of, number_text, show, truthy, wall},
};

const MIN_EVERY: f64 = 15.0;

/// A series without chosen hours rings 8 am to 10 pm instead of never.
pub fn with_window(every: &Record) -> Record {
    let mut window = every.clone();
    if !truthy(every.get("from")) || !truthy(every.get("to")) {
        window.insert("from".into(), "08:00".into());
        window.insert("to".into(), "22:00".into());
    }
    window
}

/// Minutes after midnight of `HH:MM`; NaN when it is not a time.
fn minute_of(time: Option<&Value>) -> f64 {
    let mut parts = time.and_then(Value::as_str).unwrap_or_default().split(':');
    let mut part = || match parts.next().map(str::trim) {
        Some("") => 0.0,
        Some(text) => text.parse().unwrap_or(f64::NAN),
        None => f64::NAN,
    };
    let hours = part();
    hours * 60.0 + part()
}

/// Ping times from `start` up to `end`, aligned to the window's start each day, at most `max` of them.
pub fn every_slots(every: &Record, start: i64, end: i64, max: usize, zone: &TimeZone) -> Vec<i64> {
    let step = crate::jsval::num(every.get("minutes"));
    let mut out = Vec::new();
    if step < MIN_EVERY {
        return out;
    }
    let window = with_window(every);
    let from = minute_of(window.get("from"));
    let mut to = minute_of(window.get("to"));
    if to <= from {
        to += 1440.0; // a night window ends the next morning
    }
    // A day has no use for minutes past its window, however wrong the saved window is.
    let to = to.min(from + 2.0 * 1440.0);
    // Start a day early: yesterday's night window may still be running at `start`.
    let mut day = date_of(start as f64, zone).and_then(|date| add_days(date, -1));
    while let Some(date) = day {
        if wall(date, 0.0, zone).is_none_or(|midnight| midnight >= end) || out.len() >= max {
            break;
        }
        let mut minute = from;
        while minute < to && out.len() < max {
            // A skipped DST hour must not double a slot.
            if let Some(at) = wall(date, minute, zone)
                && at >= start
                && at < end
                && out.last().is_none_or(|last| at > *last)
            {
                out.push(at);
            }
            minute += step;
        }
        day = add_days(date, 1);
    }
    out
}

fn clock(time: &str) -> String {
    let mut parts = time
        .split(':')
        .map(|part| part.trim().parse::<f64>().unwrap_or(f64::NAN));
    let hour = parts.next().unwrap_or(f64::NAN);
    let minute = parts.next().unwrap_or(f64::NAN);
    let twelve = hour % 12.0;
    let twelve = if twelve == 0.0 || twelve.is_nan() {
        12.0
    } else {
        twelve
    };
    let minutes = if minute == 0.0 || minute.is_nan() {
        String::new()
    } else {
        format!(":{:0>2}", number_text(minute))
    };
    let half = if hour < 12.0 || hour == 24.0 {
        "am"
    } else {
        "pm"
    };
    format!("{}{minutes} {half}", number_text(twelve))
}

/// "Every 2 hours, 9 am–9 pm".
pub fn every_label(every: &Record) -> String {
    let minutes = crate::jsval::num(every.get("minutes"));
    let unit = if minutes % 60.0 == 0.0 {
        let plural = if minutes == 60.0 { "" } else { "s" };
        format!("{} hour{plural}", number_text(minutes / 60.0))
    } else {
        format!("{} min", show(every.get("minutes")))
    };
    let (from, to) = (every.get("from"), every.get("to"));
    if !truthy(from) || !truthy(to) {
        return format!("Every {unit}");
    }
    let (from, to) = (show(from), show(to));
    let window = if from == "00:00" && to == "24:00" {
        "all day and night".to_owned()
    } else {
        format!("{}–{}", clock(&from), clock(&to))
    };
    format!("Every {unit}, {window}")
}
