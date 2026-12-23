//! chrono's casual English parsers, in the order it runs them.
use std::sync::LazyLock;

use regex::{Captures, Regex};

use super::*;
use crate::parse::js::{self, trim};

/// A phrase, or the place where the search goes on from when a match turns out not to be one.
type Read = Result<Phrase, usize>;

/// Runs one parser over the sentence, as `Chrono.executeParser` does. `read` gets the offset of the text the
/// captures index into.
fn run(
    text: &str,
    pattern: &Regex,
    out: &mut Vec<Phrase>,
    mut read: impl FnMut(&Captures, usize) -> Read,
) {
    let mut from = 0;
    while let Some(captures) = text.get(from..).and_then(|rest| pattern.captures(rest)) {
        match read(&captures, from) {
            Ok(phrase) if phrase.after() > from => {
                from = phrase.after();
                out.push(phrase);
            }
            Ok(phrase) => from = next(text, phrase.index),
            Err(at) => from = next(text, at.max(from)),
        }
    }
}

fn next(text: &str, at: usize) -> usize {
    at + text
        .get(at..)
        .and_then(|rest| rest.chars().next())
        .map_or(1, char::len_utf8)
}

/// Where the part called `m` starts and what it says.
fn whole<'t>(captures: &Captures<'t>, from: usize) -> (usize, &'t str) {
    let m = captures.name("m").expect("every pattern names its match");
    (from + m.start(), m.as_str())
}

/// chrono's left boundary: any non-word character, or the start of what is left.
fn bounded(inner: &str, end: &str) -> Regex {
    js::regex(&format!(r"(?:\W|^)(?P<m>{inner}){end}"))
}

/// `(?=\W|$)`
const END: &str = r"(?:\W|$)";

fn any(words: &[(&str, i64)]) -> String {
    let mut words: Vec<&str> = words.iter().map(|(word, _)| *word).collect();
    words.sort_by_key(|word| std::cmp::Reverse(word.len()));
    format!("(?:{})", words.join("|").replace('.', r"\."))
}

fn value(words: &[(&str, i64)], word: &str) -> Option<i64> {
    words
        .iter()
        .find(|(known, _)| *known == word)
        .map(|(_, value)| *value)
}

const WEEKDAYS: &[(&str, i64)] = &[
    ("sunday", 0),
    ("sun", 0),
    ("sun.", 0),
    ("monday", 1),
    ("mon", 1),
    ("mon.", 1),
    ("tuesday", 2),
    ("tue", 2),
    ("tue.", 2),
    ("wednesday", 3),
    ("wed", 3),
    ("wed.", 3),
    ("thursday", 4),
    ("thurs", 4),
    ("thurs.", 4),
    ("thur", 4),
    ("thur.", 4),
    ("thu", 4),
    ("thu.", 4),
    ("friday", 5),
    ("fri", 5),
    ("fri.", 5),
    ("saturday", 6),
    ("sat", 6),
    ("sat.", 6),
];

const MONTHS: &[(&str, i64)] = &[
    ("january", 1),
    ("february", 2),
    ("march", 3),
    ("april", 4),
    ("may", 5),
    ("june", 6),
    ("july", 7),
    ("august", 8),
    ("september", 9),
    ("october", 10),
    ("november", 11),
    ("december", 12),
    ("jan", 1),
    ("jan.", 1),
    ("feb", 2),
    ("feb.", 2),
    ("mar", 3),
    ("mar.", 3),
    ("apr", 4),
    ("apr.", 4),
    ("jun", 6),
    ("jun.", 6),
    ("jul", 7),
    ("jul.", 7),
    ("aug", 8),
    ("aug.", 8),
    ("sep", 9),
    ("sep.", 9),
    ("sept", 9),
    ("sept.", 9),
    ("oct", 10),
    ("oct.", 10),
    ("nov", 11),
    ("nov.", 11),
    ("dec", 12),
    ("dec.", 12),
];

const NUMBER_WORDS: &[(&str, i64)] = &[
    ("one", 1),
    ("two", 2),
    ("three", 3),
    ("four", 4),
    ("five", 5),
    ("six", 6),
    ("seven", 7),
    ("eight", 8),
    ("nine", 9),
    ("ten", 10),
    ("eleven", 11),
    ("twelve", 12),
];

const ORDINALS: &[(&str, i64)] = &[
    ("first", 1),
    ("second", 2),
    ("third", 3),
    ("fourth", 4),
    ("fifth", 5),
    ("sixth", 6),
    ("seventh", 7),
    ("eighth", 8),
    ("ninth", 9),
    ("tenth", 10),
    ("eleventh", 11),
    ("twelfth", 12),
    ("thirteenth", 13),
    ("fourteenth", 14),
    ("fifteenth", 15),
    ("sixteenth", 16),
    ("seventeenth", 17),
    ("eighteenth", 18),
    ("nineteenth", 19),
    ("twentieth", 20),
    ("twenty first", 21),
    ("twenty-first", 21),
    ("twenty second", 22),
    ("twenty-second", 22),
    ("twenty third", 23),
    ("twenty-third", 23),
    ("twenty fourth", 24),
    ("twenty-fourth", 24),
    ("twenty fifth", 25),
    ("twenty-fifth", 25),
    ("twenty sixth", 26),
    ("twenty-sixth", 26),
    ("twenty seventh", 27),
    ("twenty-seventh", 27),
    ("twenty eighth", 28),
    ("twenty-eighth", 28),
    ("twenty ninth", 29),
    ("twenty-ninth", 29),
    ("thirtieth", 30),
    ("thirty first", 31),
    ("thirty-first", 31),
];

