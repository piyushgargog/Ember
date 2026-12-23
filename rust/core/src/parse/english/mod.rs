//! The English dates and times the web app leaves to `chrono-node` 2.10.3 (`chrono.parse(s, now, { forwardDate: true })`):
//! its casual English parsers and refiners, in its order. The sentence arrives in lower case with single spaces, so
//! the patterns carry no capitals. Regex has no look-ahead, so a trailing one is matched after the part that counts.
use std::collections::BTreeMap;

use super::js::{Clock, Local, re, utc};

mod parsers;
mod refiners;
mod zones;

const DAY: usize = 0;
const MONTH: usize = 1;
const YEAR: usize = 2;
const HOUR: usize = 3;
const MINUTE: usize = 4;
const SECOND: usize = 5;
const MILLI: usize = 6;
const WEEKDAY: usize = 7;
/// 0 is am and 1 is pm.
const MERIDIEM: usize = 8;
/// Minutes east of UTC.
const ZONE: usize = 9;
const FIELDS: usize = 10;

const AM: i64 = 0;
const PM: i64 = 1;

/// The units a length of time is given in ("2 weeks", "half an hour").
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Unit {
    Year,
    Quarter,
    Month,
    Week,
    Day,
    Hour,
    Minute,
    Second,
    Milli,
}

type Duration = BTreeMap<Unit, f64>;

fn one(unit: Unit, amount: f64) -> Duration {
    Duration::from([(unit, amount)])
}

fn reversed(mut duration: Duration) -> Duration {
    duration.values_mut().for_each(|amount| *amount = -*amount);
    duration
}

/// `addDuration`: whole units first, the fraction handed to the next smaller unit.
fn add(clock: &Clock, ms: Option<i64>, duration: &mut Duration) -> Option<i64> {
    let mut at = ms;
    let units = [
        (Unit::Year, Some((Unit::Month, 12.0))),
        (Unit::Quarter, Some((Unit::Month, 3.0))),
        (Unit::Month, Some((Unit::Week, 4.0))),
        (Unit::Week, Some((Unit::Day, 7.0))),
        (Unit::Day, Some((Unit::Hour, 24.0))),
        (Unit::Hour, Some((Unit::Minute, 60.0))),
        (Unit::Minute, Some((Unit::Second, 60.0))),
        (Unit::Second, Some((Unit::Milli, 1000.0))),
        (Unit::Milli, None),
    ];
    for (unit, smaller) in units {
        let Some(&amount) = duration.get(&unit) else {
            continue;
        };
        let whole = amount.floor();
        let n = whole as i64;
        at = at.and_then(|at| {
            clock.set(at, |d: &mut Local| {
                let (field, times) = match unit {
                    Unit::Year => (&mut d.year, 1),
                    Unit::Quarter => (&mut d.month, 3),
                    Unit::Month => (&mut d.month, 1),
                    Unit::Week => (&mut d.day, 7),
                    Unit::Day => (&mut d.day, 1),
                    Unit::Hour => (&mut d.hour, 1),
                    Unit::Minute => (&mut d.minute, 1),
                    Unit::Second => (&mut d.second, 1),
                    Unit::Milli => (&mut d.milli, 1),
                };
                *field = field.saturating_add(n.saturating_mul(times));
            })
        });
        let fraction = amount - whole;
        if let Some((next, scale)) = smaller
            && fraction > 0.0
        {
            let mut carried = fraction * scale;
            if !matches!(unit, Unit::Year | Unit::Quarter | Unit::Month) {
                carried = (carried + 0.5).floor();
            }
            *duration.entry(next).or_insert(0.0) += carried;
        }
    }
    at
}

/// What chrono calls the reference: the moment the sentence was said.
struct Said<'a> {
    now: i64,
    clock: &'a Clock<'a>,
}

impl Said<'_> {
    fn local(&self) -> Local {
        self.clock.local(self.now)
    }

    /// Whole minutes east of UTC at `ms`.
    fn offset(&self, ms: i64) -> i64 {
        let at = self.clock.local(ms);
        let wall = utc(
            at.year, at.month, at.day, at.hour, at.minute, at.second, at.milli,
        )
        .unwrap_or(ms);
        (wall - ms) / 60_000
    }
}

