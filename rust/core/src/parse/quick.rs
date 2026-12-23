//! `parseInner` of `parse.ts`, step by step: each rule reads what it needs and cuts those words out of the sentence.
use serde_json::Value;

use super::{
    Proposal, english, guess_category,
    js::{self, Clock, cap, re, trim},
    json_number, reminder_request,
};
use crate::every::{every_label, parse_every};

/// A time that may be JavaScript's "Invalid Date".
type Time = Option<i64>;

/// Weekday names, Sunday first.
const WEEKDAYS: [&str; 7] = [
    "sunday|sun|ravivar|itvaar|itwar|raviwar",
    "monday|mon|somvar|somwar",
    "tuesday|tue|mangalvar|mangalwar|mangal",
    "wednesday|wed|budhvar|budhwar|budh",
    "thursday|thu|guruvar|guruwar|veervar|guru",
    "friday|fri|shukravar|shukrawar|shukra",
    "saturday|sat|shanivar|shaniwar|shani",
];
const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const PARTS: &str = "subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night";

/// How often a medicine is taken: "twice a day", "after food", "din mein do baar", "khane ke baad".
const DOSE: &str = r"\b(?:(once|twice|thrice|one|two|three|1|2|3) (?:times? )?(?:a|per|every) day|(?:din|roz) (?:mein|me|mai) (ek|do|teen|1|2|3) (?:baar|bar)|(ek|do|teen|1|2|3) (?:baar|bar) (?:din|roz)(?: (?:mein|me|mai))?|(?:after|before) (?:food|meals?|breakfast|lunch|dinner|eating)|(?:khana )?khane (?:ke )?(?:baad|bad|pehle|pahle))\b";

fn weekday_regexes() -> &'static [(regex::Regex, regex::Regex)] {
    static RE: std::sync::LazyLock<Vec<(regex::Regex, regex::Regex)>> =
        std::sync::LazyLock::new(|| {
            WEEKDAYS
                .iter()
                .map(|names| {
                    (
                        js::regex(&format!(r"\b({names})\b")),
                        js::regex(&format!(r"\b(har|every|each|hr)\s+({names})\b")),
                    )
                })
                .collect()
        });
    &RE
}

fn cut(s: &mut String, re: &regex::Regex) {
    *s = re.replace(s, " ").into_owned();
}

fn cut_text(s: &mut String, found: &str) {
    *s = s.replacen(found, " ", 1);
}

/// Words that say nothing about the thing itself.
fn clean(s: &str) -> String {
    let filler = re!(
        r"\b(aur|and|pe|par|baje|bje|tak|yaad|dilana|dilao|dila|dena|remind|me|mujhe|ko|to|hai|h|please|plz|pls|karna|krna|krne|karne|karni|krni|of|ki|ka|ke|wala|wali|wale|baare|about|set|reminder|at|on|for|the|a)\b"
    );
    let s = filler.replace_all(s, " ");
    let s = re!(r"[,.:;!?]+").replace_all(&s, " ");
    trim(&re!(r"\s+").replace_all(&s, " ")).to_owned()
}

fn start_of_day(clock: &Clock, ms: i64) -> Time {
    let at = clock.local(ms);
    clock.date(at.year, at.month, at.day, 0, 0)
}

fn add_days(clock: &Clock, ms: i64, days: i64) -> Time {
    let at = clock.local(ms);
    clock.date(at.year, at.month, at.day.saturating_add(days), 0, 0)
}

fn combine(clock: &Clock, day: Time, time: Option<&str>, now: i64, roll_if_past: bool) -> Time {
    let (hour, minute) = time.unwrap_or("09:00").split_once(':')?;
    let (hour, minute) = (hour.parse().ok()?, minute.parse().ok()?);
    let day = clock.local(day?);
    let when = clock.date(day.year, day.month, day.day, hour, minute)?;
    if roll_if_past && when <= now {
        return clock.set(when, |at| at.day += 1);
    }
    Some(when)
}

fn time_value(time: Time) -> Value {
    time.map_or(Value::Null, Value::from)
}

fn truthy(time: Option<Time>) -> bool {
    matches!(time, Some(Some(ms)) if ms != 0)
}