const UNIT_WORDS: &str = "quarters|seconds|minutes|quarter|second|minute|months|hours|weeks|month|years|hour|week|year|days|mins|sec|min|hrs|day|mos|qtr|mon|hr|yr|mo|s|m|h|d|w|y";

fn unit(word: &str) -> Option<Unit> {
    Some(match word {
        "s" | "sec" | "second" | "seconds" => Unit::Second,
        "m" | "min" | "mins" | "minute" | "minutes" => Unit::Minute,
        "h" | "hr" | "hrs" | "hour" | "hours" => Unit::Hour,
        "d" | "day" | "days" => Unit::Day,
        "w" | "week" | "weeks" => Unit::Week,
        "mo" | "mon" | "mos" | "month" | "months" => Unit::Month,
        "qtr" | "quarter" | "quarters" => Unit::Quarter,
        "y" | "yr" | "year" | "years" => Unit::Year,
        _ => return None,
    })
}

fn number_pattern() -> String {
    format!(
        r"(?:{}|[0-9]+|[0-9]+\.[0-9]+|half(?: {{0,2}}an?)?|an?\b(?: {{0,2}}few)?|few|several|the|a? {{0,2}}couple {{0,2}}(?:of)?)",
        any(NUMBER_WORDS)
    )
}

/// "2 weeks", "an hour and 30 minutes".
fn units_pattern() -> String {
    let single = format!(r"(?:{}) {{0,3}}(?:{UNIT_WORDS})", number_pattern());
    format!(
        r"(?:(?:about|around) {{0,3}})?{single}(?: {{0,5}},?(?: *and)? {{0,5}}{single}){{0,10}}"
    )
}

fn number_of(word: &str) -> f64 {
    if let Some(n) = value(NUMBER_WORDS, word) {
        n as f64
    } else if matches!(word, "a" | "an" | "the") {
        1.0
    } else if word.contains("few") {
        3.0
    } else if word.contains("half") {
        0.5
    } else if word.contains("couple") {
        2.0
    } else if word.contains("several") {
        7.0
    } else {
        // `parseFloat` reads the digits it starts with.
        let digits = word.find(|c: char| !c.is_ascii_digit() && c != '.');
        word[..digits.unwrap_or(word.len())]
            .parse()
            .unwrap_or(f64::NAN)
    }
}

/// `parseDuration`.
pub(super) fn duration(text: &str) -> Option<Duration> {
    static SINGLE: LazyLock<Regex> =
        LazyLock::new(|| js::regex(&format!(r"({}) {{0,3}}({UNIT_WORDS})", number_pattern())));
    let mut found = Duration::new();
    let mut rest = text;
    while let Some(captures) = SINGLE.captures(rest) {
        let all = &captures[0];
        // chrono drops the matched length from the front, wherever the match was.
        rest = trim(rest.get(all.len()..).unwrap_or(""));
        if all.bytes().all(|b| b.is_ascii_alphabetic()) {
            continue;
        }
        if let Some(unit) = unit(&captures[2]) {
            found.insert(unit, number_of(&captures[1]));
        }
    }
    (!found.is_empty()).then_some(found)
}

const YEAR_LONG: &str = r"[1-9][0-9]{0,3} {0,2}(?:be|ad|bc|bce|ce)|[1-9][0-9]{3}";

fn year_pattern() -> String {
    format!("(?P<year>{YEAR_LONG}|[0-9]{{2}})")
}

/// `parseYear`.
pub(super) fn year_of(text: &str) -> i64 {
    let number = |text: &str| {
        let text = trim(text);
        let end = text.find(|c: char| !c.is_ascii_digit());
        text[..end.unwrap_or(text.len())]
            .parse::<i64>()
            .unwrap_or(0)
    };
    let without = |era: &str| number(&text.replacen(era, "", 1));
    if text.contains("be") {
        without("be") - 543
    } else if text.contains("bc") {
        let era = if text.contains("bce") { "bce" } else { "bc" };
        -without(era)
    } else if text.contains("ad") || text.contains("ce") {
        without(if text.contains("ad") { "ad" } else { "ce" })
    } else {
        match number(text) {
            year @ 0..=50 => year + 2000,
            year @ 51..=99 => year + 1900,
            year => year,
        }
    }
}

/// Whether a two-digit year is really the start of something else (`[0-9]{2}(?!\w|:\d|...)`).
fn not_a_year(captures: &Captures, rest: &str) -> bool {
    captures.name("year").is_some_and(|year| {
        year.len() == 2
            && re!(r"^(?:\w|:\d|\s+(?:am|pm|o\s*clock|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))")
                .is_match(&rest[year.end()..])
    })
}