/// `ParsingComponents`: what the words said (`known`) and what was assumed (`implied`).
#[derive(Clone, Default)]
struct Parts {
    known: [Option<i64>; FIELDS],
    implied: [Option<i64>; FIELDS],
    /// Built from a length of time ("in 2 days").
    relative: bool,
    /// Built from a word such as "noon" or "today", which gives its am or pm weight.
    casual: bool,
}

impl Parts {
    /// Everything assumed from the moment the sentence was said, at noon.
    fn new(at: Local) -> Self {
        let mut parts = Self::default();
        for (field, value) in [
            (DAY, at.day),
            (MONTH, at.month),
            (YEAR, at.year),
            (HOUR, 12),
            (MINUTE, 0),
            (SECOND, 0),
            (MILLI, 0),
        ] {
            parts.imply(field, value);
        }
        parts
    }

    fn get(&self, field: usize) -> Option<i64> {
        self.known[field].or(self.implied[field])
    }

    /// `get` for the fields every component has.
    fn at(&self, field: usize) -> i64 {
        self.get(field).unwrap_or(0)
    }

    fn certain(&self, field: usize) -> bool {
        self.known[field].is_some()
    }

    fn imply(&mut self, field: usize, value: i64) {
        if self.known[field].is_none() {
            self.implied[field] = Some(value);
        }
    }

    fn assign(&mut self, field: usize, value: i64) {
        self.known[field] = Some(value);
        self.implied[field] = None;
    }

    fn delete(&mut self, field: usize) {
        self.known[field] = None;
        self.implied[field] = None;
    }

    fn assign_date(&mut self, at: Local) {
        self.assign(DAY, at.day);
        self.assign(MONTH, at.month);
        self.assign(YEAR, at.year);
    }

    fn assign_time(&mut self, at: Local) {
        self.assign(HOUR, at.hour);
        self.assign(MINUTE, at.minute);
        self.assign(SECOND, at.second);
        self.assign(MILLI, at.milli);
        self.assign(MERIDIEM, i64::from(at.hour >= 12));
    }

    fn imply_date(&mut self, at: Local) {
        self.imply(DAY, at.day);
        self.imply(MONTH, at.month);
        self.imply(YEAR, at.year);
    }

    fn imply_time(&mut self, at: Local) {
        self.imply(HOUR, at.hour);
        self.imply(MINUTE, at.minute);
        self.imply(SECOND, at.second);
        self.imply(MILLI, at.milli);
        self.imply(MERIDIEM, i64::from(at.hour >= 12));
    }

    fn only_date(&self) -> bool {
        !self.certain(HOUR) && !self.certain(MINUTE) && !self.certain(SECOND)
    }

    fn only_time(&self) -> bool {
        [WEEKDAY, DAY, MONTH, YEAR]
            .iter()
            .all(|field| !self.certain(*field))
    }

    fn only_weekday(&self) -> bool {
        self.certain(WEEKDAY) && !self.certain(DAY) && !self.certain(MONTH)
    }

    fn unknown_year(&self) -> bool {
        self.certain(MONTH) && !self.certain(YEAR)
    }

    fn wall(&self) -> Option<i64> {
        utc(
            self.at(YEAR),
            self.at(MONTH),
            self.at(DAY),
            self.at(HOUR),
            self.at(MINUTE),
            self.at(SECOND),
            self.at(MILLI),
        )
    }

    fn date(&self, clock: &Clock) -> Option<i64> {
        match self.get(ZONE) {
            Some(zone) => self.wall()?.checked_sub(zone.checked_mul(60_000)?),
            None => clock.instant(self.wall()?),
        }
    }

    fn valid(&self) -> bool {
        (1..=12).contains(&self.at(MONTH))
            && (1..=super::js::days_in_month(self.at(YEAR), self.at(MONTH).clamp(1, 12)))
                .contains(&self.at(DAY))
            && (0..24).contains(&self.at(HOUR))
            && (0..60).contains(&self.at(MINUTE))
            && self.wall().is_some()
    }

