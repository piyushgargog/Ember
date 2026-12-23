//! chrono's refiners: they drop overlaps, join a date to its time and move dates forward, in chrono's order.
use super::parsers::{duration, year_of};
use super::zones::zone_offset;
use super::*;
use crate::parse::js::{self, trim};

/// `substring`: a place past the end, which a joined phrase can reach, gives nothing.
fn rest(text: &str, from: usize) -> &str {
    text.get(from..).unwrap_or("")
}

fn before(text: &str, to: usize) -> &str {
    text.get(..to).unwrap_or(text)
}

/// Where phrases run into each other the longer one stays.
fn without_overlaps(phrases: Vec<Phrase>) -> Vec<Phrase> {
    let mut out = Vec::new();
    let mut rest = phrases.into_iter();
    let Some(mut kept) = rest.next() else {
        return out;
    };
    for phrase in rest {
        if phrase.index >= kept.after() {
            out.push(std::mem::replace(&mut kept, phrase));
        } else if phrase.text.chars().count() > kept.text.chars().count() {
            kept = phrase;
        }
    }
    out.push(kept);
    out
}

/// `MergingRefiner`: joins a phrase to the next one when `join` says so.
fn merge(
    text: &str,
    phrases: Vec<Phrase>,
    join: impl Fn(&str, &Phrase, &Phrase) -> Option<Phrase>,
) -> Vec<Phrase> {
    let mut out = Vec::new();
    let mut rest = phrases.into_iter();
    let Some(mut current) = rest.next() else {
        return out;
    };
    for next in rest {
        // `substring` swaps its ends, which matters once a phrase has grown past the next one.
        let (a, b) = (current.after(), next.index);
        let between = text
            .get(a.min(b).min(text.len())..a.max(b).min(text.len()))
            .unwrap_or("");
        match join(between, &current, &next) {
            Some(joined) => current = joined,
            None => out.push(std::mem::replace(&mut current, next)),
        }
    }
    out.push(current);
    out
}

/// "end of next week", "last day of march"
fn end_of_period(said: &Said, text: &str, phrase: &mut Phrase) {
    let Some(prefix) =
        re!(r"\b(?:last\s+day|end)\s+of\s+(?:the\s+)?$").find(before(text, phrase.index))
    else {
        return;
    };
    let prefix = prefix.as_str();
    let offset = |modifier: &str| match modifier {
        "next" => 1,
        "last" | "past" => -1,
        _ => 0,
    };
    let here = said.local();
    if let Some(found) = re!(r"^(this|last|past|next)\s*(week|month|year)$").captures(&phrase.text)
    {
        let by = offset(&found[1]);
        let (year, month, day) = match &found[2] {
            "week" => (
                here.year,
                here.month,
                here.day + (6 - here.weekday) + by * 7,
            ),
            "month" => (here.year, here.month + by + 1, 0),
            _ => (here.year + by, 12, 31),
        };
        let Some(last) = said.clock.date(year, month, day, 12, 0) else {
            return;
        };
        let last = said.clock.local(last);
        phrase.start.assign_date(last);
        phrase.start.delete(WEEKDAY);
        phrase.start.imply(WEEKDAY, last.weekday);
    } else if phrase.start.certain(MONTH) && !phrase.start.certain(DAY) {
        let mut year = phrase.start.at(YEAR);
        let month = phrase.start.at(MONTH);
        if let Some(found) =
            re!(r"^\s+(this|last|past|next)\s+year(?:\W|$)").captures(rest(text, phrase.after()))
        {
            year = here.year + offset(&found[1]);
            phrase.start.assign(YEAR, year);
            let words = found[0].trim_end_matches(|c: char| !c.is_ascii_alphabetic());
            phrase.text.push_str(words);
        }
        if !phrase.start.certain(YEAR) {
            year = closest_year(said, js::days_in_month(year, month), month);
            phrase.start.imply(YEAR, year);
        }
        phrase.start.assign(DAY, js::days_in_month(year, month));
    } else {
        return;
    }
    phrase.start.imply(HOUR, 12);
    phrase.start.imply(MINUTE, 0);
    phrase.start.imply(SECOND, 0);
    phrase.start.imply(MILLI, 0);
    if !phrase.start.certain(ZONE) {
        phrase.start.delete(ZONE);
    }
    phrase.index -= prefix.len();
    phrase.text.insert_str(0, prefix);
}