/// A pattern with an optional year, and the same without it for when the year turns out to be something else.
struct WithYear {
    full: Regex,
    short: Regex,
}

impl WithYear {
    fn new(build: impl Fn(&str) -> Regex) -> Self {
        Self {
            full: build(&year_pattern()),
            // A group that cannot match.
            short: build(r"(?P<year>[^\s\S])"),
        }
    }

    fn run(
        &self,
        text: &str,
        out: &mut Vec<Phrase>,
        mut read: impl FnMut(&Captures, usize) -> Read,
    ) {
        run(text, &self.full, out, |captures, from| {
            let rest = &text[from..];
            if not_a_year(captures, rest) {
                let (at, _) = whole(captures, from);
                let start = captures.get(0).map_or(0, |all| all.start());
                return match self.short.captures(&rest[start..]) {
                    Some(short) if whole(&short, from + start).0 == at => {
                        read(&short, from + start)
                    }
                    _ => Err(at),
                };
            }
            read(captures, from)
        });
    }
}

fn numbers<const N: usize>(captures: &Captures) -> [Option<i64>; N] {
    std::array::from_fn(|i| {
        captures
            .get(i + 1)
            .and_then(|group| group.as_str().parse().ok())
    })
}

fn components(said: &Said, known: &[(usize, i64)]) -> Parts {
    let mut parts = Parts::new(said.local());
    for (field, value) in known {
        parts.assign(*field, *value);
    }
    parts
}

/// "2027-03-05"
fn year_month_day(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"([0-9]{{4}})[-./ ](?:({})|([0-9]{{1,2}}))[-./ ]([0-9]{{1,2}})",
                any(MONTHS)
            ),
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let number = |i: usize| captures.get(i).and_then(|n| n.as_str().parse::<i64>().ok());
        let year = number(2).unwrap_or(0);
        let mut day = number(5).unwrap_or(0);
        let mut month = number(4)
            .or_else(|| value(MONTHS, captures.get(3).map_or("", |m| m.as_str())))
            .unwrap_or(0);
        if !(1..=12).contains(&month) && (1..=12).contains(&day) {
            (month, day) = (day, month);
        }
        if !(1..=31).contains(&day) {
            return Err(at);
        }
        let parts = components(said, &[(DAY, day), (MONTH, month), (YEAR, year)]);
        Ok(Phrase::new(at, all, parts))
    });
}

/// "2027-03-05t10:00z"
fn iso(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            r"([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:t([0-9]{1,2}):([0-9]{1,2})(?::([0-9]{1,2})(?:\.([0-9]{1,4}))?)?(z|([+-][0-9]{2}):?([0-9]{2})?)?)?",
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        // Group 1 is the whole match.
        let number = |i: usize| {
            captures
                .get(i + 1)
                .and_then(|n| n.as_str().parse::<i64>().ok())
        };
        let mut parts = components(
            said,
            &[
                (YEAR, number(1).unwrap_or(0)),
                (MONTH, number(2).unwrap_or(0)),
                (DAY, number(3).unwrap_or(0)),
            ],
        );
        if let Some(hour) = number(4) {
            parts.assign(HOUR, hour);
            parts.assign(MINUTE, number(5).unwrap_or(0));
            if let Some(second) = number(6) {
                parts.assign(SECOND, second);
            }
            if let Some(milli) = number(7) {
                parts.assign(MILLI, milli);
            }
            if captures.get(9).is_some() {
                let offset = number(9).map_or(0, |hours| {
                    let minutes = number(10).unwrap_or(0);
                    let offset = hours * 60;
                    if offset < 0 {
                        offset - minutes
                    } else {
                        offset + minutes
                    }
                });
                parts.assign(ZONE, offset);
            }
        }
        Ok(Phrase::new(at, all, parts))
    });
}

/// "15.3.2027", "3/4"
fn slash_date(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    let pattern = re!(
        r"([^\d]|^)([0-3]{0,1}[0-9]{1})[\/\.\-]([0-3]{0,1}[0-9]{1})(?:[\/\.\-]([0-9]{4}|[0-9]{2}))?(\W|$)"
    );
    run(text, pattern, out, |captures, from| {
        let all = captures.get(0).expect("the match");
        let (opening, closing) = (&captures[1], &captures[5]);
        let index = from + all.start() + opening.len();
        let end = from + all.end() - closing.len();
        let no = Err(from + all.start());
        if index > 0 && re!(r"\d\/?$").is_match(&text[..index]) {
            return no;
        }
        if end < text.len() && re!(r"^\/?\d").is_match(&text[end..]) {
            return no;
        }
        let words = &text[index..end];
        if re!(r"^\d\.\d$").is_match(words) || re!(r"^\d\.\d{1,2}\.\d{1,2}\s*$").is_match(words) {
            return no;
        }
        let year = captures
            .get(4)
            .map(|year| year.as_str().parse().unwrap_or(0));
        if year.is_none() && !words.contains('/') {
            return no;
        }
        let number = |i: usize| captures[i].parse::<i64>().unwrap_or(0);
        let (mut month, mut day) = (number(2), number(3));
        if month > 12 {
            if !((1..=12).contains(&day) && month <= 31) {
                return no;
            }
            (day, month) = (month, day);
        }
        if !(1..=31).contains(&day) {
            return no;
        }
        let mut parts = components(said, &[(DAY, day), (MONTH, month)]);
        match year {
            Some(year @ 0..=50) => parts.assign(YEAR, year + 2000),
            Some(year @ 51..=99) => parts.assign(YEAR, year + 1900),
            Some(year) => parts.assign(YEAR, year),
            None => parts.imply(YEAR, closest_year(said, day, month)),
        }
        Ok(Phrase::new(index, words, parts))
    });
}