/// "har 1 ghante" interval reminders.
fn interval(s: &str) -> Option<Proposal> {
    let (every, rest) = parse_every(s)?;
    // Words about the schedule, not the thing to do: "in every … daily in the interval of …", "roz … ke beech".
    let filler = re!(
        r"\b(mein|mai|men|yaad|dila\w*|remind|bolna|batana|daily|everyday|every ?day|roz|rozana|har ?din|in the interval of|interval of|interval|in between|between|beech|ke beech|from|during|throughout|the day)\b"
    );
    let rest = reminder_request().replace(&rest, " ");
    let rest = filler.replace_all(&rest, " ");
    let rest =
        re!(r"\s+(?:in|of|the|at|for|ko|ke|ki|ka|se|tak|and|aur)(\s*)$").replace(&rest, " ${1}");
    let mut kept = String::new();
    let mut done = 0;
    for found in re!(r"\b(in|of)\s+").find_iter(&rest) {
        if re!(r"^(?:in|of)\b").is_match(&rest[found.end()..]) {
            kept.push_str(&rest[done..found.start()]);
            kept.push(' ');
            done = found.end();
        }
    }
    kept.push_str(&rest[done..]);
    let kept =
        re!(r"(?:\s+(?:in|of|the|at|for|and|aur|ko|ke|ki|ka|se|tak))+$").replace(trim(&kept), "");
    let mut title = cap(&clean(&kept));
    if title.is_empty() {
        title = "Reminder".into();
    }
    let label = every_label(&every);
    let summary = if every.from.is_some() {
        label
    } else {
        format!("{label}. Choose the hours")
    };
    Some(Proposal::new(
        "task",
        [
            ("title", title.into()),
            ("remind", true.into()),
            ("repeat", "none".into()),
            ("priority", "normal".into()),
            ("done", false.into()),
            ("every", crate::json::value(&every).unwrap_or_default()),
        ],
        summary,
    ))
}

/// A day-part directly before a bare hour: "subah 8 aur raat 8".
fn part_hours(s: &str) -> String {
    let start = re!(format!(r"\b({PARTS}) (\d{{1,2}})"));
    let other = re!(r"^ ?(?:baje|bje|am|pm|min|ghante|din|tarikh|rs|rupaye|k\b)");
    let boundary = |at: usize| {
        let word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        s.as_bytes().get(at).is_none_or(|byte| !word(*byte))
    };
    let mut out = String::new();
    let (mut done, mut from) = (0, 0);
    while let Some(found) = start.captures_at(s, from) {
        let whole = found.get(0).expect("the match");
        let (part, hour) = (&found[1], &found[2]);
        // With minutes first, then without them, as a backtracking engine would try.
        let minutes = re!(r"^[:.](\d{2})").captures(&s[whole.end()..]);
        let ends = [
            minutes.map(|m| (whole.end() + 3, Some(m[1].to_owned()))),
            Some((whole.end(), None)),
        ];
        let fits = ends
            .into_iter()
            .flatten()
            .find(|(end, _)| boundary(*end) && !other.is_match(&s[*end..]));
        let Some((end, minutes)) = fits else {
            from = whole.start() + 1;
            continue;
        };
        let mut hour: i64 = hour.parse().unwrap_or(0);
        if re!("dopahar|dupahar|afternoon|shaam|sham|evening").is_match(part) && hour < 12
            || re!("raat|night").is_match(part) && (6..12).contains(&hour)
        {
            hour += 12;
        } else if re!("subah|savere|morning").is_match(part) && hour == 12 {
            hour = 0;
        }
        out.push_str(&s[done..whole.start()]);
        out.push_str(&format!(" {hour}:{} ", minutes.as_deref().unwrap_or("00")));
        done = end;
        from = end;
    }
    out.push_str(&s[done..]);
    out
}

/// "at 7" is a time.
fn at_hours(s: &str) -> String {
    let other =
        re!(r"^(?:[0-9:.]| ?(?:am|pm|baje|bje|rs|rupees?|k|%|min|minutes?|hours?|ghante)\b)");
    let mut out = String::new();
    let mut done = 0;
    for found in re!(r"\bat (\d{1,2})").captures_iter(s) {
        let whole = found.get(0).expect("the match");
        if !other.is_match(&s[whole.end()..]) {
            out.push_str(&s[done..whole.start()]);
            out.push_str(&format!("at {} baje", &found[1]));
            done = whole.end();
        }
    }
    out.push_str(&s[done..]);
    out
}