/// "jan 5 +2 days" and "2 days after jan 5": a length of time counted from a date.
fn counted_from(said: &Said, base: &Parts, length: Duration) -> Option<Parts> {
    Some(Parts::relative(said, base.date(said.clock)?, length))
}

fn zone_after(text: &str, phrase: &mut Phrase) {
    if phrase.start.certain(ZONE) {
        return;
    }
    let Some(found) = re!(r"^\s*(?:\(?(?:gmt|utc)\s?)?([+-])(\d{1,2})(?::?(\d{2}))?\)?")
        .captures(rest(text, phrase.after()))
    else {
        return;
    };
    let number = |i: usize| found.get(i).and_then(|n| n.as_str().parse::<i64>().ok());
    let mut offset = number(2).unwrap_or(0) * 60 + number(3).unwrap_or(0);
    if offset > 14 * 60 {
        return;
    }
    if &found[1] == "-" {
        offset = -offset;
    }
    if let Some(end) = &mut phrase.end {
        end.assign(ZONE, offset);
    }
    phrase.start.assign(ZONE, offset);
    phrase.text.push_str(&found[0]);
}

/// "at noon ist". The sentence is in lower case, which chrono trusts only after a clock time.
fn zone_name_after(said: &Said, text: &str, phrase: &mut Phrase) {
    let suffix = rest(text, phrase.after());
    let Some(found) = re!(r"^(?P<m>\s*,?\s*\(?([a-z]{2,4})\)?)(?:\W|$)").captures(suffix) else {
        return;
    };
    let Some(offset) = zone_offset(&found[2], phrase.start.date(said.clock), said.clock) else {
        return;
    };
    if phrase.start.get(ZONE).is_some_and(|have| have != offset) || phrase.start.only_date() {
        return;
    }
    phrase.text.push_str(&found["m"]);
    if !phrase.start.certain(ZONE) {
        phrase.start.assign(ZONE, offset);
    }
    if let Some(end) = &mut phrase.end
        && !end.certain(ZONE)
    {
        end.assign(ZONE, offset);
    }
}

fn join_date_time(date: &Parts, time: &Parts) -> Parts {
    let mut out = date.clone();
    if time.certain(HOUR) {
        out.assign(HOUR, time.at(HOUR));
        out.assign(MINUTE, time.at(MINUTE));
        if time.certain(SECOND) {
            out.assign(SECOND, time.at(SECOND));
            if time.certain(MILLI) {
                out.assign(MILLI, time.at(MILLI));
            } else {
                out.imply(MILLI, time.at(MILLI));
            }
        } else {
            out.imply(SECOND, time.at(SECOND));
            out.imply(MILLI, time.at(MILLI));
        }
    } else {
        for field in [HOUR, MINUTE, SECOND, MILLI] {
            out.imply(field, time.at(field));
        }
    }
    if time.certain(ZONE) {
        out.assign(ZONE, time.at(ZONE));
    }
    let weighty = date.get(MERIDIEM).is_some() && (date.certain(MERIDIEM) || date.casual);
    if time.certain(MERIDIEM) {
        out.assign(MERIDIEM, time.at(MERIDIEM));
    } else if let Some(meridiem) = time.get(MERIDIEM)
        && !weighty
    {
        out.imply(MERIDIEM, meridiem);
    }
    if out.get(MERIDIEM) == Some(PM) && out.at(HOUR) < 12 {
        if time.certain(HOUR) {
            out.assign(HOUR, out.at(HOUR) + 12);
        } else {
            out.imply(HOUR, out.at(HOUR) + 12);
        }
    }
    out.relative |= time.relative;
    out.casual |= time.casual;
    out
}

/// "noon on 5 march", "jan 31 at 5"
fn date_and_time(said: &Said, between: &str, current: &Phrase, next: &Phrase) -> Option<Phrase> {
    let date_first = current.start.only_date() && next.start.only_time();
    let time_first = current.start.only_time() && next.start.only_date();
    if time_first && trim(between) == ":" {
        return None;
    }
    if !(date_first || time_first)
        || !re!(r"^\s*(at|after|before|on|of|,|-|\.|∙|:)?\s*$").is_match(between)
    {
        return None;
    }
    let (date, time) = if current.start.only_date() {
        (current, next)
    } else {
        (next, current)
    };
    let mut joined = date.clone();
    joined.start = join_date_time(&date.start, &time.start);
    if date.end.is_some() || time.end.is_some() {
        let mut end = join_date_time(
            date.end.as_ref().unwrap_or(&date.start),
            time.end.as_ref().unwrap_or(&time.start),
        );
        let (to, from) = (end.date(said.clock), joined.start.date(said.clock));
        if date.end.is_none()
            && let (Some(to), Some(from)) = (to, from)
            && to < from
            && let Some(later) = said.clock.set(to, |d| d.day += 1)
        {
            let later = said.clock.local(later);
            if end.certain(DAY) {
                end.assign_date(later);
            } else {
                end.imply_date(later);
            }
        }
        joined.end = Some(end);
    }
    joined.index = current.index;
    joined.text = format!("{}{between}{}", current.text, next.text);
    Some(joined)
}