/// "in 2 weeks", and with `forwardDate` also a bare "2 weeks".
fn within(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?:(?:within|in|for) *)?(?:(?:about|around|roughly|approximately|just) *(?:~ *)?)?(?P<units>{})",
                units_pattern()
            ),
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        if re!(r"^for\s*the\s*\w+").is_match(all) {
            return Err(at);
        }
        let Some(length) = duration(&captures["units"]) else {
            return Err(at);
        };
        Ok(Phrase::new(
            at,
            all,
            Parts::relative(said, said.now, length),
        ))
    });
}

/// "25-dec", "first of march", "3 to 5 june 2027"
fn day_month(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<WithYear> = LazyLock::new(|| {
        WithYear::new(|year| {
            let day = format!(r"(?:{}|[0-9]{{1,2}}(?:st|nd|rd|th)?)", any(ORDINALS));
            bounded(
                &format!(
                    r"(?:on {{0,3}})?(?P<day>{day})(?: {{0,3}}(?:to|\-|–|until|through|till) {{0,3}}(?P<to>{day}))?(?:-|/| {{0,3}}(?:of)? {{0,3}})(?P<month>{})(?:(?:-|/|,? {{0,3}}){year})?",
                    any(MONTHS)
                ),
                END,
            )
        })
    });
    RE.run(text, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let month = value(MONTHS, &captures["month"]).unwrap_or(0);
        let day = ordinal(&captures["day"]);
        if day > 31 {
            return Err(at + captures["day"].len());
        }
        let mut parts = components(said, &[(MONTH, month), (DAY, day)]);
        match captures.name("year") {
            Some(year) => parts.assign(YEAR, year_of(year.as_str())),
            None => parts.imply(YEAR, closest_year(said, day, month)),
        }
        let mut phrase = Phrase::new(at, all, parts);
        if let Some(to) = captures.name("to") {
            let mut end = phrase.start.clone();
            end.assign(DAY, ordinal(to.as_str()));
            phrase.end = Some(end);
        }
        Ok(phrase)
    });
}

fn ordinal(word: &str) -> i64 {
    value(ORDINALS, word).unwrap_or_else(|| {
        word.trim_end_matches(|c: char| c.is_ascii_alphabetic())
            .parse()
            .unwrap_or(0)
    })
}

/// "jan 31", "march 5 to 8, 2027"
fn month_day(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<WithYear> = LazyLock::new(|| {
        WithYear::new(|year| {
            let day = format!(r"(?:{}|[0-9]{{1,2}}(?:st|nd|rd|th)?)", any(ORDINALS));
            bounded(
                &format!(
                    r"(?P<month>{})(?:-|/| *,? *)(?P<day>{day}) *(?:(?:to|\-) *(?P<to>{day}) *)?(?:(?:-|/| *, *| +){year})?",
                    any(MONTHS)
                ),
                r"(?:$|[^A-Za-z0-9_:]|:(?:$|[^0-9]))",
            )
        })
    });
    RE.run(text, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let day_end = captures.name("day").map_or(0, |day| from + day.end());
        if re!(r"^\s*(?:am|pm)").is_match(&text[day_end..]) {
            return Err(at);
        }
        let month = value(MONTHS, &captures["month"]).unwrap_or(0);
        let day = ordinal(&captures["day"]);
        if day > 31 {
            return Err(at);
        }
        let mut parts = components(said, &[]);
        parts.assign(DAY, day);
        parts.assign(MONTH, month);
        match captures.name("year") {
            Some(year) => parts.assign(YEAR, year_of(year.as_str())),
            None => parts.imply(YEAR, closest_year(said, day, month)),
        }
        let mut phrase = Phrase::new(at, all, parts);
        if let Some(to) = captures.name("to") {
            let mut end = phrase.start.clone();
            end.assign(DAY, ordinal(to.as_str()));
            phrase.end = Some(end);
        }
        Ok(phrase)
    });
}

