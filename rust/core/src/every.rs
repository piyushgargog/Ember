//! "Har 1 ghante paani peene ki yaad dilana": reminders that ring every N minutes inside a daily window
//! (`app/src/lib/every.ts`). Each ping rings once, and the series runs until the task is marked done.
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Record, parse::js::re};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Every {
    pub minutes: i64,
    /// Daily window, "HH:MM". "00:00" to "24:00" means round the clock. Unset until the user picks one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Pings at or before this time were acknowledged in the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ack: Option<i64>,
}

pub const MIN_EVERY: i64 = 15;
pub const DAY_WINDOW: (&str, &str) = ("08:00", "22:00");
pub const ALL_DAY: (&str, &str) = ("00:00", "24:00");

const PARTS: &str = "subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night";
const UNTIL: &str = r"(?:se|sey|say|to|till|til|until|upto|up to|-|–|—)";
const BEECH: &str = r"(?:ke\s+)?(?:beech|bich|bech)(?:\s+(?:mein|mai|me|men))?";

fn time() -> String {
    format!(r"(?:({PARTS})\s+)?(\d{{1,2}})(?:[:.](\d{{2}}))?\s*(?:baje|bje)?\s*(am|pm)?")
}

fn end() -> String {
    format!(r"(?:\s*(?:baje\s+)?(?:tak|{BEECH}))?")
}

/// Whether the series has hours of its own.
fn hours(every: &Every) -> Option<(&str, &str)> {
    let from = every.from.as_deref().filter(|time| !time.is_empty())?;
    let to = every.to.as_deref().filter(|time| !time.is_empty())?;
    Some((from, to))
}

/// A saved series without chosen hours rings 8 am to 10 pm, the hours the editor shows for it, instead of never.
pub fn with_window(every: &Every) -> Every {
    let mut every = every.clone();
    if hours(&every).is_none() {
        every.from = Some(DAY_WINDOW.0.into());
        every.to = Some(DAY_WINDOW.1.into());
    }
    every
}

fn word_number(word: &str) -> Option<i64> {
    Some(match word {
        "ek" => 1,
        "do" => 2,
        "teen" | "tin" => 3,
        "chaar" | "char" => 4,
        "paanch" | "panch" => 5,
        "chhe" => 6,
        "saat" => 7,
        "aath" => 8,
        _ => return word.parse().ok(),
    })
}

fn hhmm(hour: i64, minute: i64) -> String {
    format!("{hour:02}:{minute:02}")
}

fn daytime(part: Option<&str>) -> bool {
    part.is_some_and(|part| re!("dopahar|dupahar|afternoon|shaam|sham|evening").is_match(part))
}

fn night(part: Option<&str>) -> bool {
    part.is_some_and(|part| re!("raat|night").is_match(part))
}

fn hour24(hour: i64, part: Option<&str>, ampm: Option<&str>) -> i64 {
    match ampm {
        Some("pm") => return if hour < 12 { hour + 12 } else { hour },
        Some("am") => return if hour == 12 { 0 } else { hour },
        _ => {}
    }
    if daytime(part) {
        return if hour < 12 { hour + 12 } else { hour };
    }
    if night(part) {
        return match hour {
            12 => 24,
            6..12 => hour + 12,
            _ => hour,
        };
    }
    hour
}

fn part_hour(part: &str, hours: [i64; 4]) -> i64 {
    if re!("subah|savere|morning").is_match(part) {
        hours[0]
    } else if re!("dopahar|dupahar|afternoon").is_match(part) {
        hours[1]
    } else if re!("shaam|sham|evening").is_match(part) {
        hours[2]
    } else {
        hours[3]
    }
}

fn without(text: &str, found: &str) -> String {
    text.replacen(found, " ", 1)
}