/// Assumes what the other end of a range says and this one does not.
fn take_known(parts: &mut Parts, other: &Parts) {
    for (field, value) in other.known.iter().enumerate() {
        if let Some(value) = value {
            parts.imply(field, *value);
        }
    }
}

/// "jan 5 to jan 10"
fn date_range(said: &Said, between: &str, from: &Phrase, to: &Phrase) -> Option<Phrase> {
    if from.end.is_some()
        || to.end.is_some()
        || !re!(r"^\s*(to|-|–|until|through|till)\s*$").is_match(between)
    {
        return None;
    }
    let (mut from, mut to) = (from.clone(), to.clone());
    if !from.start.only_weekday() && !to.start.only_weekday() {
        take_known(&mut from.start, &to.start);
        take_known(&mut to.start, &from.start);
    }
    let clock = said.clock;
    if let (Some(first), Some(last)) = (from.start.date(clock), to.start.date(clock))
        && first > last
    {
        let days = |ms: i64, n: i64| clock.set(ms, |d| d.day += n);
        let years = |ms: i64, n: i64| clock.set(ms, |d| d.year += n);
        let week_on = days(last, 7).filter(|later| *later > first);
        let week_back = days(first, -7).filter(|earlier| *earlier < last);
        let year_on = years(last, 1).filter(|later| *later > first);
        let year_back = years(first, -1).filter(|earlier| *earlier < last);
        if to.start.only_weekday()
            && let Some(later) = week_on
        {
            to.start.imply_date(clock.local(later));
        } else if from.start.only_weekday()
            && let Some(earlier) = week_back
        {
            from.start.imply_date(clock.local(earlier));
        } else if to.start.unknown_year()
            && let Some(later) = year_on
        {
            to.start.imply(YEAR, clock.local(later).year);
        } else if from.start.unknown_year()
            && let Some(earlier) = year_back
        {
            from.start.imply(YEAR, clock.local(earlier).year);
        } else {
            std::mem::swap(&mut from, &mut to);
        }
    }
    let text = if from.index < to.index {
        format!("{}{between}{}", from.text, to.text)
    } else {
        format!("{}{between}{}", to.text, from.text)
    };
    Some(Phrase {
        index: from.index.min(to.index),
        text,
        start: from.start,
        end: Some(to.start),
    })
}

fn forward(said: &Said, phrase: &mut Phrase) {
    let clock = said.clock;
    let now = said.now;
    let later = |parts: &Parts| parts.date(clock).is_some_and(|date| now > date);
    if phrase.start.only_time()
        && later(&phrase.start)
        && let Some(mut day) = clock.set(now, |d| d.day += 1)
    {
        phrase.start.imply_date(clock.local(day));
        if let Some(end) = &mut phrase.end
            && end.only_time()
        {
            end.imply_date(clock.local(day));
            if phrase.start.date(clock) > end.date(clock) {
                day = clock.set(day, |d| d.day += 1).unwrap_or(day);
                end.imply_date(clock.local(day));
            }
        }
    }
    if phrase.start.only_weekday() && later(&phrase.start) {
        let ahead = |start: &Parts| {
            let ahead = (start.at(WEEKDAY) - said.local().weekday).rem_euclid(7);
            clock.set(now, |d| d.day += if ahead == 0 { 7 } else { ahead })
        };
        if let Some(day) = ahead(&phrase.start) {
            phrase.start.imply_date(clock.local(day));
            if let Some(end) = &mut phrase.end
                && phrase.start.date(clock) > end.date(clock)
                && let Some(day) = ahead(&phrase.start)
            {
                end.imply_date(clock.local(day));
            }
        }
    }
    if phrase.start.unknown_year() && later(&phrase.start) {
        for _ in 0..3 {
            if !later(&phrase.start) {
                break;
            }
            phrase.start.imply(YEAR, phrase.start.at(YEAR) + 1);
            if let Some(end) = &mut phrase.end
                && !end.certain(YEAR)
            {
                end.imply(YEAR, end.at(YEAR) + 1);
            }
        }
    }
}