/// "thurs", "next weekend", "friday last week"
fn weekday(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?:(?:,|\(|（) *)?(?:on *?)?(?:(?P<before>this|last|past|next) *)?(?P<day>{}|weekend|weekday)(?: *(?:,|\)|）))?(?: *(?:of *)?(?P<after>this|last|past|next) *week)?",
                any(WEEKDAYS)
            ),
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let modifier = captures
            .name("before")
            .or_else(|| captures.name("after"))
            .map_or("", |word| word.as_str());
        let back = matches!(modifier, "last" | "past");
        let today = said.local().weekday;
        let day = match &captures["day"] {
            "weekend" => {
                if back {
                    0
                } else {
                    6
                }
            }
            "weekday" => match today {
                0 | 6 => {
                    if back {
                        5
                    } else {
                        1
                    }
                }
                _ => (today - 1 + if back { -1 } else { 1 }) % 5 + 1,
            },
            word => value(WEEKDAYS, word).ok_or(at)?,
        };
        let forward = (day - today).rem_euclid(7);
        let backward = forward - 7;
        let ahead = match modifier {
            "this" => forward,
            "last" | "past" => backward,
            "next" => match today {
                0 => {
                    if day == 0 {
                        7
                    } else {
                        day
                    }
                }
                6 => match day {
                    6 => 7,
                    0 => 8,
                    _ => 1 + day,
                },
                _ if day < today && day != 0 => forward,
                _ => forward + 7,
            },
            _ if forward < -backward => forward,
            _ => backward,
        };
        let mut parts = Parts::new(said.local());
        parts.add_implied(said.clock, one(Unit::Day, ahead as f64));
        parts.assign(WEEKDAY, day);
        Ok(Phrase::new(at, all, parts))
    });
}

/// "12/2027"
fn month_year(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    let pattern = re!(r"(?:\W|^)(?P<m>([0-9]|0[1-9]|1[012])/([0-9]{4}))");
    run(text, pattern, out, |captures, from| {
        let (at, all) = whole(captures, from);
        if re!(r"\d\/?$").is_match(&text[..at]) {
            return Err(at);
        }
        let [_, month, year] = numbers(captures);
        let mut parts = components(said, &[]);
        parts.imply(DAY, 1);
        parts.assign(MONTH, month.unwrap_or(0));
        parts.assign(YEAR, year.unwrap_or(0));
        Ok(Phrase::new(at, all, parts))
    });
}

/// "at 5", "from 930", "5 to 6pm"
fn times(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    const AMPM: &str = r"(?:\s*(a\.m\.|p\.m\.|am?|pm?))?";
    static PRIMARY: LazyLock<Regex> = LazyLock::new(|| {
        js::regex(&format!(
            r"(?P<m>(?P<left>^|\s|t|\b)(?:(?:at|from)\s*)??(\d{{1,4}})(?:(?:\.|:|：)(\d{{1,2}})(?:(?::|：)(\d{{2}})(?:\.(\d{{1,6}}))?)?)?{AMPM}(?:\s*(?:o\W*clock|at\s*night|in\s*the\s*(?:morning|afternoon)))?)(?:[^A-Za-z0-9_/]|$)"
        ))
    });
    static FOLLOWING: LazyLock<Regex> = LazyLock::new(|| {
        js::regex(&format!(
            r"^(?P<m>(\s*(?:\-|–|~|〜|to|until|through|till|\?)\s*)(\d{{1,4}})(?:(?:\.|:|：)(\d{{1,2}})(?:(?:\.|:|：)(\d{{1,2}})(?:\.(\d{{1,6}}))?)?)?{AMPM})(?:[^A-Za-z0-9_/]|$)"
        ))
    });
    run(text, &PRIMARY, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let group = |i: usize| captures.get(i).map(|group| group.as_str());
        let past = at + all.len();
        // Groups: 1 the match, 2 the left edge, 3 hour, 4 minute, 5 second, 6 millisecond, 7 am or pm.
        let Some(mut parts) = primary_time(said, [3, 4, 5, 6, 7].map(group)) else {
            let digits = all.len() >= 4 && all.bytes().take(4).all(|b| b.is_ascii_digit());
            return Err(if digits { at + 4 } else { past });
        };
        if all.ends_with("night") {
            let hour = parts.at(HOUR);
            if (6..12).contains(&hour) {
                parts.assign(HOUR, hour + 12);
                parts.assign(MERIDIEM, PM);
            } else if hour < 6 {
                parts.assign(MERIDIEM, AM);
            }
        }
        if all.ends_with("afternoon") {
            parts.assign(MERIDIEM, PM);
            let hour = parts.at(HOUR);
            if (0..=6).contains(&hour) {
                parts.assign(HOUR, hour + 12);
            }
        }
        if all.ends_with("morning") {
            parts.assign(MERIDIEM, AM);
        }
        let left = captures.name("left").map_or(0, |left| left.len());
        let mut phrase = Phrase::new(at + left, &all[left..], parts);
        let following = FOLLOWING.captures(&text[past..]);
        if let Some(next) = &following
            && re!(r"^\d{3,4}").is_match(&phrase.text)
            && (re!(r"^\s*([+-])\s*\d{2,4}$").is_match(&next["m"])
                || re!(r"^\s*([+-])\s*\d{2}\W\d{2}").is_match(&next["m"]))
        {
            return Err(past);
        }
        let following =
            following.filter(|next| !re!(r"^\s*([+-])\s*\d{3,4}$").is_match(&next["m"]));
        let kept = match following {
            None => alone(&phrase.text),
            Some(next) => {
                let group = |i: usize| next.get(i).map(|group| group.as_str());
                phrase.end = following_time(said, &mut phrase.start, [3, 4, 5, 6, 7].map(group));
                if phrase.end.is_some() {
                    phrase.text.push_str(&next["m"]);
                }
                ranged(&phrase.text)
            }
        };
        if kept { Ok(phrase) } else { Err(past) }
    });
}

