//! The parts of JavaScript the web parser leans on: its regex classes, its whitespace, its numbers and its `Date`.
use jiff::{Timestamp, civil, tz::TimeZone};
use regex::Regex;

const SPACE: &str =
    r"\x09-\x0D\x20\xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// A pattern written as in JavaScript: `\b`, `\d`, `\w` and `\s` mean what they mean there.
pub(crate) fn regex(pattern: &str) -> Regex {
    let mut out = String::with_capacity(pattern.len() * 2);
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('b') => out.push_str(r"(?-u:\b)"),
            Some('d') => out.push_str("[0-9]"),
            Some('w') => out.push_str("[A-Za-z0-9_]"),
            Some('W') => out.push_str("[^A-Za-z0-9_]"),
            Some('s') => out.extend(["[", SPACE, "]"]),
            Some('S') => out.extend(["[^", SPACE, "]"]),
            Some(other) => out.extend(['\\', other]),
            None => out.push('\\'),
        }
    }
    Regex::new(&out).expect("a fixed pattern")
}

/// A regex compiled on first use.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| $crate::parse::js::regex(&$pattern));
        &*RE
    }};
}
pub(crate) use re;

pub(crate) fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(crate) fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `String(number)`.
pub(crate) fn number(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if value == 0.0 {
        "0".into()
    } else if value.abs() >= 1e21 {
        format!("{value:e}").replace('e', "e+").replace("e+-", "e-")
    } else if value.abs() < 1e-6 {
        format!("{value:e}")
    } else {
        format!("{value}")
    }
}

/// Upper case for the first UTF-16 unit, so a character outside the basic plane is left alone.
pub(crate) fn cap(text: &str) -> String {
    match text.chars().next() {
        Some(first) if first.len_utf16() == 1 => first
            .to_uppercase()
            .chain(text[first.len_utf8()..].chars())
            .collect(),
        _ => text.to_owned(),
    }
}

const DAY_MS: i64 = 86_400_000;
/// The furthest a JavaScript `Date` reaches from 1970.
const MAX_TIME: i64 = 8_640_000_000_000_000;
/// The calendar repeats every 400 years.
const CYCLE_DAYS: i64 = 146_097;

/// Local date and clock. `month` counts from 1.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Local {
    pub year: i64,
    pub month: i64,
    pub day: i64,
    pub hour: i64,
    pub minute: i64,
    pub second: i64,
    pub milli: i64,
    /// Sunday is 0.
    pub weekday: i64,
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * CYCLE_DAYS + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = days.div_euclid(CYCLE_DAYS);
    let of_era = days - era * CYCLE_DAYS;
    let year = (of_era - of_era / 1460 + of_era / 36524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year + year / 4 - year / 100);
    let month = (5 * of_year + 2) / 153;
    let day = of_year - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    (year + era * 400 + i64::from(month <= 2), month, day)
}

pub(crate) fn days_in_month(year: i64, month: i64) -> i64 {
    days_from_civil(year, month + 1, 1) - days_from_civil(year, month, 1)
}

/// Milliseconds as if the local clock were UTC (`Date.UTC` without its two-digit years). `month` counts from 1 and
/// every part may run over into the next.
pub(crate) fn utc(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    milli: i64,
) -> Option<i64> {
    const LIMIT: i64 = 1_000_000_000_000_000;
    if [year, month, day, hour, minute, second, milli]
        .iter()
        .any(|part| !(-LIMIT..=LIMIT).contains(part))
    {
        return None;
    }
    let year = year.checked_add((month - 1).div_euclid(12))?;
    if !(-1_000_000..=1_000_000).contains(&year) {
        return None;
    }
    let days = days_from_civil(year, (month - 1).rem_euclid(12) + 1, 1).checked_add(day - 1)?;
    days.checked_mul(DAY_MS)?
        .checked_add(hour.checked_mul(3_600_000)?)?
        .checked_add(minute.checked_mul(60_000)?)?
        .checked_add(second.checked_mul(1000)?)?
        .checked_add(milli)
}

