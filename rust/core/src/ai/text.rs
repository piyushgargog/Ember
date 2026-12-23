//! JavaScript behaviour the assistant depends on: its regular expressions, string lengths, sorting and dates.
use std::ops::Range;

use jiff::tz::TimeZone;
use regex::Regex;

use crate::{
    Record,
    expiry::MONTHS,
    jsval::{date_of, show, space, string, truthy},
    today::local,
};

const SPACE: &str = r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

/// A JavaScript regular expression without the `u` flag: `\b`, `\w` and `\d` are ASCII. With `fold` (the `i`
/// flag) the text is compared with its ASCII letters in lower case, so the pattern is written in lower case.
pub(super) struct Js {
    regex: Regex,
    fold: bool,
}

impl Js {
    pub(super) fn new(pattern: &str, fold: bool) -> Self {
        let mut out = String::new();
        let mut chars = pattern.chars();
        let mut classes = 0;
        while let Some(c) = chars.next() {
            match c {
                '\\' => match chars.next() {
                    Some('b') => out.push_str(r"(?-u:\b)"),
                    Some('w') => out.push_str("[0-9A-Za-z_]"),
                    Some('d') => out.push_str("[0-9]"),
                    Some('D') => out.push_str("[^0-9]"),
                    Some('s') => out.push_str(SPACE),
                    Some('S') => {
                        out.push_str("[^");
                        out.push_str(&SPACE[1..]);
                    }
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                },
                '[' => {
                    classes += 1;
                    out.push(c);
                }
                ']' => {
                    classes -= 1;
                    out.push(c);
                }
                '.' if classes == 0 => out.push_str(r"[^\n\r\u{2028}\u{2029}]"),
                _ => out.push(c),
            }
        }
        Self {
            regex: Regex::new(&out).expect("fixed pattern"),
            fold,
        }
    }

    fn seen<'a>(&self, text: &'a str) -> std::borrow::Cow<'a, str> {
        if self.fold {
            text.to_ascii_lowercase().into()
        } else {
            text.into()
        }
    }

    pub(super) fn test(&self, text: &str) -> bool {
        self.regex.is_match(&self.seen(text))
    }

    /// Where the first match and each of its groups are.
    pub(super) fn find(&self, text: &str) -> Option<Vec<Option<Range<usize>>>> {
        let seen = self.seen(text);
        let found = self.regex.captures(&seen)?;
        Some(found.iter().map(|group| group.map(|m| m.range())).collect())
    }

    /// The first match and its groups, as written in the text; a group that did not take part is empty.
    pub(super) fn captures<'a>(&self, text: &'a str) -> Option<Vec<Option<&'a str>>> {
        let found = self.find(text)?;
        Some(
            found
                .into_iter()
                .map(|range| range.map(|range| &text[range]))
                .collect(),
        )
    }

    fn ranges(&self, text: &str) -> Vec<Range<usize>> {
        let seen = self.seen(text);
        self.regex.find_iter(&seen).map(|m| m.range()).collect()
    }

    pub(super) fn matches<'a>(&self, text: &'a str) -> Vec<&'a str> {
        self.ranges(text).into_iter().map(|r| &text[r]).collect()
    }

    pub(super) fn split<'a>(&self, text: &'a str) -> Vec<&'a str> {
        let mut out = Vec::new();
        let mut start = 0;
        for range in self.ranges(text) {
            out.push(&text[start..range.start]);
            start = range.end;
        }
        out.push(&text[start..]);
        out
    }

    pub(super) fn replace_with(&self, text: &str, with: impl Fn(&str) -> String) -> String {
        let mut out = String::new();
        let mut start = 0;
        for range in self.ranges(text) {
            out.push_str(&text[start..range.start]);
            out.push_str(&with(&text[range.clone()]));
            start = range.end;
        }
        out.push_str(&text[start..]);
        out
    }

    pub(super) fn replace_all(&self, text: &str, with: &str) -> String {
        self.replace_with(text, |_| with.to_owned())
    }

    pub(super) fn replace_first(&self, text: &str, with: &str) -> String {
        match self.ranges(text).first() {
            Some(range) => format!("{}{with}{}", &text[..range.start], &text[range.end..]),
            None => text.to_owned(),
        }
    }
}

/// A fixed [`Js`] pattern, compiled once. `js!(i "…")` has the `i` flag.
macro_rules! js {
    (i $pattern:expr) => {{
        static PATTERN: std::sync::LazyLock<$crate::ai::text::Js> =
            std::sync::LazyLock::new(|| $crate::ai::text::Js::new($pattern, true));
        &*PATTERN
    }};
    ($pattern:expr) => {{
        static PATTERN: std::sync::LazyLock<$crate::ai::text::Js> =
            std::sync::LazyLock::new(|| $crate::ai::text::Js::new($pattern, false));
        &*PATTERN
    }};
}
pub(super) use js;