type TimeGroups<'a> = [Option<&'a str>; 5];

fn primary_time(said: &Said, [hours, minutes, seconds, millis, ampm]: TimeGroups) -> Option<Parts> {
    let mut parts = Parts::new(said.local());
    let mut minute = 0;
    let mut meridiem = None;
    let mut hour: i64 = hours?.parse().ok()?;
    if hour > 100 {
        if hours?.len() == 4 && minutes.is_none() && ampm.is_none() {
            return None;
        }
        if minutes.is_some() {
            return None;
        }
        minute = hour % 100;
        hour /= 100;
    }
    if hour > 24 {
        return None;
    }
    if let Some(minutes) = minutes {
        if minutes.len() == 1 && ampm.is_none() {
            return None;
        }
        minute = minutes.parse().ok()?;
    }
    if minute >= 60 {
        return None;
    }
    if hour > 12 {
        meridiem = Some(PM);
    }
    if let Some(ampm) = ampm {
        if hour > 12 {
            return None;
        }
        if ampm.starts_with('a') {
            meridiem = Some(AM);
            if hour == 12 {
                hour = 0;
            }
        }
        if ampm.starts_with('p') {
            meridiem = Some(PM);
            if hour != 12 {
                hour += 12;
            }
        }
    }
    parts.assign(HOUR, hour);
    parts.assign(MINUTE, minute);
    match meridiem {
        Some(meridiem) => parts.assign(MERIDIEM, meridiem),
        None => parts.imply(MERIDIEM, if hour < 12 { AM } else { PM }),
    }
    if let Some(millis) = millis {
        parts.assign(MILLI, millis[..millis.len().min(3)].parse().ok()?);
    }
    if let Some(seconds) = seconds {
        let second: i64 = seconds.parse().ok()?;
        if second >= 60 {
            return None;
        }
        parts.assign(SECOND, second);
    }
    Some(parts)
}

/// The "to 6pm" after a time.
fn following_time(
    said: &Said,
    start: &mut Parts,
    [hours, minutes, seconds, millis, ampm]: TimeGroups,
) -> Option<Parts> {
    let mut parts = Parts::new(said.local());
    if let Some(millis) = millis {
        parts.assign(MILLI, millis[..millis.len().min(3)].parse().ok()?);
    }
    if let Some(seconds) = seconds {
        let second: i64 = seconds.parse().ok()?;
        if second >= 60 {
            return None;
        }
        parts.assign(SECOND, second);
    }
    let mut hour: i64 = hours?.parse().ok()?;
    let mut minute = 0;
    let mut meridiem = None;
    if let Some(minutes) = minutes {
        minute = minutes.parse().ok()?;
    } else if hour > 100 {
        minute = hour % 100;
        hour /= 100;
    }
    if minute >= 60 || hour > 24 {
        return None;
    }
    if hour >= 12 {
        meridiem = Some(PM);
    }
    if let Some(ampm) = ampm {
        if hour > 12 {
            return None;
        }
        if ampm.starts_with('a') {
            meridiem = Some(AM);
            if hour == 12 {
                hour = 0;
                if !parts.certain(DAY) {
                    parts.add_implied(said.clock, one(Unit::Day, 1.0));
                }
            }
        }
        if ampm.starts_with('p') {
            meridiem = Some(PM);
            if hour != 12 {
                hour += 12;
            }
        }
        if !start.certain(MERIDIEM) {
            if meridiem == Some(AM) {
                start.imply(MERIDIEM, AM);
                if start.get(HOUR) == Some(12) {
                    start.assign(HOUR, 0);
                }
            } else {
                start.imply(MERIDIEM, PM);
                if start.get(HOUR) != Some(12) {
                    start.assign(HOUR, start.at(HOUR) + 12);
                }
            }
        }
    }
    parts.assign(HOUR, hour);
    parts.assign(MINUTE, minute);
    match meridiem {
        Some(meridiem) => parts.assign(MERIDIEM, meridiem),
        None if start.certain(MERIDIEM) && start.at(HOUR) > 12 => {
            if start.at(HOUR) - 12 > hour {
                parts.imply(MERIDIEM, AM);
            } else if hour <= 12 {
                parts.assign(HOUR, hour + 12);
                parts.assign(MERIDIEM, PM);
            }
        }
        None => parts.imply(MERIDIEM, if hour > 12 { PM } else { AM }),
    }
    let (to, from) = (parts.date(said.clock), start.date(said.clock));
    if matches!((to, from), (Some(to), Some(from)) if to < from) {
        parts.add_implied(said.clock, one(Unit::Day, 1.0));
    }
    Some(parts)
}

