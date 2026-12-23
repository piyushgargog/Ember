//! Replays what the web app did (`app/src/lib/remindersParity.test.ts`) and compares every output.
use std::collections::HashSet;

use ember_core::{
    MemoryStore, Record, Vault, actions, agenda, every_slots, expiry, format, now_ms,
    password_health, reminders, search, subscriptions, today, udhaar,
};
use jiff::tz::TimeZone;
use serde_json::{Value, json};
use zeroize::Zeroizing;

#[derive(Default)]
struct Report {
    checked: usize,
    wrong: Vec<String>,
}

impl Report {
    fn check(&mut self, what: impl Fn() -> String, got: &Value, want: &Value) {
        self.checked += 1;
        // Compared as text, so that the order of a record's fields counts too.
        let (got, want) = (got.to_string(), want.to_string());
        if got != want {
            self.wrong
                .push(format!("{}\n  rust: {got}\n  web:  {want}", what()));
        }
    }
}

fn list(value: &Value) -> &[Value] {
    value.as_array().expect("a list")
}

fn int(value: &Value) -> i64 {
    value.as_i64().expect("a whole number")
}

fn text(value: &Value) -> &str {
    value.as_str().expect("text")
}

fn object(value: &Value) -> &Record {
    value.as_object().expect("an object")
}

/// A number as JSON.stringify writes it.
fn number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 9e18 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn id(record: &Record) -> Value {
    record["id"].clone()
}

fn vault_with(records: &[Record]) -> Vault {
    let mut vault = Vault::new(Box::new(MemoryStore::default())).unwrap();
    vault.unlock(Zeroizing::new([7; 32])).unwrap();
    for record in records {
        vault.save(record.clone()).unwrap();
    }
    vault
}

/// The record in the vault, with the `updatedAt` it had before: the web side of the fixtures does not set it.
fn read_back(vault: &Vault, before: &Record) -> Record {
    let mut record = (*vault.records().unwrap()[before["id"].as_str().unwrap()]).clone();
    record["updatedAt"] = before["updatedAt"].clone();
    record
}

/// `complete_task` reads the real clock, so the two times it sets are checked apart from the rest.
fn check_complete(
    report: &mut Report,
    what: &dyn Fn() -> String,
    before: &Record,
    want: &Value,
    now: i64,
    zone: &TimeZone,
    complete: impl FnOnce(&mut Vault),
) {
    let mut vault = vault_with(std::slice::from_ref(before));
    let started = now_ms();
    complete(&mut vault);
    let ended = now_ms();
    let mut got = read_back(&vault, before);
    let mut want = object(want).clone();
    let repeat = before.get("repeat").and_then(Value::as_str);
    let due = before.get("due").and_then(Value::as_i64).unwrap_or(0);
    if let Some(repeat) = repeat.filter(|repeat| *repeat != "none" && due != 0) {
        let anchor = before.get("anchorDay").and_then(Value::as_i64);
        let anchor = anchor.unwrap_or_else(|| i64::from(today::local(due, zone).day()));
        let next = |after| today::next_occurrence(due, repeat, after, Some(anchor), zone);
        report.check(
            || format!("{}: next due", what()),
            &json!(next(now)),
            &want["due"],
        );
        let real = got["due"].as_i64().unwrap();
        assert!(real == next(started) || real == next(ended), "{}", what());
        got["due"] = want["due"].clone();
    } else {
        let done = got["doneAt"].as_i64().unwrap();
        assert!((started..=ended).contains(&done), "{}", what());
        got["doneAt"] = want["doneAt"].clone();
    }
    // A field the web app set to `undefined` is simply absent.
    want.retain(|_, value| !value.is_null());
    report.check(what, &Value::Object(got), &Value::Object(want));
}

fn alert_value(alert: &reminders::Alert) -> Value {
    serde_json::to_value(alert).unwrap()
}

fn alert_from(value: &Value) -> reminders::Alert {
    serde_json::from_value(value.clone()).unwrap()
}

fn keys<'a>(alerts: impl IntoIterator<Item = &'a reminders::Alert>) -> Value {
    alerts
        .into_iter()
        .map(|alert| json!([alert.key, alert.at]))
        .collect()
}

fn guesses(found: Vec<subscriptions::SubscriptionGuess>) -> Value {
    found
        .into_iter()
        .map(|s| {
            json!({ "key": s.key, "title": s.title, "amount": number(s.amount), "lastAt": s.last_at,
                "months": s.months })
        })
        .collect()
}