pub(super) fn parse(input: &str, now: i64, clock: &Clock) -> Proposal {
    let lower = input.to_lowercase();
    let words: Vec<&str> = lower
        .split(js::is_space)
        .filter(|w| !w.is_empty())
        .collect();
    let mut s = format!(" {} ", words.join(" "));

    if let Some(proposal) = interval(&s) {
        return proposal;
    }

    // ---------- repeat ----------
    let mut repeat = "none";
    let repeats = [
        (
            re!(r"\b(har ?roz|roz ?ana|rozana|roz|daily|every ?day|har din)\b"),
            "daily",
        ),
        (re!(r"\b(har hafte|weekly|every week|har week)\b"), "weekly"),
        (
            re!(r"\b(har mahine|monthly|every month|har month|mahine ki)\b"),
            "monthly",
        ),
        (
            re!(r"\b(har saal|yearly|every year|annually|har year)\b"),
            "yearly",
        ),
    ];
    for (words, every) in repeats {
        if words.is_match(&s) {
            repeat = every;
            cut(&mut s, words);
            break;
        }
    }
    if repeat == "none"
        && weekday_regexes()
            .iter()
            .any(|(_, every)| every.is_match(&s))
    {
        repeat = "weekly";
        cut_every(&mut s);
    }
    let next = re!(
        r"\b(?:next|agle|agla|agli|is|this|coming)\s+((?:sunday|sun|ravivar|itvaar|itwar|monday|mon|somvar|somwar|tuesday|tue|mangalvar|mangalwar|wednesday|wed|budhvar|budhwar|thursday|thu|guruvar|guruwar|friday|fri|shukravar|shukrawar|saturday|sat|shanivar|shaniwar)\b)"
    );
    s = next.replace(&s, " ${1}").into_owned();

    // ---------- relative time: "10 min baad", "2 ghante me", "in 30 minutes" ----------
    for (words, spoken) in [
        (
            re!(r"\b(aadhe|aadha|adhe|adha|half an?|half) (ghante|ghanta|hour)\b"),
            "30 min",
        ),
        (re!(r"\b(dedh|der) (ghante|ghanta|hour)\b"), "90 min"),
        (re!(r"\b(dhai|dhaai) (ghante|ghanta|hour)\b"), "150 min"),
        (re!(r"\bek (ghante|ghanta)\b"), "1 ghante"),
    ] {
        s = words.replace(&s, spoken).into_owned();
    }
    let mut rel: Option<i64> = None;
    let relative = re!(
        r"\b(in )?(\d{1,3})\s*(min(?:ute|ut|at|it|t)?s?|ghante|ghanta|hrs?|hours?)\s*(baad|bad|mein|me|mai|men|later|after)?\b"
    );
    if let Some(found) = relative.captures(&s)
        && (found.get(1).is_some() || found.get(4).is_some() || reminder_request().is_match(&s))
    {
        let n: i64 = found[2].parse().unwrap_or(0);
        let unit = if found[3].starts_with("min") {
            60_000
        } else {
            3_600_000
        };
        rel = Some(now.saturating_add(n * unit));
        let whole = found[0].to_owned();
        cut_text(&mut s, &whole);
    }
    let has_rel = rel.is_some_and(|rel| rel != 0);

    // ---------- day ----------
    let day = find_day(&mut s, now, clock);
    let mut day = day;

    // ---------- time ----------
    // Voice input sometimes separates the hour and minute with a space.
    let spaced = re!(r"\b([01]?\d|2[0-3]) ([0-5]\d) (pe|par|baje|bje|am|pm)\b");
    s = spaced.replace_all(&s, "${1}:${2} ${3}").into_owned();
    s = at_hours(&s);
    let part_word = re!(format!(r"\b({PARTS})\b"));
    let part_any = part_word.find(&s).map(|found| found.as_str().to_owned());
    let mut times: Vec<String> = Vec::new();
    s = part_hours(&s);
    let time =
        re!(r"\b(\d{1,2})(?:[:.](\d{2}))? ?(baje|bje|am|pm|o'?clock)\b|\b(\d{1,2})[:.](\d{2})\b");
    for found in time.captures_iter(&s) {
        let number = |i: usize| found.get(i).and_then(|n| n.as_str().parse::<i64>().ok());
        let mut hour = number(1).or_else(|| number(4)).unwrap_or(0);
        let minute = number(2).or_else(|| number(5)).unwrap_or(0);
        let suffix = found.get(3).map_or("", |suffix| suffix.as_str());
        let start = found.get(0).expect("the match").start();
        // The day-part closest before this time wins ("subah 8 aur raat 8 baje").
        let before = part_word.find_iter(&s[..start]).last().map(|m| m.as_str());
        let part = before.or(part_any.as_deref());
        if suffix == "pm" && hour < 12 {
            hour += 12;
        } else if suffix == "am" && hour == 12 {
            hour = 0;
        } else if suffix != "am" && suffix != "pm" {
            match part {
                Some(part) => {
                    if re!("dopahar|dupahar|afternoon|shaam|sham|evening").is_match(part)
                        && hour < 12
                        || re!("raat|night").is_match(part) && (6..12).contains(&hour)
                    {
                        hour += 12;
                    } else if re!("raat|night").is_match(part) && hour == 12 {
                        hour = 0; // "raat 12 baje" = midnight
                    }
                }
                // "5 baje" usually means 5 PM.
                None if (1..=6).contains(&hour) => hour += 12,
                // "at 7", said at 4:30 pm: this evening.
                None if day.is_none() && hour < 12 => {
                    let at = clock.local(now);
                    if at.hour * 60 + at.minute >= hour * 60 + minute {
                        hour += 12;
                    }
                }
                None => {}
            }
        }
        if hour < 24 && minute < 60 {
            times.push(format!("{hour:02}:{minute:02}"));
        }
    }
    s = time.replace_all(&s, " ").into_owned();
    if let Some(part) = &part_any {
        if times.is_empty() {
            let usual = if re!("subah|savere|morning").is_match(part) {
                "09:00"
            } else if re!("dopahar|dupahar|afternoon").is_match(part) {
                "14:00"
            } else if re!("shaam|sham|evening").is_match(part) {
                "18:00"
            } else {
                "21:00"
            };
            times.push(usual.into());
        }
        cut(&mut s, re!(format!(r"\b({PARTS})( ko| me| mein)?\b")));
    }

    // ---------- English dates we have no words for ("jan 31", "in 2 weeks", "next month at noon") ----------
    // "twice a day after food" is a dose, not a date.
    if !has_rel
        && day.is_none()
        && times.is_empty()
        && !re!(DOSE).is_match(&s)
        && let Some(found) = english::find(&s, now, clock)
    {
        let at = found.date.map(|date| clock.local(date));
        day = Some(at.and_then(|at| clock.date(at.year, at.month, at.day, 0, 0)));
        if found.hour_certain {
            times.push(at.map_or_else(
                || "NaN:NaN".into(),
                |at| format!("{:02}:{:02}", at.hour, at.minute),
            ));
        }
        cut_text(&mut s, &found.text);
    }

    // ---------- amount ----------
    let amount = find_amount(&mut s);
    let has_amount = amount.is_some_and(|amount| amount != 0.0);

    let due: Option<Time> = match rel {
        Some(rel) => Some(Some(rel)),
        None if day.is_some() || !times.is_empty() => Some(combine(
            clock,
            day.unwrap_or_else(|| start_of_day(clock, now)),
            times.first().map(String::as_str),
            now,
            day.is_none(),
        )),
        None => None,
    };

    // ---------- type detection ----------
    if re!(r"^\s*(note|likh lo|likho|yaad rakh|save)\b[:\s]").is_match(&s)
        || re!(r"^\s*note:").is_match(&lower)
    {
        let body = clean(&re!(r"^\s*(note|likh lo|likho|yaad rakh|save)\b:?").replace(&s, ""));
        let title = body.split(' ').take(6).collect::<Vec<_>>().join(" ");
        let kept = re!(r"^\s*\w+( (?i-u:lo))?:?\s*").replace(input, "");
        return Proposal::new(
            "note",
            [
                ("title", cap(&title).into()),
                ("body", kept.into_owned().into()),
            ],
            "Note".into(),
        );
    }

    if let Some(proposal) = medicine(&s, &lower, &mut times) {
        return proposal;
    }
    if let Some(proposal) = item(&s) {
        return proposal;
    }
    if due.is_none()
        && let Some(proposal) = kept_in(&s)
    {
        return proposal;
    }

    // "ramesh ko 300 dene hain" = the user owes Ramesh; "rahul se 500 lene hain" = Rahul owes the user.
    let name = |re: &regex::Regex| re.captures(&s).map(|found| found[1].to_owned());
    let owes = name(re!(
        r"\b(\w+) ko\b.*\b(?:dene|dena)(?: hain| hai| he| h)?\b"
    ));
    let owed = name(re!(
        r"\b(\w+) se\b.*\b(?:lene|lena)(?: hain| hai| he| h)?\b"
    ));
    let lent = owed.clone().or_else(|| {
        if owes.is_some() {
            return None;
        }
        name(re!(
            r"\b(\w+) ko\b.*\b(udhaar|udhar|diye|diya|di|lent|de diye)\b"
        ))
        .or_else(|| name(re!(r"\b(?:lent|gave|given)\b.* to (\w+)")))
        .or_else(|| name(re!(r"\b(\w+) owes me\b")))
        .or_else(|| {
            let not_names = re!(r"^(?:to|a|the|my|some|money|cash|rs|rupees?)$");
            re!(r"\b(?:lent|loaned) ([a-z]\w*)")
                .captures_iter(&s)
                .map(|found| found[1].to_owned())
                .find(|person| !not_names.is_match(person))
        })
    });
    let borrowed = owes.clone().or_else(|| {
        if owed.is_some() {
            return None;
        }
        name(re!(
            r"\b(\w+) se\b.*\b(udhaar|udhar|liye|liya|li|borrowed|le liye)\b"
        ))
        .or_else(|| name(re!(r"\bborrowed\b.* from (\w+)")))
        .or_else(|| name(re!(r"\bi owe (\w+)")))
    });
    if let Some(amount) = amount.filter(|_| has_amount)
        && let Some((kind, person)) = lent
            .map(|person| ("lent", person))
            .or_else(|| borrowed.map(|person| ("borrowed", person)))
    {
        let person = cap(&person);
        let title = if kind == "lent" {
            format!("Lent to {person}")
        } else {
            format!("Borrowed from {person}")
        };
        let remind = due
            .unwrap_or_else(|| combine(clock, add_days(clock, now, 7), Some("10:00"), now, false));
        let summary = format!(
            "{} ₹{} {} {person}. Reminder {}",
            if kind == "lent" { "Lent" } else { "Borrowed" },
            js::number(amount),
            if kind == "lent" { "to" } else { "from" },
            js::when_label(remind, clock)
        );
        let mut proposal = Proposal::new(
            "expense",
            [
                ("title", title.into()),
                ("amount", json_number(amount)),
                ("kind", kind.into()),
                ("person", person.into()),
                ("at", now.into()),
                ("category", "Udhaar".into()),
                ("settled", false.into()),
                ("source", "manual".into()),
            ],
            summary,
        );
        if let Some(due) = due {
            proposal.fields.insert("dueBy".into(), time_value(due));
        }
        return proposal;
    }

    if re!(r"\b(birthday|bday|janamdin|janmdin|anniversary|expiry|expire|expires|validity)\b")
        .is_match(&s)
    {
        let kind = if re!("birthday|bday|janamdin|janmdin").is_match(&s) {
            "birthday"
        } else if s.contains("anniversary") {
            "anniversary"
        } else {
            "expiry"
        };
        let other = re!(
            r"\b(is|are|on|my|mera|meri|mere|expires?|expiring|expiry|expire|validity|valid till|khatam|hoga|hogi|hai|ho|raha|rahi|rahe|ko|jayega|jaayega|jayegi)\b"
        );
        let mut title = cap(&clean(&other.replace_all(&s, " ")));
        if title.is_empty() {
            title = cap(kind);
        }
        let when = day.unwrap_or_else(|| add_days(clock, now, 1));
        return Proposal::new(
            "date",
            [
                ("title", title.into()),
                ("date", time_value(when)),
                ("kind", kind.into()),
                ("yearly", (kind != "expiry").into()),
                ("remindDaysBefore", 1.into()),
            ],
            format!("{} on {}", cap(kind), js::day_label(when, clock)),
        );
    }

    let bill_word = re!(
        r"\b(bill|recharge|emi|rent|kiraya|kiraaya|subscription|premium|fees|fee|renew|renewal|bharna|bharni|pay karna|insurance|loan|netflix|prime|hotstar|spotify|youtube premium|jio|airtel|vi|broadband|wifi|maintenance)\b"
    );
    let paid = re!(
        r"\b(paid|spent|kharch\w*|bhar diya|bhar diye|bhar di|pay kiya|pay kar diya|de diya|de diye)\b"
    );
    if bill_word.is_match(&s)
        && !(has_amount && paid.is_match(&s) && !has_rel && day.is_none())
        && (has_amount
            || re!(r"\b(bill|recharge|emi|subscription|premium)\b").is_match(&s)
            || repeat != "none")
    {
        let other = re!(r"\b(bharna|bharni|pay karna|dena|deni|hai|ka|ki|ke|karna)\b");
        let title = cap(&clean(&other.replace_all(&s, " ")));
        let when = due
            .unwrap_or_else(|| combine(clock, add_days(clock, now, 1), Some("10:00"), now, false));
        let every = if repeat == "none" { "monthly" } else { repeat };
        let shown = amount
            .filter(|_| has_amount)
            .map_or_else(String::new, |amount| format!("₹{} ", js::number(amount)));
        let mut proposal = Proposal::new(
            "bill",
            [
                ("title", title.into()),
                ("due", time_value(when)),
                ("repeat", every.into()),
                ("remindDaysBefore", 1.into()),
                ("history", Value::Array(Vec::new())),
            ],
            format!("Bill {shown}due {} ({every})", js::when_label(when, clock)),
        );
        if let Some(amount) = amount {
            proposal.fields.insert("amount".into(), json_number(amount));
        }
        return proposal;
    }

    let expense_words =
        re!(r"\b(kharch(?:a)?|spent|paid|expense|salary|income|credited|refund|received)\b")
            .is_match(&s);
    if let Some(amount) = amount.filter(|_| has_amount)
        && ((day.is_none() && !has_rel && times.is_empty()) || (expense_words && !has_rel))
        && repeat == "none"
    {
        let income = re!(
            r"\b(salary|mila|mile|mili|received|income|aaya|aaye|aayi|aai|credited|bonus|refund|returned|wapas|lautaye|lautaya)\b"
        )
        .is_match(&s);
        let other = re!(
            r"\b(ka|ki|ke|kharcha|kharch|spent|paid|diya|diye|mila|mile|mili|received|got|income|aaya|aaye|aayi|aai|credited|on|for|hue|hua|hui|gaye|gaya|gayi|lage|laga|lagi|kiye|kiya|bhar|i|dalwaya|dalwaye|dalaya|bharwaya|kharida|kharidi|liya|liye|li|ne|wapas|returned|lautaye|lautaya)\b"
        );
        let mut title = cap(&clean(&other.replace_all(&s, " ")));
        if title.is_empty() {
            title = "Expense".into();
        }
        let category = guess_category(&title);
        let summary = format!(
            "{} ₹{} — {title}",
            if income { "Income" } else { "Spent" },
            js::number(amount)
        );
        return Proposal::new(
            "expense",
            [
                ("title", title.into()),
                ("amount", json_number(amount)),
                ("kind", if income { "income" } else { "spent" }.into()),
                ("at", time_value(due.unwrap_or(Some(now)))),
                ("category", category.into()),
                ("source", "manual".into()),
            ],
            summary,
        );
    }

    let kept = clean(&reminder_request().replace(&s, " "));
    let kept = re!(r"(?:\s+(?:by|before|till|until|tak|se pehle))+$").replace(&kept, "");
    let mut title = cap(&kept);
    if title.is_empty() {
        title = cap(trim(input));
    }
    let priority = if re!(r"\b(urgent|zaroori|jaruri|important|imp)\b").is_match(&s) {
        "high"
    } else {
        "normal"
    };
    let summary = match due {
        Some(when) if truthy(due) => {
            let every = if repeat == "none" {
                String::new()
            } else {
                format!(" ({repeat})")
            };
            format!("Task — remind {}{every}", js::when_label(when, clock))
        }
        _ => "Task (no date)".into(),
    };
    let mut proposal = Proposal::new(
        "task",
        [
            ("title", title.into()),
            ("remind", truthy(due).into()),
            ("repeat", repeat.into()),
            ("priority", priority.into()),
            ("done", false.into()),
        ],
        summary,
    );
    if let Some(due) = due {
        proposal.fields.insert("due".into(), time_value(due));
    }
    proposal
}