/// Finds "har 15 min", "har 2 ghante" or "hourly" and an optional window; returns the text without them.
pub fn parse_every(input: &str) -> Option<(Every, String)> {
    let interval = re!(
        r"\b(?:har|every|each|hr)\s+(?:(\d{1,3}|ek|do|teen|tin|chaar|char|paanch|panch|chhe|saat|aath)\s*)?(aadhe|adhe|aadha|adha|half(?:\s+an?)?)?\s*(min(?:ute|ut|at|it)?s?|ghante|ghanta|ghnte|hours?|hrs?)\b|\bhourly\b"
    );
    let found = interval.captures(input)?;
    let minutes = if &found[0] == "hourly" {
        60.0
    } else {
        let n = found
            .get(1)
            .and_then(|n| word_number(n.as_str()))
            .unwrap_or(1) as f64;
        let in_hours = found[3].starts_with(['h', 'g']);
        match (found.get(2), in_hours) {
            (Some(_), true) => 30.0,
            (Some(_), false) => n / 2.0,
            (None, true) => n * 60.0,
            (None, false) => n,
        }
    };
    let mut rest = without(input, &found[0]);
    let mut every = Every {
        minutes: MIN_EVERY.max((minutes + 0.5).floor() as i64),
        ..Every::default()
    };

    let round = re!(
        r"\b(?:24 ?(?:ghante|ghanta|hours?|hrs?)|24 ?x ?7|24/7|poore din(?: (?:aur )?raat)?|din (?:aur )?raat|din-raat|all day|round the clock|day and night)\b"
    );
    let part_range = re!(format!(
        r"(?:\b(?:from|between)\s+)?\b(?:the\s+)?({PARTS})\s+(?:{UNTIL}|and|aur)\s+(?:the\s+)?({PARTS}){}\b",
        end()
    ));
    let range = re!(format!(
        r"(?:\b(?:from|between)\s+)?\b{t}\s*{UNTIL}\s*{t}{}\b",
        end(),
        t = time()
    ));
    let between = re!(format!(
        r"\bbetween\s+{t}\s*(?:and|&|aur)\s*{t}\b",
        t = time()
    ));
    let beech = re!(format!(
        r"\b{t}\s*(?:and|&|aur)\s*{t}\s*{BEECH}\b",
        t = time()
    ));

    if let Some(found) = round.find(&rest) {
        every.from = Some(ALL_DAY.0.into());
        every.to = Some(ALL_DAY.1.into());
        rest = without(&rest, found.as_str());
    } else if let Some(found) = part_range.captures(&rest) {
        every.from = Some(hhmm(part_hour(&found[1], [8, 12, 17, 20]), 0));
        every.to = Some(hhmm(part_hour(&found[2], [11, 16, 20, 23]), 0));
        rest = without(&rest, &found[0]);
    } else if let Some(found) = range
        .captures(&rest)
        .or_else(|| between.captures(&rest))
        .or_else(|| beech.captures(&rest))
    {
        let group = |i: usize| found.get(i).map(|group| group.as_str());
        let number = |i: usize| group(i).and_then(|n| n.parse::<i64>().ok()).unwrap_or(0);
        let mut from = hour24(number(2), group(1), group(4));
        let mut to = hour24(number(6), group(5), group(8));
        // "1 se 5" means the afternoon.
        if group(1).is_none() && group(4).is_none() && (1..=6).contains(&from) {
            from += 12;
        }
        // "9 se 9 tak" means 9 am to 9 pm.
        if group(5).is_none() && group(8).is_none() && to <= from && to < 12 {
            to += 12;
        }
        // to < from: the window runs past midnight ("raat 10 se subah 2 tak").
        if from < 24 && to <= 24 && to != from {
            every.from = Some(hhmm(from, number(3)));
            every.to = Some(hhmm(to, if to == 24 { 0 } else { number(7) }));
            rest = without(&rest, &found[0]);
        }
    }
    Some((every, rest))
}

/// The record form, which the reminders work on.
fn record(every: &Every) -> Record {
    match serde_json::to_value(every) {
        Ok(Value::Object(map)) => map,
        _ => Record::default(),
    }
}

/// Ping times from `start` up to `end`, aligned to the window's start each day. The web app's limit is 150.
pub fn every_slots(every: &Every, start: i64, end: i64, max: usize, zone: &TimeZone) -> Vec<i64> {
    crate::every_slots::every_slots(&record(every), start, end, max, zone)
}

/// "Every 2 hours, 9 am–9 pm".
pub fn every_label(every: &Every) -> String {
    crate::every_slots::every_label(&record(every))
}