/// Whether a time with nothing after it is one (`checkAndReturnWithoutFollowingPattern`).
fn alone(text: &str) -> bool {
    if re!(r"^\d$").is_match(text)
        || re!(r"^\d\d\d+$").is_match(text)
        || re!(r"\d[apAP]$").is_match(text)
    {
        return false;
    }
    re!(r"[^\d:.](\d[\d.]+)$")
        .captures(text)
        .is_none_or(|found| fits_clock(&found[1]))
}

fn fits_clock(number: &str) -> bool {
    if number.contains('.') && !re!(r"\d(\.\d{2})+$").is_match(number) {
        return false;
    }
    number
        .split('.')
        .next()
        .and_then(|whole| whole.parse::<i64>().ok())
        .is_none_or(|whole| whole <= 24)
}

fn ranged(text: &str) -> bool {
    if re!(r"^\d+-\d+$").is_match(text) {
        return false;
    }
    re!(r"[^\d:.](\d[\d.]+)\s*-\s*(\d[\d.]+)$")
        .captures(text)
        .is_none_or(|found| {
            let (start, end) = (&found[1], &found[2]);
            if end.contains('.') && !re!(r"\d(\.\d{2})+$").is_match(end) {
                return false;
            }
            let whole = |n: &str| n.split('.').next().and_then(|n| n.parse::<i64>().ok());
            whole(start).is_none_or(|n| n <= 24) && whole(end).is_none_or(|n| n <= 24)
        })
}

/// "2 days ago", "3 weeks later"
fn ago_later(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static AGO: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?P<units>{}) {{0,5}}(?:ago|before|earlier)",
                units_pattern()
            ),
            END,
        )
    });
    static LATER: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?P<units>{}) {{0,5}}(?:later|after|from now|henceforth|forward|out)",
                units_pattern()
            ),
            END,
        )
    });
    for (pattern, back) in [(&AGO, true), (&LATER, false)] {
        run(text, pattern, out, |captures, from| {
            let (at, all) = whole(captures, from);
            let length = duration(&captures["units"]).ok_or(at)?;
            let length = if back { reversed(length) } else { length };
            Ok(Phrase::new(
                at,
                all,
                Parts::relative(said, said.now, length),
            ))
        });
    }
}

/// "2027 march"
fn year_month(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?P<year>{YEAR_LONG})(?:\s*[-./,]?\s*|\s+of\s+)(?P<month>{})",
                any(MONTHS)
            ),
            r"(?:[^\sA-Za-z0-9_]|\s+[^0-9]|\s+$|$)",
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let mut parts = components(said, &[]);
        parts.imply(DAY, 1);
        parts.assign(MONTH, value(MONTHS, &captures["month"]).unwrap_or(0));
        parts.assign(YEAR, year_of(&captures["year"]));
        Ok(Phrase::new(at, all, parts))
    });
}

/// "now", "yesterday"
fn casual_date(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    let pattern = re!(
        r"(?:\W|^)(?P<m>now|today|tonight|tomorrow|overmorrow|tmr|tmrw|yesterday|last\s*night)(?:\W|$)"
    );
    run(text, pattern, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let here = said.local();
        let mut parts = Parts::new(here);
        let days = |n: i64| {
            said.clock
                .set(said.now, |d| d.day += n)
                .map_or(here, |ms| said.clock.local(ms))
        };
        let day_after = |parts: &mut Parts, n: i64| {
            let then = days(n);
            parts.assign_date(then);
            parts.imply_time(then);
            parts.delete(MERIDIEM);
        };
        match all {
            "now" => {
                parts.assign_date(here);
                parts.assign_time(here);
                parts.assign(ZONE, said.offset(said.now));
                parts.casual = true;
            }
            "today" => {
                day_after(&mut parts, 0);
                parts.casual = true;
            }
            "yesterday" => {
                day_after(&mut parts, -1);
                parts.casual = true;
            }
            "tomorrow" | "tmr" | "tmrw" => {
                day_after(&mut parts, 1);
                parts.casual = true;
            }
            "overmorrow" => day_after(&mut parts, 2),
            "tonight" => {
                parts.assign_date(here);
                parts.imply(HOUR, 22);
                parts.imply(MERIDIEM, PM);
                parts.casual = true;
            }
            _ => {
                parts.assign_date(if here.hour > 6 { days(-1) } else { here });
                parts.imply(HOUR, 0);
            }
        }
        Ok(Phrase::new(at, all, parts))
    });
}