fn likely(text: &str, phrase: &Phrase) -> bool {
    let once = phrase.text.replacen(' ', "", 1);
    !re!(r"^\d*(\.\d*)?$").is_match(&once)
        && phrase.start.valid()
        && phrase.end.as_ref().is_none_or(Parts::valid)
        && !text.is_empty()
}

fn year_after(text: &str, phrase: &mut Phrase) {
    if !phrase.start.unknown_year() {
        return;
    }
    let Some(found) =
        re!(r"^\s*([1-9][0-9]{0,3}\s{0,2}(?:be|ad|bc|bce|ce)|[1-9][0-9]{3}|[0-9]{2})")
            .captures(rest(text, phrase.after()))
    else {
        return;
    };
    if trim(&found[0]).len() <= 3 {
        return;
    }
    let year = year_of(&found[1]);
    if let Some(end) = &mut phrase.end {
        end.assign(YEAR, year);
    }
    phrase.start.assign(YEAR, year);
    phrase.text.push_str(&found[0]);
}

fn plausible(text: &str, phrase: &Phrase) -> bool {
    let words = trim(&phrase.text);
    if words == trim(text) {
        return true;
    }
    if words == "may" && !re!(r"\bin$").is_match(trim(before(text, phrase.index))) {
        return false;
    }
    !words.ends_with("the second")
}

pub(super) fn refine(said: &Said, text: &str, mut phrases: Vec<Phrase>) -> Vec<Phrase> {
    for phrase in &mut phrases {
        end_of_period(said, text, phrase);
    }
    let phrases = without_overlaps(phrases);
    // "jan 5 +2 days"
    let phrases = merge(text, phrases, |between, current, next| {
        if !trim(between).is_empty() || !next.text.starts_with(['+', '-']) {
            return None;
        }
        let mut length = duration(&next.text).unwrap_or_default();
        if next.text.starts_with('-') {
            length = reversed(length);
        }
        let parts = counted_from(said, &current.start, length)?;
        let text = format!("{}{between}{}", current.text, next.text);
        Some(Phrase::new(current.index, &text, parts))
    });
    // "2 days after jan 5"
    let phrases = merge(text, phrases, |between, current, next| {
        let back = re!(r"\s+(before|from)$").is_match(&current.text);
        let on = re!(r"\s+(after|since)$").is_match(&current.text);
        if !trim(between).is_empty() || !(back || on) {
            return None;
        }
        let mut length = duration(&current.text).unwrap_or_default();
        if back {
            length = reversed(length);
        }
        let parts = counted_from(said, &next.start, length)?;
        let text = format!("{}{between}{}", current.text, next.text);
        Some(Phrase::new(current.index, &text, parts))
    });
    let mut phrases = without_overlaps(phrases);
    for phrase in &mut phrases {
        zone_after(text, phrase);
    }
    let phrases = merge(text, phrases, |between, current, next| {
        let fits = current.start.only_weekday()
            && !current.start.certain(HOUR)
            && next.start.certain(DAY)
            && !next.start.relative
            && re!(r"^,?\s*$").is_match(between);
        fits.then(|| {
            let mut joined = next.clone();
            joined.index = current.index;
            joined.text = format!("{}{between}{}", current.text, next.text);
            let weekday = current.start.at(WEEKDAY);
            joined.start.assign(WEEKDAY, weekday);
            if let Some(end) = &mut joined.end {
                end.assign(WEEKDAY, weekday);
            }
            joined
        })
    });
    let mut phrases = merge(text, phrases, |between, current, next| {
        date_and_time(said, between, current, next)
    });
    for phrase in &mut phrases {
        zone_name_after(said, text, phrase);
    }
    let mut phrases = without_overlaps(phrases);
    for phrase in &mut phrases {
        forward(said, phrase);
    }
    phrases.retain(|phrase| likely(text, phrase));
    let mut phrases = merge(text, phrases, |between, current, next| {
        date_and_time(said, between, current, next)
    });
    for phrase in &mut phrases {
        year_after(text, phrase);
    }
    let mut phrases = merge(text, phrases, |between, from, to| {
        date_range(said, between, from, to)
    });
    phrases.retain(|phrase| plausible(text, phrase));
    phrases
}