    fn add_implied(&mut self, clock: &Clock, mut duration: Duration) {
        let current = self.wall().and_then(|wall| clock.instant(wall));
        let Some(date) = add(clock, current, &mut duration) else {
            // Past what a date can be, which chrono drops as invalid.
            self.implied[DAY] = Some(0);
            self.known[DAY] = None;
            return;
        };
        let at = clock.local(date);
        let has = |units: &[Unit]| units.iter().any(|unit| duration.contains_key(unit));
        if has(&[Unit::Day, Unit::Week, Unit::Month, Unit::Year]) {
            for field in [DAY, WEEKDAY, MONTH, YEAR] {
                self.delete(field);
            }
            self.imply(DAY, at.day);
            self.imply(WEEKDAY, at.weekday);
            self.imply(MONTH, at.month);
            self.imply(YEAR, at.year);
        }
        if has(&[Unit::Second, Unit::Minute, Unit::Hour]) {
            for field in [SECOND, MINUTE, HOUR] {
                self.delete(field);
            }
            self.imply(SECOND, at.second);
            self.imply(MINUTE, at.minute);
            self.imply(HOUR, at.hour);
        }
    }

    /// `createRelativeFromReference`: `from` plus a length of time.
    fn relative(said: &Said, from: i64, mut duration: Duration) -> Self {
        let date = add(said.clock, Some(from), &mut duration);
        let base = said.clock.local(from);
        let mut parts = Self::new(base);
        parts.relative = true;
        let Some(date) = date else {
            parts.assign(DAY, 0);
            return parts;
        };
        let at = said.clock.local(date);
        let has = |unit: Unit| duration.contains_key(&unit);
        if has(Unit::Hour) || has(Unit::Minute) || has(Unit::Second) || has(Unit::Milli) {
            parts.assign_time(at);
            parts.assign_date(at);
            parts.assign(ZONE, said.offset(from));
            return parts;
        }
        parts.imply_time(at);
        parts.imply(ZONE, said.offset(from));
        if has(Unit::Day) {
            parts.assign_date(at);
            parts.assign(WEEKDAY, at.weekday);
        } else if has(Unit::Week) {
            parts.assign_date(at);
            parts.imply(WEEKDAY, at.weekday);
        } else {
            parts.imply(DAY, at.day);
            if has(Unit::Month) {
                parts.assign(MONTH, at.month);
                parts.assign(YEAR, at.year);
            } else {
                parts.imply(MONTH, at.month);
                if has(Unit::Year) {
                    parts.assign(YEAR, at.year);
                } else {
                    parts.imply(YEAR, at.year);
                }
            }
        }
        parts
    }
}

/// One phrase chrono found: where it is, its words and what they mean. `index` counts bytes.
#[derive(Clone)]
struct Phrase {
    index: usize,
    text: String,
    start: Parts,
    end: Option<Parts>,
}

impl Phrase {
    fn new(index: usize, text: &str, start: Parts) -> Self {
        Self {
            index,
            text: text.into(),
            start,
            end: None,
        }
    }

    fn after(&self) -> usize {
        self.index + self.text.len()
    }
}

/// `findYearClosestToRef`.
fn closest_year(said: &Said, day: i64, month: i64) -> i64 {
    let clock = said.clock;
    let date = clock
        .set(said.now, |d| d.month = month)
        .and_then(|date| clock.set(date, |d| d.day = day));
    let next = date.and_then(|date| clock.set(date, |d| d.year += 1));
    let last = date.and_then(|date| clock.set(date, |d| d.year -= 1));
    let away = |other: Option<i64>| other.map_or(i64::MAX, |other| (other - said.now).abs());
    let best = if away(next) < away(date) {
        next
    } else if away(last) < away(date) {
        last
    } else {
        date
    };
    best.map_or_else(|| said.local().year, |best| clock.local(best).year)
}

pub(super) struct Found {
    /// The words to take out of the sentence.
    pub text: String,
    /// `None` is a date too far off to exist.
    pub date: Option<i64>,
    pub hour_certain: bool,
}

/// The first phrase that reads as a date or a time.
pub(super) fn find(text: &str, now: i64, clock: &Clock) -> Option<Found> {
    let said = Said { now, clock };
    let phrases = refiners::refine(&said, text, parsers::parse(&said, text));
    phrases
        .into_iter()
        .find(|phrase| {
            let start = &phrase.start;
            phrase.text.bytes().any(|b| b.is_ascii_lowercase())
                && (start.certain(DAY)
                    || start.certain(WEEKDAY)
                    || start.certain(HOUR)
                    || start.get(DAY).is_some_and(|day| day != 0)
                        && re!(r"\b(in|after|next|this|tonight|week|month)\b")
                            .is_match(&phrase.text))
        })
        .map(|phrase| Found {
            date: phrase.start.date(clock),
            hour_certain: phrase.start.certain(HOUR),
            text: phrase.text,
        })
}
