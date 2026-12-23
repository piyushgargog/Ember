//! The Rust parser reads every sentence in `fixtures/parse.json` exactly as the web app does. The file is written by
//! `app/src/lib/parseParity.test.ts`; `EMBER_PARITY_FILE` points this test at another one made the same way.
use ember_core::{
    Record,
    every::{Every, every_label, every_slots, parse_every, with_window},
    json,
    parse::{self, Proposal},
};
use jiff::tz::TimeZone;
use serde_json::{Value, json as value};

/// Sentences the two are known to read differently, with why. None so far.
const KNOWN: &[(&str, &str)] = &[];

fn fixture() -> Value {
    let path = std::env::var("EMBER_PARITY_FILE").unwrap_or_else(|_| {
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/parse.json").into()
    });
    json::parse(&std::fs::read(path).unwrap()).unwrap()
}

fn shown(proposal: &Proposal) -> Value {
    value!({ "type": proposal.kind, "fields": proposal.fields, "summary": proposal.summary })
}

/// JavaScript and Rust may write one very large number as a float and as an integer.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => {
            a == b || (a.is_f64() || b.is_f64()) && a.as_f64() == b.as_f64()
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| same(a, b)))
        }
        _ => a == b,
    }
}

#[derive(Default)]
struct Checked {
    total: usize,
    wrong: Vec<String>,
}

impl Checked {
    fn check(&mut self, what: impl FnOnce() -> String, got: Value, want: &Value) {
        self.total += 1;
        // The same text as JavaScript sends it: a half emoji reads as U+FFFD on both sides.
        if !same(&got, want) {
            self.wrong
                .push(format!("{}\n  web:  {want}\n  rust: {got}", what()));
        }
    }
}

#[test]
fn reads_every_sentence_as_the_web_app_does() {
    let file = fixture();
    let zone = TimeZone::get(file["zone"].as_str().unwrap()).unwrap();
    let list = |key: &str| file[key].as_array().cloned().unwrap_or_default();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let ms = |value: &Value| value.as_i64().unwrap();
    let mut checked = Checked::default();

    for case in list("cases") {
        let (name, sentence) = (text(&case[0]), text(&case[1]));
        if KNOWN.iter().any(|(known, _)| *known == sentence) {
            continue;
        }
        let proposal = parse::parse_quick(&sentence, ms(&file["nows"][&name]), &zone);
        let got = value!([
            shown(&proposal),
            parse::is_reminder_request(&sentence),
            parse::guess_category(&sentence)
        ]);
        let want = value!([case[2], case[3], case[4]]);
        checked.check(|| format!("{name} {sentence:?}"), got, &want);
    }
    for case in list("locked") {
        let sentence = text(&case[2]);
        let proposal = parse::locked_note(&sentence, ms(&case[0]), ms(&case[1]), &zone);
        checked.check(
            || format!("locked {sentence:?}"),
            shown(&proposal),
            &case[3],
        );
    }
    for case in list("every") {
        let sentence = text(&case[0]);
        let got = match parse_every(&sentence) {
            Some((every, rest)) => value!([
                { "every": every, "rest": rest },
                every_label(&every),
                every_label(&with_window(&every))
            ]),
            None => value!([null, null, null]),
        };
        let want = value!([case[1], case[2], case[3]]);
        checked.check(|| format!("every {sentence:?}"), got, &want);
    }
    for case in list("slots") {
        let every: Every = serde_json::from_value(case[0].clone()).unwrap();
        let start = ms(&case[1]);
        let got = value!([
            every_slots(&every, start, start + 2 * 86_400_000, 150, &zone),
            every_label(&every),
            with_window(&every)
        ]);
        let want = value!([case[2], case[3], case[4]]);
        checked.check(|| format!("slots {}", case[0]), got, &want);
    }
    for case in list("blanks") {
        let fields: Record = case[1].as_object().cloned().unwrap();
        let now = ms(&file["nows"]["morning"]);
        let mut record = parse::blank(case[0].as_str().unwrap(), fields, now).unwrap();
        assert_eq!(record["id"].as_str().map(str::len), Some(24));
        let mut want = case[2].clone();
        record.shift_remove("id");
        want.as_object_mut().unwrap().shift_remove("id");
        checked.check(|| format!("blank {}", case[0]), record.into(), &want);
    }
    for case in list("labels") {
        let got = value!([
            parse::fmt_when(ms(&case[0]), &zone),
            parse::fmt_day(ms(&case[0]), &zone)
        ]);
        let want = value!([case[1], case[2]]);
        checked.check(|| format!("labels {}", case[0]), got, &want);
    }

    let wrong = checked.wrong.len();
    assert!(
        wrong == 0,
        "{}\n{wrong} of {} differ",
        checked.wrong.join("\n"),
        checked.total
    );
    println!("{} readings match", checked.total);
    assert!(checked.total > 1000 || std::env::var_os("EMBER_PARITY_FILE").is_some());
}

/// Half-typed, very long and arbitrary text: the parser runs on every keystroke and must never panic.
#[test]
fn no_text_makes_it_panic() {
    const PIECES: &[&str] = &[
        "kal",
        " ",
        " ",
        " ",
        "5",
        "00",
        "99999999999999999999",
        ":",
        ".",
        "/",
        "-",
        ",",
        "+",
        "₹",
        "rs",
        "k",
        "baje",
        "pm",
        "a",
        "har",
        "ghante",
        "se",
        "tak",
        "ko",
        "udhaar",
        "bill",
        "note",
        "likho",
        "rakha",
        "me",
        "in",
        "days",
        "weeks",
        "months",
        "years",
        "hours",
        "next",
        "last",
        "this",
        "end of",
        "month",
        "march",
        "jan",
        "friday",
        "noon",
        "midnight",
        "ist",
        "after",
        "before",
        "from",
        "to",
        "at",
        "st",
        "th",
        "dawai",
        "birthday",
        "😀",
        "क",
        "ो",
        "\n",
        "\t",
        "\u{feff}",
        "İ",
        "ß",
        "ſ",
        "𐐨",
        "\"",
        "(",
        ")",
        "\\",
        "*",
        "\u{0}",
        "half",
        "an",
    ];
    let zones = ["Asia/Kolkata", "America/Santiago", "Pacific/Apia", "UTC"]
        .map(|name| TimeZone::get(name).unwrap());
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut next = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % bound as u64) as usize
    };
    for round in 0..4000 {
        let pieces = if round % 200 == 0 { 600 } else { next(14) };
        let mut text = String::new();
        for _ in 0..pieces {
            match next(12) {
                0 => text.extend(char::from_u32(next(0x11_0000) as u32)),
                1 => text.push_str(&next(100_000).to_string()),
                _ => text.push_str(PIECES[next(PIECES.len())]),
            }
        }
        let zone = &zones[next(zones.len())];
        let now = [
            0,
            1_797_000_000_000,
            -6_000_000_000_000,
            i64::MAX / 2,
            i64::MIN / 2,
        ][next(5)];
        let now = if round % 3 == 0 {
            now
        } else {
            1_797_000_000_000
        };
        let proposal = parse::parse_quick(&text, now, zone);
        parse::locked_note(&text, now, now, zone);
        parse::explicit_note(&text);
        if let Some((every, _)) = parse_every(&text) {
            every_slots(&every, now, now.saturating_add(86_400_000), 150, zone);
        }
        assert!(!proposal.kind.is_empty(), "{text:?}");
    }
}