fn replay_set(report: &mut Report, set: &Value, zone: &TimeZone) {
    let name = text(&set["name"]);
    let now = int(&set["now"]);
    let records: Vec<Record> = list(&set["records"])
        .iter()
        .map(|record| object(record).clone())
        .collect();
    let find = |id: &Value| records.iter().find(|record| record["id"] == *id).unwrap();
    let label = |part: &str| {
        let part = part.to_owned();
        move || format!("{name}: {part}")
    };

    let alerts = reminders::alerts_for(&records, int(&set["from"]), int(&set["to"]), zone);
    let want: Vec<_> = list(&set["alerts"]).iter().map(alert_from).collect();
    report.check(
        label("alerts"),
        &alerts.iter().map(alert_value).collect(),
        &want.iter().map(alert_value).collect(),
    );
    let due = reminders::due_now(&records, now, zone);
    report.check(label("due now"), &keys(&due), &set["due"]);
    let incoming: HashSet<String> = list(&set["synced"][0])
        .iter()
        .map(|id| text(id).to_owned())
        .collect();
    let late = reminders::newly_synced_due_tasks(&alerts, &incoming, now);
    report.check(label("newly synced"), &keys(late), &set["synced"][1]);

    let expiring = expiry::expiring_soon(&records, now, zone);
    report.check(
        label("expiring soon"),
        &expiring.into_iter().map(id).collect(),
        &set["expiring"],
    );
    let expiry_alerts = expiry::expiry_alerts_for(&records)
        .into_iter()
        .map(|record| {
            let expires = record["expires"].as_i64().unwrap();
            json!([
                record["id"],
                expiry::expiry_reminder_at(record, zone),
                expiry::expires_in(expires, now, zone)
            ])
        })
        .collect();
    report.check(label("expiry alerts"), &expiry_alerts, &set["expiryAlerts"]);

    let owed: Vec<&Record> = records.iter().filter(|r| udhaar::is_udhaar(r)).collect();
    let open = owed
        .iter()
        .map(|record| {
            let left = number(udhaar::remaining(record));
            json!([record["id"], left, udhaar::udhaar_due_at(record, zone)])
        })
        .collect();
    report.check(label("udhaar"), &open, &set["udhaar"]);
    let balances = udhaar::balances(&records)
        .into_iter()
        .map(|b| {
            let entries: Vec<Value> = b.entries.into_iter().map(id).collect();
            json!([b.person, number(b.owes_you), number(b.you_owe), entries])
        })
        .collect();
    report.check(label("balances"), &balances, &set["balances"]);
    for case in list(&set["repay"]) {
        let said = text(&case[0]);
        let plan = udhaar::plan_repayment(said, &records).map(|plan| {
            let entries: Vec<Value> = plan.entries.into_iter().map(id).collect();
            json!([
                plan.person,
                plan.kind,
                number(plan.amount),
                number(plan.open),
                entries
            ])
        });
        report.check(label(&format!("repay {said:?}")), &json!(plan), &case[1]);
    }
    for case in list(&set["applied"]) {
        let amount = case[0].as_f64().unwrap();
        let changed = udhaar::apply_repayment(&owed, amount, now);
        report.check(
            label(&format!("apply {amount}")),
            &changed.into_iter().map(Value::Object).collect(),
            &case[1],
        );
    }

    let want = &set["agenda"];
    let (year, month) = (int(&want[0]) as i16, int(&want[1]) as i8);
    let days = agenda::month_agenda(&records, year, month, zone)
        .into_iter()
        .map(|(day, items)| {
            let items: Vec<Value> = items
                .into_iter()
                .map(|item| {
                    let kind = format!("{:?}", item.kind).to_lowercase();
                    json!([item.record["id"], kind, item.at, item.label, item.done])
                })
                .collect();
            json!([day, items])
        })
        .collect();
    report.check(label("agenda"), &days, &want[2]);

    let skip = subscriptions::bill_keys(&records);
    let mut bill_keys: Vec<&String> = skip.iter().collect();
    bill_keys.sort();
    report.check(label("bill keys"), &json!(bill_keys), &set["billKeys"]);
    let subs = guesses(subscriptions::find_subscriptions(
        &records, &skip, now, zone,
    ));
    report.check(label("subscriptions"), &subs, &set["subs"]);
    for case in list(&set["search"]) {
        let query = text(&case[0]);
        let hits = search::search_records(&records, query, int(&case[2]) as usize);
        report.check(
            label(&format!("search {query:?}")),
            &hits.into_iter().map(id).collect(),
            &case[1],
        );
    }
    let items = records.iter().filter(|r| r["type"] == "vault");
    let issues = password_health::password_issues(items)
        .into_iter()
        .map(|(id, found)| {
            let found: Vec<&str> = found.into_iter().map(|issue| issue.label()).collect();
            json!([id, found])
        })
        .collect();
    report.check(label("passwords"), &issues, &set["passwords"]);

    for case in list(&set["changes"]) {
        let (op, record, arg, want) = (text(&case[0]), find(&case[1]), &case[2], &case[3]);
        let what = || format!("{name}: {op} {}", record["id"]);
        let key = record["id"].as_str().unwrap();
        if op == "complete" {
            report.check(what, &json!(actions::done_label(record)), &case[4]);
            check_complete(report, &what, record, want, now, zone, |vault| {
                vault.complete_task(key, zone).unwrap()
            });
            continue;
        }
        if op == "payUndo" {
            report.check(what, &json!(actions::PAID_LABEL), &case[4]);
        }
        let mut vault = vault_with(std::slice::from_ref(record));
        match op {
            "snooze" => vault.snooze(key, int(arg), now),
            "pay" | "payUndo" => vault.pay_bill(key, arg.as_f64(), now, zone),
            "ack" => vault.ack_date(key, now, zone),
            "take" => vault.take_med(key, text(arg), now),
            other => panic!("unknown change {other}"),
        }
        .unwrap();
        report.check(what, &Value::Object(read_back(&vault, record)), want);
    }

    for case in list(&set["acts"]) {
        let alert = alert_from(&case[0]);
        let action = match text(&case[1]) {
            "done" => reminders::Action::Done,
            "snooze15" => reminders::Action::Snooze15,
            "snooze60" => reminders::Action::Snooze60,
            "stop" => reminders::Action::Stop,
            other => panic!("unknown action {other}"),
        };
        let want = &case[2];
        let record = find(&json!(alert.rec_id));
        let what = || format!("{name}: {action:?} on {}", alert.key);
        let run = |vault: &mut Vault| reminders::act(vault, &alert, action, now, zone).unwrap();
        if reminders::outcome(record, &alert, action, now, zone) == reminders::Outcome::Complete {
            check_complete(report, &what, record, want, now, zone, run);
            continue;
        }
        let mut vault = vault_with(std::slice::from_ref(record));
        let stamp = |vault: &Vault| vault.records().unwrap()[&alert.rec_id]["updatedAt"].clone();
        let untouched = stamp(&vault);
        run(&mut vault);
        let changed = read_back(&vault, record);
        let got = if stamp(&vault) != untouched {
            Value::Object(changed)
        } else {
            Value::Null
        };
        report.check(what, &got, want);
    }
}