/// `text.length`.
pub(super) fn len16(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, max)`. A character cut in half becomes U+FFFD.
pub(super) fn first16(text: &str, max: usize) -> String {
    if len16(text) <= max {
        return text.to_owned();
    }
    String::from_utf16_lossy(&text.encode_utf16().take(max).collect::<Vec<_>>())
}

/// `text.slice(from)`.
pub(super) fn from16(text: &str, from: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().skip(from).collect::<Vec<_>>())
}

/// `Number(text)`.
pub(super) fn to_number(text: &str) -> f64 {
    let text = text.trim_matches(space);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if text.len() > 2
            && text
                .get(..2)
                .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
        {
            return u64::from_str_radix(&text[2..], radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if text
            .chars()
            .all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) =>
        {
            text.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

/// `Math.round`.
pub(super) fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// The keys of an object in the order JavaScript lists them: whole numbers first.
pub(super) fn keys(object: &Record) -> Vec<String> {
    let index = |key: &str| {
        key.parse::<u32>()
            .ok()
            .filter(|n| *n < u32::MAX && n.to_string() == key)
    };
    let mut numbers: Vec<&String> = object.keys().filter(|k| index(k).is_some()).collect();
    numbers.sort_by_key(|k| index(k));
    let names = object.keys().filter(|k| index(k).is_none());
    numbers.into_iter().chain(names).cloned().collect()
}

/// `Array.prototype.sort` as V8 runs it below 64 entries: binary insertion after the first run. It matters only
/// for a comparison that contradicts itself; for any other this is an ordinary stable sort.
pub(super) fn v8_sort<T>(list: &mut [T], compare: impl Fn(&T, &T) -> f64) {
    if list.len() < 2 {
        return;
    }
    let less = |a: &T, b: &T| compare(a, b) < 0.0;
    let descending = less(&list[1], &list[0]);
    let mut run = 2;
    while run < list.len() && less(&list[run], &list[run - 1]) == descending {
        run += 1;
    }
    if descending {
        list[..run].reverse();
    }
    for start in run..list.len() {
        let (mut left, mut right) = (0, start);
        while left < right {
            let middle = left + (right - left) / 2;
            if less(&list[start], &list[middle]) {
                right = middle;
            } else {
                left = middle + 1;
            }
        }
        list[left..=start].rotate_right(1);
    }
}

const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/// `toDateString()`: `Wed Dec 23 2026`.
pub(super) fn date_string(ms: f64, zone: &TimeZone) -> String {
    let Some(date) = date_of(ms, zone) else {
        return "Invalid Date".into();
    };
    let weekday = WEEKDAYS[date.weekday().to_monday_zero_offset() as usize];
    let month = &MONTHS[date.month() as usize - 1][..3];
    format!("{weekday} {month} {:02} {:04}", date.day(), date.year())
}

/// `HH:MM`.
pub(super) fn clock_time(ms: i64, zone: &TimeZone) -> String {
    let time = local(ms, zone);
    format!("{:02}:{:02}", time.hour(), time.minute())
}

fn twelve_hour(ms: i64, zone: &TimeZone) -> String {
    let time = local(ms, zone);
    let hour = match time.hour() % 12 {
        0 => 12,
        hour => hour,
    };
    let half = if time.hour() < 12 { "am" } else { "pm" };
    format!("{hour}:{:02} {half}", time.minute())
}

/// `23 Dec, 2:00 pm`.
pub(super) fn day_time(ms: i64, zone: &TimeZone) -> String {
    let date = local(ms, zone).date();
    let month = MONTHS[date.month() as usize - 1];
    format!("{} {month}, {}", date.day(), twelve_hour(ms, zone))
}

/// `fmtWhen`: `Wed, 23 Dec, 2:00 pm`.
pub(super) fn when_text(ms: f64, zone: &TimeZone) -> String {
    let Some(date) = date_of(ms, zone) else {
        return "Invalid Date".into();
    };
    let weekday = WEEKDAYS[date.weekday().to_monday_zero_offset() as usize];
    format!("{weekday}, {}", day_time(ms as i64, zone))
}

pub(super) fn id(record: &Record) -> &str {
    string(record, "id")
}

pub(super) fn kind(record: &Record) -> &str {
    string(record, "type")
}

/// What a record is called.
pub fn record_name(record: &Record) -> String {
    show(record.get(if kind(record) == "med" {
        "name"
    } else {
        "title"
    }))
}

/// Vault entries, secret notes and Secure Space: never shown to the model, never in a result.
pub(super) fn private(record: &Record) -> bool {
    kind(record) == "vault" || truthy(record.get("secret")) || truthy(record.get("secureSpace"))
}

/// What the model may be shown.
pub(super) fn visible(record: &Record) -> bool {
    !private(record) && !truthy(record.get("deletedAt"))
}