/// Moves a time into the years `jiff` knows, by whole 400-year cycles so the calendar stays the same.
fn known(ms: i64) -> i64 {
    const FAR: i64 = 200_000 * DAY_MS * 10;
    if (-FAR..=FAR).contains(&ms) {
        ms
    } else {
        ms.rem_euclid(CYCLE_DAYS * DAY_MS)
    }
}

/// A time zone, with `Date`'s arithmetic. Invalid dates are `None`.
pub(crate) struct Clock<'a>(pub &'a TimeZone);

impl Clock<'_> {
    pub fn local(&self, ms: i64) -> Local {
        let ms = ms.clamp(-MAX_TIME, MAX_TIME);
        let instant = Timestamp::from_millisecond(known(ms)).unwrap_or_default();
        let shifted = ms + i64::from(self.0.to_offset(instant).seconds()) * 1000;
        let days = shifted.div_euclid(DAY_MS);
        let rest = shifted.rem_euclid(DAY_MS);
        let (year, month, day) = civil_from_days(days);
        Local {
            year,
            month,
            day,
            hour: rest / 3_600_000,
            minute: rest / 60_000 % 60,
            second: rest / 1000 % 60,
            milli: rest % 1000,
            weekday: (days + 4).rem_euclid(7),
        }
    }

    /// The instant of a local time given as `utc` milliseconds. A skipped hour moves forward.
    pub fn instant(&self, wall: i64) -> Option<i64> {
        let near = known(wall);
        let days = near.div_euclid(DAY_MS);
        let rest = near.rem_euclid(DAY_MS);
        let (year, month, day) = civil_from_days(days);
        let when = civil::DateTime::new(
            i16::try_from(year).ok()?,
            month as i8,
            day as i8,
            (rest / 3_600_000) as i8,
            (rest / 60_000 % 60) as i8,
            (rest / 1000 % 60) as i8,
            (rest % 1000) as i32 * 1_000_000,
        )
        .ok()?;
        let found = self.0.to_ambiguous_zoned_datetime(when).compatible().ok()?;
        let offset = near - found.timestamp().as_millisecond();
        Some(wall - offset).filter(|ms| (-MAX_TIME..=MAX_TIME).contains(ms))
    }

    /// `new Date(year, month - 1, day, hour, minute)`, where years 0 to 99 mean the 1900s.
    pub fn date(&self, year: i64, month: i64, day: i64, hour: i64, minute: i64) -> Option<i64> {
        let year = if (0..=99).contains(&year) {
            year + 1900
        } else {
            year
        };
        self.instant(utc(year, month, day, hour, minute, 0, 0)?)
    }

    /// Changes parts of a local time, as `setDate`, `setMonth` and `setHours` do.
    pub fn set(&self, ms: i64, change: impl FnOnce(&mut Local)) -> Option<i64> {
        let mut at = self.local(ms);
        change(&mut at);
        self.instant(utc(
            at.year, at.month, at.day, at.hour, at.minute, at.second, at.milli,
        )?)
    }
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec",
];

/// "Mon, 14 Dec", as `toLocaleDateString('en-IN')` writes it.
pub(crate) fn day_label(ms: Option<i64>, clock: &Clock) -> String {
    let Some(ms) = ms else {
        return "Invalid Date".into();
    };
    let at = clock.local(ms);
    format!(
        "{}, {} {}",
        WEEKDAYS[at.weekday as usize],
        at.day,
        MONTHS[at.month as usize - 1]
    )
}

/// "Mon, 14 Dec, 5:00 pm".
pub(crate) fn when_label(ms: Option<i64>, clock: &Clock) -> String {
    let Some(ms) = ms else {
        return "Invalid Date".into();
    };
    let at = clock.local(ms);
    format!(
        "{}, {}:{:02} {}",
        day_label(Some(ms), clock),
        (at.hour + 11) % 12 + 1,
        at.minute,
        if at.hour < 12 { "am" } else { "pm" }
    )
}