/// Drops the "every" of "every monday".
fn cut_every(s: &mut String) {
    let found = re!(r"\b(?:har|every|each|hr)\s+\w")
        .find(s)
        .map(|m| m.range());
    if let Some(found) = found {
        s.replace_range(found.start..found.end - 1, " ");
    }
}

/// The day a sentence names, if any. `Some(None)` is a date too far off to exist.
fn find_day(s: &mut String, now: i64, clock: &Clock) -> Option<Time> {
    let today = start_of_day(clock, now);
    let at = clock.local(now);
    let past = |day: Time| matches!((day, today), (Some(day), Some(today)) if day < today);
    let number = |text: &str| text.parse::<i64>().unwrap_or(0);

    let slashed = re!(r"\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b");
    if let Some(found) = slashed.captures(s) {
        let year = found.get(3).map(|y| match y.as_str().len() {
            2 => 2000 + number(y.as_str()),
            _ => number(y.as_str()),
        });
        let mut day = clock.date(
            year.unwrap_or(at.year),
            number(&found[2]),
            number(&found[1]),
            0,
            0,
        );
        if year.is_none() && past(day) {
            day = day.and_then(|day| clock.set(day, |d| d.year = at.year + 1));
        }
        // The same numbers with either separator, wherever they come first.
        let loose = |text: &str| text.replace('/', "-");
        if let Some(start) = loose(s).find(&loose(&found[0])) {
            let end = start + found[0].len();
            s.replace_range(start..end, " ");
        }
        return Some(day);
    }
    let named = re!(format!(
        r"\b(\d{{1,2}})(?:st|nd|rd|th)? (?:of )?({})[a-z]*(?:,? (\d{{4}}))?\b",
        MONTHS.join("|")
    ));
    if let Some(found) = named.captures(s) {
        let month = MONTHS
            .iter()
            .position(|month| *month == &found[2])
            .unwrap_or(0) as i64;
        let year = found.get(3).map(|y| number(y.as_str()));
        let mut day = clock.date(year.unwrap_or(at.year), month + 1, number(&found[1]), 0, 0);
        if year.is_none() && past(day) {
            day = day.and_then(|day| clock.set(day, |d| d.year = at.year + 1));
        }
        let whole = found[0].to_owned();
        cut_text(s, &whole);
        return Some(day);
    }
    let in_month = |day_of_month: i64| {
        let day = clock.date(at.year, at.month, day_of_month, 0, 0);
        if past(day) {
            day.and_then(|day| clock.set(day, |d| d.month += 1))
        } else {
            day
        }
    };
    let ordinal = re!(r"\b(?:on )?(?:the )?(\d{1,2})(?:st|nd|rd|th)\b(?: of)?");
    if let Some(found) = ordinal.captures(s)
        && (1..=31).contains(&number(&found[1]))
    {
        let day = in_month(number(&found[1]));
        let whole = found[0].to_owned();
        cut_text(s, &whole);
        return Some(day);
    }
    if let Some(found) = re!(r"\b(\d{1,2}) ?(tarikh|tareekh|tarik)\b").captures(s) {
        let day = in_month(number(&found[1]));
        cut(s, re!(r"\b(ko )?\d{1,2} ?(tarikh|tareekh|tarik)( ko)?\b"));
        return Some(day);
    }
    if let Some(found) = re!(r"\b(\d+) ?(din|days?) ?(baad|me|mein|later|after)\b").captures(s) {
        let day = found[1]
            .parse()
            .ok()
            .and_then(|days| add_days(clock, now, days));
        let whole = found[0].to_owned();
        cut_text(s, &whole);
        return Some(day);
    }
    for (words, days) in [
        (re!(r"\b(parso|parson|day after tomorrow)\b"), 2),
        (re!(r"\b(kal|tomorrow|tmrw|tmr)\b"), 1),
    ] {
        if words.is_match(s) {
            cut(s, words);
            return Some(add_days(clock, now, days));
        }
    }
    let tonight = re!(r"\b(tonight|aaj raat)\b");
    if tonight.is_match(s) {
        *s = tonight.replace(s, " raat ").into_owned();
        return Some(today);
    }
    if re!(r"\b(aaj|today|abhi)\b").is_match(s) {
        cut(s, re!(r"\b(aaj|today)\b"));
        return Some(today);
    }
    let next_week = re!(r"\b(agle hafte|next week)\b");
    if next_week.is_match(s) {
        cut(s, next_week);
        return Some(add_days(clock, now, 7));
    }
    for (weekday, (words, _)) in weekday_regexes().iter().enumerate() {
        if words.is_match(s) {
            let ahead = match (weekday as i64 - at.weekday + 7) % 7 {
                0 => 7,
                ahead => ahead,
            };
            cut(s, words);
            return Some(add_days(clock, now, ahead));
        }
    }
    None
}