/// "noon", "midnight"
fn casual_time(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    let pattern = re!(
        r"(?:\W|^)(?P<m>(?:this)?\s{0,3}(morning|afternoon|evening|night|midnight|midday|noon))(?:\W|$)"
    );
    run(text, pattern, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let here = said.local();
        let mut parts = Parts::new(here);
        parts.casual = true;
        match &captures[2] {
            "afternoon" => {
                parts.imply(MERIDIEM, PM);
                parts.imply(HOUR, 15);
            }
            "evening" | "night" => {
                parts.imply(MERIDIEM, PM);
                parts.imply(HOUR, 20);
            }
            "morning" => {
                parts.imply(MERIDIEM, AM);
                parts.imply(HOUR, 6);
            }
            "midnight" => {
                if here.hour > 2 {
                    parts.add_implied(said.clock, one(Unit::Day, 1.0));
                }
                parts.assign(HOUR, 0);
            }
            _ => {
                parts.imply(MERIDIEM, AM);
                parts.assign(HOUR, 12);
            }
        }
        Ok(Phrase::new(at, all, parts))
    });
}

/// "end of month"
fn end_of_month(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    let pattern = re!(r"(?:\W|^)(?P<m>(?:last\s+day|end)\s+of\s+(?:the\s+)?month)(?:\W|$)");
    run(text, pattern, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let here = said.local();
        let last = js::days_in_month(here.year, here.month);
        let parts = components(said, &[(DAY, last), (MONTH, here.month), (YEAR, here.year)]);
        Ok(Phrase::new(at, all, parts))
    });
}

/// "march", "in march 2027"
fn month_name(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<WithYear> = LazyLock::new(|| {
        WithYear::new(|year| {
            bounded(
                &format!(
                    r"(?P<in>in\s*)?(?P<month>{})\s*(?:(?:,|-|of)?\s*{year}?)?",
                    any(MONTHS)
                ),
                r"(?:[^\sA-Za-z0-9_]|\s+[^0-9]|\s+$|$)",
            )
        })
    });
    RE.run(text, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let name = &captures["month"];
        // A short word alone ("mar", "may" is in full) is not a month.
        if all.len() <= 3 && !matches!(name, "may") {
            return Err(at);
        }
        let month = value(MONTHS, name).unwrap_or(0);
        let mut parts = components(said, &[]);
        parts.imply(DAY, 1);
        parts.assign(MONTH, month);
        match captures.name("year") {
            Some(year) => parts.assign(YEAR, year_of(year.as_str())),
            None => parts.imply(YEAR, closest_year(said, 1, month)),
        }
        let prefix = captures.name("in").map_or(0, |prefix| prefix.len());
        Ok(Phrase::new(at + prefix, &all[prefix..], parts))
    });
}

/// "this month", "next year"
fn relative_word(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(r"(?P<modifier>this|last|past|next|after\s*this)\s*(?P<unit>{UNIT_WORDS})"),
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let word = &captures["unit"];
        let modifier = &captures["modifier"];
        let length = |amount: f64| unit(word).map(|unit| one(unit, amount)).unwrap_or_default();
        let parts = if modifier == "next" || modifier.starts_with("after") {
            Parts::relative(said, said.now, length(1.0))
        } else if matches!(modifier, "last" | "past") {
            Parts::relative(said, said.now, length(-1.0))
        } else {
            let here = said.local();
            let mut parts = Parts::new(here);
            if word.contains("week") {
                let sunday = said
                    .clock
                    .set(said.now, |d| d.day -= here.weekday)
                    .map_or(here, |ms| said.clock.local(ms));
                parts.imply_date(sunday);
            } else if word.contains("month") {
                parts.imply(DAY, 1);
                parts.assign(YEAR, here.year);
                parts.assign(MONTH, here.month);
            } else if word.contains("year") {
                parts.imply(DAY, 1);
                parts.imply(MONTH, 1);
                parts.assign(YEAR, here.year);
            }
            parts
        };
        Ok(Phrase::new(at, all, parts))
    });
}

/// "next 5 days", "+2d"
fn counted(said: &Said, text: &str, out: &mut Vec<Phrase>) {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        bounded(
            &format!(
                r"(?P<prefix>this|last|past|next|after|\+|-)\s*(?P<units>{})",
                units_pattern()
            ),
            END,
        )
    });
    run(text, &RE, out, |captures, from| {
        let (at, all) = whole(captures, from);
        let length = duration(&captures["units"]).ok_or(at)?;
        let length = match &captures["prefix"] {
            "last" | "past" | "-" => reversed(length),
            _ => length,
        };
        Ok(Phrase::new(
            at,
            all,
            Parts::relative(said, said.now, length),
        ))
    });
}

/// Every phrase every parser finds, in the order they start.
pub(super) fn parse(said: &Said, text: &str) -> Vec<Phrase> {
    let parsers: [fn(&Said, &str, &mut Vec<Phrase>); 17] = [
        year_month_day,
        iso,
        slash_date,
        within,
        day_month,
        month_day,
        weekday,
        month_year,
        times,
        ago_later,
        year_month,
        casual_date,
        casual_time,
        end_of_month,
        month_name,
        relative_word,
        counted,
    ];
    let mut out = Vec::new();
    for parser in parsers {
        parser(said, text, &mut out);
    }
    out.sort_by_key(|phrase| phrase.index);
    out
}