fn replay_single(report: &mut Report, pure: &Value, zone: &TimeZone) {
    for case in list(&pure["subscriptions"]) {
        let records: Vec<Record> = list(&case[0]).iter().map(|r| object(r).clone()).collect();
        let found =
            subscriptions::find_subscriptions(&records, &HashSet::new(), int(&case[1]), zone);
        report.check(
            || format!("subscriptions {case}"),
            &guesses(found),
            &case[2],
        );
    }
    for case in list(&pure["money"]) {
        let n = case[0].as_f64().unwrap_or_else(|| match text(&case[0]) {
            "NaN" => f64::NAN,
            "Infinity" => f64::INFINITY,
            other => panic!("unknown number {other}"),
        });
        report.check(|| format!("money {n}"), &json!(format::money(n)), &case[1]);
    }
    for case in list(&pure["weak"]) {
        let password = text(&case[0]);
        let got = password_health::weak_password(password);
        report.check(|| format!("weak {password:?}"), &json!(got), &case[1]);
    }
    for case in list(&pure["merchants"]) {
        let title = text(&case[0]);
        let got = subscriptions::merchant_key(title);
        report.check(|| format!("merchant {title:?}"), &json!(got), &case[1]);
    }
    // `dateOccurrence` is private; acknowledging a date records exactly what it returns.
    for case in list(&pure["occurrences"]) {
        let record = object(&json!({ "date": case[0], "yearly": case[1] })).clone();
        let acked = actions::date_acked(&record, int(&case[2]), zone);
        report.check(
            || format!("occurrence {case}"),
            &acked["ackedFor"],
            &case[3],
        );
    }
    for case in list(&pure["next"]) {
        let got = today::next_occurrence(
            int(&case[0]),
            text(&case[1]),
            int(&case[2]),
            case[3].as_i64(),
            zone,
        );
        report.check(|| format!("next {case}"), &json!(got), &case[4]);
    }
    for case in list(&pure["slots"]) {
        let every = object(&case[0]);
        let got = every_slots::every_slots(
            every,
            int(&case[1]),
            int(&case[2]),
            int(&case[3]) as usize,
            zone,
        );
        let window = every_slots::with_window(every);
        let what = || format!("slots {}", case[0]);
        report.check(what, &json!(got), &case[4]);
        report.check(what, &json!(every_slots::every_label(every)), &case[5]);
        report.check(what, &json!(every_slots::every_label(&window)), &case[6]);
        report.check(what, &Value::Object(window), &case[7]);
    }
    for case in list(&pure["expiry"]) {
        let got = expiry::expires_in(int(&case[0]), int(&case[1]), zone);
        report.check(|| format!("expires in {case}"), &json!(got), &case[2]);
    }
}

#[test]
fn the_web_app_and_the_core_agree() {
    let fixtures: Value =
        serde_json::from_str(include_str!("fixtures/reminders.json")).expect("readable fixtures");
    let mut report = Report::default();
    let mut sets = 0;
    for group in list(&fixtures["zones"]) {
        let zone = TimeZone::get(text(&group[0])).unwrap();
        for set in list(&group[1]) {
            replay_set(&mut report, set, &zone);
            sets += 1;
        }
    }
    let home = TimeZone::get("Asia/Kolkata").unwrap();
    replay_single(&mut report, &fixtures["pure"], &home);
    println!(
        "{} of {} outputs match, over {sets} record sets",
        report.checked - report.wrong.len(),
        report.checked
    );
    assert!(sets > 200);
    assert!(
        report.wrong.is_empty(),
        "{} of {} outputs differ:\n{}",
        report.wrong.len(),
        report.checked,
        report.wrong.join("\n")
    );
}