fn find_amount(s: &mut String) -> Option<f64> {
    let before = re!(r"(?:₹|rs\.?|inr)\s?(\d[\d,]*(?:\.\d+)?)");
    let after = re!(r"\b(\d[\d,]*(?:\.\d+)?) ?(?:rs|rupaye|rupay|rupees|rupee|₹|k)\b");
    let value = |digits: &str| digits.replace(',', "").parse::<f64>().unwrap_or(f64::NAN);
    if let Some(found) = before.captures(s).or_else(|| after.captures(s)) {
        let thousands = re!(r"\d ?k\b").is_match(&found[0]);
        let amount = value(&found[1]) * if thousands { 1000.0 } else { 1.0 };
        let whole = found[0].to_owned();
        cut_text(s, &whole);
        return Some(amount);
    }
    let bare = re!(r"\b(\d{2,7})\b").find(s)?;
    let (range, amount) = (bare.range(), value(bare.as_str()));
    s.replace_range(range, " ");
    Some(amount)
}

fn medicine(s: &str, lower: &str, times: &mut Vec<String>) -> Option<Proposal> {
    let dose = re!(DOSE);
    let doses: Vec<Option<&str>> = dose
        .captures_iter(s)
        .map(|found| {
            found
                .get(1)
                .or_else(|| found.get(2))
                .or_else(|| found.get(3))
                .map(|count| count.as_str())
        })
        .collect();
    let count = doses.iter().flatten().next().copied();
    let medicine =
        re!(r"\b(dawai|dawa|dava|davai|medicine|tablet|goli|capsule|syrup|meds?|injection)\b");
    if !medicine.is_match(s) && count.is_none() {
        return None;
    }
    let a_day = match count {
        None => 1,
        Some("once" | "one" | "ek") => 1,
        Some("twice" | "two" | "do") => 2,
        Some("thrice" | "three" | "teen") => 3,
        Some(count) => count.parse().unwrap_or(1),
    };
    let rest = dose.replace_all(s, " ");
    let other = re!(
        r"\b(dawai|dawa|dava|davai|medicine|tablet|goli|capsule|syrup|meds?|injection|take|lena|leni|khana|khani|hai|ki|ka|ke|mg|subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night|aur|and)\b"
    );
    let mut name = clean(&other.replace_all(&rest, " "));
    if name.is_empty() {
        name = "Medicine".into();
    }
    // "subah shaam BP ki goli": one dose for each part of the day named.
    let part_times: Vec<String> = [
        (re!(r"\b(subah|savere|morning)\b"), "09:00"),
        (re!(r"\b(dopahar|dupahar|afternoon)\b"), "14:00"),
        (re!(r"\b(shaam|sham|evening)\b"), "18:00"),
        (re!(r"\b(raat|night)\b"), "21:00"),
    ]
    .into_iter()
    .filter(|(words, _)| words.is_match(lower))
    .map(|(_, time)| time.to_owned())
    .collect();
    if part_times.len() > 1 && times.len() <= 1 {
        *times = part_times;
    }
    if times.is_empty() {
        let usual: &[&str] = match a_day {
            3.. => &["09:00", "14:00", "21:00"],
            2 => &["09:00", "21:00"],
            _ => &["09:00"],
        };
        *times = usual.iter().map(|time| (*time).to_owned()).collect();
    }
    Some(Proposal::new(
        "med",
        [
            ("name", cap(&name).into()),
            ("times", times.clone().into()),
            ("active", true.into()),
        ],
        format!("Medicine reminder daily at {}", times.join(", ")),
    ))
}

/// "passport almari me rakha hai".
/// "passport is in the top drawer": only for places people keep things in, so "meeting is in delhi" stays a task.
fn kept_in(s: &str) -> Option<Proposal> {
    if re!(r"^\s*(?:where|what|which|who|how|is|are)\b").is_match(s)
        || !re!(r"\b(?:is|are|kept|put)\b").is_match(s)
    {
        return None;
    }
    let found = re!(
        r"^\s*(?:(?:my|the|i|kept|put) )*(.+?) (?:is |are )?(?:kept |lying )?(in|inside|on|under|behind|near) ((?:the |my )?(?:\w+ ){0,4}(?:drawer|almirah|almari|cupboard|wardrobe|closet|cabinet|shelf|locker|safe|bag|backpack|purse|wallet|box|table|desk|fridge|rack|pocket|suitcase|trunk|bed)s?)\s*$"
    )
    .captures(s)?;
    let what = clean(&found[1]);
    let place = if found[2].starts_with("in") {
        clean(&found[3])
    } else {
        clean(&format!("{} {}", &found[2], &found[3]))
    };
    let summary = format!("\"{what}\": {place}");
    Some(Proposal::new(
        "item",
        [("title", cap(&what).into()), ("place", place.into())],
        summary,
    ))
}

fn item(s: &str) -> Option<Proposal> {
    let place = re!(
        r"^\s*(?:maine |mera |meri |mere )?(.+?) (.+?) (?:me|mein|mai|main|pe|par|in|on|under|ke andar|ke neeche|ke niche|ke upar)\s+(?:rakh|rakha|rakhi|rakhe|rakhaa|kept|placed|hai)"
    );
    if let Some(found) = place.captures(s) {
        let (what, place) = (clean(&found[1]), clean(&found[2]));
        let summary = format!("\"{what}\" is in {place}");
        return Some(Proposal::new(
            "item",
            [("title", cap(&what).into()), ("place", place.into())],
            summary,
        ));
    }
    if !re!(r"\b(rakha|rakhi|rakhe|kept|placed)\b").is_match(s) {
        return None;
    }
    let other = re!(r"\b(rakha|rakhi|rakhe|kept|placed|hai|maine)\b");
    let what = clean(&other.replace_all(s, " "));
    Some(Proposal::new(
        "item",
        [("title", cap(&what).into()), ("place", "".into())],
        "Where is it".into(),
    ))
}
