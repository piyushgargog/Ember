//! Replays `fixtures/ai.json`, written by `app/src/ai/agentParity.test.ts` from the web app's own assistant, with the
//! model and the parser scripted.
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, VecDeque},
};

use ember_core::{
    Error, MemoryStore, Record, Vault,
    ai::{
        self, ChatMessage, Env, Model, Proposal, Reply, Request,
        agent::{self, AGENT_SCHEMA, Look, PlannedChange, Refs, Step},
        app_actions::{self, Setting, SettingKey},
        assistant, facts, fields, hinglish, model, proactive,
        task_commands::TaskChange,
    },
};
use jiff::tz::TimeZone;
use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

#[derive(Default)]
struct Report {
    checked: BTreeMap<&'static str, (usize, usize)>,
    wrong: Vec<String>,
}

/// Whole numbers written one way, as JavaScript writes them.
fn plain(value: &Value) -> Value {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 9e15 => json!(f as i64),
            _ => value.clone(),
        },
        Value::Array(list) => list.iter().map(plain).collect(),
        Value::Object(object) => object
            .iter()
            .map(|(k, v)| (k.clone(), plain(v)))
            .collect::<Map<_, _>>()
            .into(),
        _ => value.clone(),
    }
}

impl Report {
    fn check(&mut self, kind: &'static str, what: impl Fn() -> String, got: &Value, want: &Value) {
        let count = self.checked.entry(kind).or_default();
        count.1 += 1;
        // Compared as text, so that the order of a record's fields counts too.
        let (got, want) = (plain(got).to_string(), plain(want).to_string());
        if got == want {
            count.0 += 1;
            return;
        }
        let at = got
            .chars()
            .zip(want.chars())
            .take_while(|(a, b)| a == b)
            .count();
        let part =
            |text: &str| -> String { text.chars().skip(at.saturating_sub(60)).take(200).collect() };
        self.wrong.push(format!(
            "{kind} {}\n  got  {}\n  want {}",
            what(),
            part(&got),
            part(&want)
        ));
    }
}

/// The same value with every object's keys in order: for new things, where the order carries nothing.
fn unordered(value: &Value) -> Value {
    match value {
        Value::Array(list) => list.iter().map(unordered).collect(),
        Value::Object(object) => {
            let sorted: BTreeMap<&String, Value> =
                object.iter().map(|(k, v)| (k, unordered(v))).collect();
            let pairs = sorted.into_iter().map(|(k, v)| (k.clone(), v));
            pairs.collect::<Map<_, _>>().into()
        }
        _ => value.clone(),
    }
}

/// Puts the parts whose key order only follows how JavaScript happened to build them into one order.
fn settled_reply(reply: &Value) -> Value {
    let mut reply = reply.clone();
    if let Some(proposals) = reply.get_mut("proposals") {
        *proposals = unordered(proposals);
    }
    if let Some(action) = reply.pointer_mut("/recordPlan/action") {
        *action = unordered(action);
    }
    reply
}

fn settled_saved(carry: &Value) -> Value {
    let mut carry = carry.clone();
    for record in carry["saved"].as_array_mut().into_iter().flatten() {
        if record["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("new"))
        {
            *record = unordered(record);
        }
    }
    carry
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn object(value: &Value) -> Record {
    value.as_object().cloned().unwrap_or_default()
}

struct Lines(Vec<String>);

impl Lines {
    fn text(&self, packed: &Value) -> String {
        let lines = list(packed)
            .iter()
            .map(|at| self.0[at.as_u64().unwrap() as usize].as_str());
        lines.collect::<Vec<_>>().join("\n")
    }

    fn calls(&self, calls: &Value) -> Value {
        list(calls)
            .iter()
            .map(|c| json!([self.text(&c[0]), self.text(&c[1]), c[2], c[3]]))
            .collect()
    }
}

#[derive(Default)]
struct Script {
    answers: RefCell<VecDeque<Value>>,
    calls: RefCell<Vec<Value>>,
}

impl Script {
    fn load(&self, answers: &Value) {
        *self.answers.borrow_mut() = list(answers).iter().cloned().collect();
        self.calls.borrow_mut().clear();
    }

    fn calls(&self) -> Value {
        std::mem::take(&mut *self.calls.borrow_mut()).into()
    }
}

impl Model for Script {
    fn generate(&self, request: Request<'_>) -> ember_core::Result<String> {
        if let Some(schema) = request.schema {
            assert_eq!(schema.to_string(), AGENT_SCHEMA.to_string());
            assert_eq!((request.temperature, request.top_k), (0.1, 1));
        }
        self.calls.borrow_mut().push(json!([
            request.system,
            request.messages[0].text,
            request.max_tokens,
            request.schema.is_some()
        ]));
        match self.answers.borrow_mut().pop_front() {
            Some(Value::String(answer)) => Ok(answer),
            Some(Value::Object(_)) => Err(Error::invalid("engine")),
            _ => Ok(String::new()),
        }
    }
}

/// The parser answers what the web app's parser answered for the same text.
#[derive(Default)]
struct Parses {
    known: RefCell<HashMap<String, Proposal>>,
    missing: RefCell<Vec<String>>,
}

impl Parses {
    fn load(&self, parses: &Value) {
        let known = list(parses).iter().map(|pair| {
            let proposal = serde_json::from_value(pair[1].clone()).unwrap();
            (text(&pair[0]).to_owned(), proposal)
        });
        *self.known.borrow_mut() = known.collect();
    }

    fn parse(&self, input: &str) -> Proposal {
        let found = self.known.borrow().get(input).cloned();
        found.unwrap_or_else(|| {
            self.missing.borrow_mut().push(input.to_owned());
            Proposal {
                kind: "task".into(),
                fields: Record::new(),
                summary: "not recorded".into(),
            }
        })
    }
}

fn vault_of(records: &[Record]) -> Vault {
    let mut vault = Vault::new(Box::new(MemoryStore::default())).unwrap();
    vault.unlock(Zeroizing::new([7; 32])).unwrap();
    for record in records {
        vault.save(record.clone()).unwrap();
    }
    vault
}

/// The plan was made from the records as written here; the vault stamped its own `updatedAt` on saving them.
fn stamp(vault: &Vault, record: &mut Record) {
    let id = record["id"].as_str().unwrap().to_owned();
    if let Some(saved) = vault.records().unwrap().get(&id) {
        record["updatedAt"] = saved["updatedAt"].clone();
    }
}

fn stamp_reply(vault: &Vault, reply: &mut Reply) {
    let stamp = |record: &mut Record| stamp(vault, record);
    if let Some(plan) = &mut reply.task_plan {
        plan.choices.iter_mut().for_each(stamp);
    }
    if let Some(plan) = &mut reply.record_plan {
        plan.matches.iter_mut().for_each(stamp);
    }
    if let Some(plan) = &mut reply.repay_plan {
        plan.entries.iter_mut().for_each(stamp);
    }
    if let Some(plan) = &mut reply.agent_plan {
        plan.changes.iter_mut().for_each(|c| stamp(&mut c.record));
    }
}

fn bare(record: &Record) -> Record {
    let mut record = record.clone();
    record.shift_remove("updatedAt");
    record
}

/// Records that are not as they were, without `updatedAt`, new ones named in the order they were saved.
fn changed(vault: &Vault, before: &[Record], new_ids: &[String]) -> Vec<Record> {
    let old: HashMap<&str, Record> = before
        .iter()
        .map(|r| (r["id"].as_str().unwrap(), bare(r)))
        .collect();
    let mut out: Vec<Record> = Vec::new();
    for (id, record) in vault.records().unwrap() {
        let mut record = bare(record);
        if old
            .get(id.as_str())
            .map(|r| Value::from(r.clone()).to_string())
            == Some(Value::from(record.clone()).to_string())
        {
            continue;
        }
        if let Some(at) = new_ids.iter().position(|new| new == id) {
            record["id"] = format!("new{at}").into();
        }
        out.push(record);
    }
    out.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    out
}

fn ids(records: &[Record]) -> Vec<Value> {
    records.iter().map(|r| r["id"].clone()).collect()
}

fn step_json(step: &Step) -> Value {
    let mut out = object(&json!({ "do": step.action, "ref": step.target }));
    let parts = [
        ("when", &step.when),
        ("value", &step.value),
        ("field", &step.field),
    ];
    for (key, value) in parts {
        if let Some(value) = value {
            out.insert(key.into(), value.clone().into());
        }
    }
    out.into()
}

fn change_json(change: &PlannedChange) -> Value {
    let mut out = object(&json!({
        "step": step_json(&change.step),
        "id": change.record["id"],
        "label": change.label,
    }));
    if let Some(due) = change.due {
        out.insert("due".into(), due.into());
    }
    if let Some(patch) = &change.patch {
        out.insert("patch".into(), patch.clone().into());
    }
    out.into()
}

fn settings_json(settings: &[Setting]) -> Value {
    settings
        .iter()
        .map(|x| json!({ "key": x.key.name(), "value": x.value }))
        .collect()
}

fn reply_json(reply: &Reply) -> Value {
    let mut out = object(&json!({ "text": reply.text, "usedModel": reply.used_model }));
    if reply.empty {
        out.insert("empty".into(), true.into());
    }
    out.insert("proposals".into(), json!(reply.proposals));
    if let Some(plan) = &reply.task_plan {
        let change = match plan.change {
            TaskChange::Complete => json!({ "kind": "complete" }),
            TaskChange::Reschedule { due } => json!({ "kind": "reschedule", "due": due }),
        };
        let choices = ids(&plan.choices);
        out.insert(
            "taskPlan".into(),
            json!({ "change": change, "choices": choices }),
        );
    }
    if let Some(plan) = &reply.record_plan {
        let value =
            json!({ "action": plan.action, "matches": ids(&plan.matches), "total": plan.total });
        out.insert("recordPlan".into(), value);
    }
    if let Some(plan) = &reply.repay_plan {
        let value = json!({ "person": plan.person, "kind": plan.kind, "amount": plan.amount, "open": plan.open, "entries": ids(&plan.entries) });
        out.insert("repayPlan".into(), value);
    }
    if let Some(plan) = &reply.agent_plan {
        let changes: Vec<Value> = plan.changes.iter().map(change_json).collect();
        let value = json!({ "changes": changes, "skipped": plan.skipped });
        out.insert("agentPlan".into(), value);
    }
    if !reply.runs.is_empty() {
        let runs: Vec<&str> = reply.runs.iter().map(|run| run.name()).collect();
        out.insert("runs".into(), json!(runs));
    }
    if !reply.settings.is_empty() {
        out.insert("settings".into(), settings_json(&reply.settings));
    }
    out.into()
}

const SETTINGS: [&str; 6] = [
    "gemmaPaid",
    "lastNudge",
    "nightTime",
    "morningTime",
    "monthlyBudget",
    "phoneBackup",
];

/// The settings the assistant touches, in a fixed order.
fn settings_of(settings: &Value) -> Value {
    SETTINGS
        .iter()
        .filter_map(|key| Some(((*key).to_owned(), settings.get(key)?.clone())))
        .collect::<Map<_, _>>()
        .into()
}

fn carried(records: &[Record], reply: &Reply, env: &Env) -> Value {
    let mut vault = vault_of(records);
    let mut patch = Record::new();
    patch.insert("nightTime".into(), "21:30".into());
    vault.update_settings(patch).unwrap();
    let mut reply = reply.clone();
    stamp_reply(&vault, &mut reply);
    let done = match ai::carry_out(&mut vault, &reply, env) {
        Ok(done) => done,
        Err(_) => return json!({ "error": true, "saved": changed(&vault, records, &[]) }),
    };
    let saved = changed(&vault, records, &done.saved);
    let settings = settings_of(&vault.settings().unwrap().clone().into());
    vault.undo(done.undo).unwrap();
    let undone: Vec<Value> = changed(&vault, records, &done.saved)
        .iter()
        .map(|r| json!([r["id"], r.contains_key("deletedAt")]))
        .collect();
    json!({
        "saved": saved,
        "labels": done.labels,
        "notes": done.notes,
        "settings": settings,
        "smsAuto": done.sms_auto.unwrap_or(true),
        "undone": undone,
    })
}

fn expected_carry(want: &Value) -> Value {
    let mut want = object(want);
    if let Some(settings) = want.get("settings").map(settings_of) {
        want["settings"] = settings;
    }
    want.into()
}

#[test]
fn the_assistant_behaves_like_the_web_app() {
    let fixture: Value = ember_core::json::parse(include_bytes!("fixtures/ai.json")).unwrap();
    let zone = TimeZone::get("Asia/Kolkata").unwrap();
    let lines = Lines(
        list(&fixture["lines"])
            .iter()
            .map(|l| text(l).to_owned())
            .collect(),
    );
    let vaults: Vec<(i64, Vec<Record>)> = list(&fixture["vaults"])
        .iter()
        .map(|v| {
            let records = list(&v["records"]).iter().map(object).collect();
            (v["now"].as_i64().unwrap(), records)
        })
        .collect();
    let parses = Parses::default();
    let parser = |input: &str, _: i64, _: &TimeZone| parses.parse(input);
    let script = Script::default();
    let env_at = |now: i64| Env {
        now,
        zone: &zone,
        parse: &parser,
    };
    let mut report = Report::default();
    report.check("schema", String::new, &AGENT_SCHEMA, &fixture["schema"]);

    for case in list(&fixture["ask"]) {
        let (now, records) = &vaults[case["v"].as_u64().unwrap() as usize];
        let env = env_at(*now);
        let refs: Vec<&Record> = records.iter().collect();
        let input = text(&case["input"]);
        let history: Vec<ChatMessage> = list(&case["history"])
            .iter()
            .map(|m| ChatMessage {
                from_user: m["role"] == "user",
                text: text(&m["text"]).to_owned(),
            })
            .collect();
        parses.load(&case["parses"]);
        script.load(&case["replies"]);
        let what = || format!("v{} {input:?} {}", case["v"], case["replies"]);
        if case["error"] == true {
            continue;
        }
        let first = case["first"] == true;
        let reply = ai::ask(input, &refs, &history, first, &script, &env);
        report.check(
            "prompt",
            what,
            &script.calls(),
            &lines.calls(&case["calls"]),
        );
        let want = settled_reply(&case["reply"]);
        report.check("reply", what, &settled_reply(&reply_json(&reply)), &want);
        if let Some(want) = case.get("carry") {
            let got = carried(records, &reply, &env);
            let want = settled_saved(&expected_carry(want));
            report.check("carry", what, &settled_saved(&got), &want);
        }
        if let Some(second) = case.get("second") {
            script.load(&second["replies"]);
            let got = ai::second_opinion(input, &refs, &history, &reply, &script, &env);
            let what = || format!("{} second {}", what(), second["replies"]);
            report.check(
                "second prompt",
                what,
                &script.calls(),
                &lines.calls(&second["calls"]),
            );
            let got = got.as_ref().map_or(Value::Null, reply_json);
            let want = settled_reply(&second["reply"]);
            report.check("second reply", what, &settled_reply(&got), &want);
        }
    }

    for case in list(&fixture["turns"]) {
        let out = text(&case[0]);
        let got = agent::parse_agent_turn(out).map_or(Value::Null, |turn| {
            if let Some(look) = &turn.look {
                let mut inner = Record::new();
                let parts = [
                    ("kind", look.kind),
                    ("when", look.when),
                    ("query", look.query.as_deref()),
                ];
                for (key, value) in parts {
                    if let Some(value) = value {
                        inner.insert(key.into(), value.into());
                    }
                }
                return json!({ "look": inner });
            }
            let change: Vec<Value> = turn.change.iter().map(step_json).collect();
            let mut o = object(&json!({ "reply": turn.reply, "add": turn.add, "change": change }));
            if !turn.run.is_empty() {
                let runs: Vec<&str> = turn.run.iter().map(|run| run.name()).collect();
                o.insert("run".into(), json!(runs));
            }
            if !turn.setting.is_empty() {
                o.insert("setting".into(), settings_json(&turn.setting));
            }
            o.into()
        });
        report.check("turn", || format!("{out:?}"), &got, &case[1]);
        let head: String =
            String::from_utf16_lossy(&out.encode_utf16().take(200).collect::<Vec<_>>());
        report.check(
            "brackets",
            || format!("{out:?}"),
            &agent::balance_brackets(&head).into(),
            &case[2],
        );
    }

    for case in list(&fixture["plans"]) {
        let (now, records) = &vaults[case["v"].as_u64().unwrap() as usize];
        let env = env_at(*now);
        parses.load(&case["parses"]);
        let refs_in: Vec<&Record> = records.iter().collect();
        let word = |key: &str, options: &[&'static str]| {
            let wanted = case["look"][key].as_str()?;
            options.iter().copied().find(|o| *o == wanted)
        };
        let look = Look {
            kind: word(
                "kind",
                &["task", "bill", "note", "date", "item", "expense", "med"],
            ),
            when: word(
                "when",
                &["today", "tomorrow", "week", "overdue", "open", "all"],
            ),
            query: case["look"]["query"].as_str().map(str::to_owned),
        };
        let found = agent::look_up(&refs_in, &look, &env, 12);
        let mut refs = Refs::default();
        let shown = refs.show(&found, case["brief"] == true, &env);
        let steps: Vec<Step> = list(&case["steps"])
            .iter()
            .map(|s| Step {
                action: [
                    "complete", "move", "rename", "append", "set", "trash", "settle",
                ]
                .into_iter()
                .find(|a| s["do"] == *a)
                .unwrap(),
                target: text(&s["ref"]).to_owned(),
                when: s["when"].as_str().map(str::to_owned),
                value: s["value"].as_str().map(str::to_owned),
                field: s["field"].as_str().map(str::to_owned),
            })
            .collect();
        let input = text(&case["input"]);
        let what = || {
            format!(
                "v{} {} {input:?} {}",
                case["v"], case["look"], case["steps"]
            )
        };
        report.check(
            "shown",
            what,
            &shown.into(),
            &lines.text(&case["shown"]).into(),
        );
        let mut plan = agent::plan_changes(&steps, &refs, input, &env);
        let changes: Vec<Value> = plan.changes.iter().map(change_json).collect();
        let want = json!([case["changes"], case["skipped"]]);
        report.check("plan", what, &json!([changes, plan.skipped]), &want);
        let mut vault = vault_of(records);
        plan.changes
            .iter_mut()
            .for_each(|c| stamp(&vault, &mut c.record));
        let mut done = -1;
        let undo = vault.with_undo(|vault| {
            done = agent::apply_plan(vault, &plan.changes, &env)? as i64;
            Ok(())
        });
        let saved = changed(&vault, records, &[]);
        if let Ok(undo) = undo {
            vault.undo(undo).unwrap();
        }
        let left = changed(&vault, records, &[]).len();
        report.check(
            "applied",
            what,
            &json!([done, saved, left]),
            &json!([case["done"], case["saved"], case["undone"]]),
        );
    }

    for case in list(&fixture["fields"]) {
        let (now, records) = &vaults[case[0].as_u64().unwrap() as usize];
        let env = env_at(*now);
        parses.load(&case[5]);
        let record = records.iter().find(|r| r["id"] == case[1]).unwrap();
        let got = match fields::set_field(record, text(&case[2]), text(&case[3]), &env) {
            Ok(set) => json!([set.patch, set.shown]),
            Err(why) => why.into(),
        };
        let what = || format!("{} {} {:?}", record["type"], case[2], text(&case[3]));
        report.check("field", what, &got, &case[4]);
    }

    for case in list(&fixture["rupees"]) {
        let got = fields::rupees(text(&case[0]));
        let want: f64 = text(&case[1]).parse().unwrap();
        let same = got == want || (got.is_nan() && want.is_nan());
        report.check("rupees", || case[0].to_string(), &same.into(), &true.into());
    }

    for case in list(&fixture["settings"]) {
        let setting = Setting {
            key: SettingKey::named(text(&case[0])).unwrap(),
            value: text(&case[1]).to_owned(),
        };
        let after = |text: &str, mark: &str| text.split_once(mark).unwrap().1.to_owned();
        let got = match app_actions::check_setting(&setting) {
            Ok(change) => json!({
                "value": change.value.unwrap_or(json!(0)),
                "shown": after(&change.label, "→ "),
            }),
            Err(why) => after(&why, " needs ").into(),
        };
        report.check(
            "setting",
            || format!("{} {}", case[0], case[1]),
            &got,
            &case[2],
        );
    }

    for case in list(&fixture["small"]) {
        let got = assistant::is_small_talk(text(&case[0]));
        report.check("small talk", || case[0].to_string(), &got.into(), &case[1]);
    }
    for case in list(&fixture["strip"]) {
        let got = model::strip_turn_markers(text(&case[0]));
        report.check("strip", || case[0].to_string(), &got.into(), &case[1]);
    }
    for case in list(&fixture["hinglish"]) {
        let got = hinglish::spoken_hinglish(text(&case[0]));
        report.check("hinglish", || case[0].to_string(), &got.into(), &case[1]);
    }

    for case in list(&fixture["summaries"]) {
        let (now, records) = &vaults[case["v"].as_u64().unwrap() as usize];
        let env = env_at(*now);
        let refs: Vec<&Record> = records.iter().collect();
        script.load(&case["replies"]);
        let when = match text(&case["when"]) {
            "morning" => facts::Summary::Morning,
            "night" => facts::Summary::Night,
            _ => facts::Summary::Week,
        };
        let got = facts::smart_summary(&refs, when, &script, &env);
        let what = || format!("v{} {}", case["v"], case["when"]);
        report.check(
            "summary prompt",
            what,
            &script.calls(),
            &lines.calls(&case["calls"]),
        );
        report.check(
            "summary",
            what,
            &got.into(),
            &lines.text(&case["text"]).into(),
        );
    }

    for (at, case) in list(&fixture["proactive"]).iter().enumerate() {
        let now = case["now"].as_i64().unwrap();
        let records: Vec<Record> = list(&case["records"]).iter().map(object).collect();
        let mut vault = vault_of(&records);
        vault.update_settings(object(&case["settings"])).unwrap();
        script.load(&case["replies"]);
        let done = proactive::proactive_pass(&mut vault, &script, now, &zone).unwrap();
        let saved = changed(&vault, &records, &[]);
        let after = settings_of(&vault.settings().unwrap().clone().into());
        vault.undo(done.undo).unwrap();
        let left = changed(&vault, &records, &[]).len();
        let what = || format!("#{at}");
        report.check(
            "proactive prompt",
            what,
            &script.calls(),
            &lines.calls(&case["calls"]),
        );
        let got = json!([done.paid, done.nudge, saved, after, left]);
        let want = json!([
            case["paid"],
            case["nudge"],
            case["saved"],
            settings_of(&case["after"]),
            case["undone"]
        ]);
        report.check("proactive", what, &got, &want);
    }

    let missing = parses.missing.borrow();
    for (kind, (matched, all)) in &report.checked {
        println!("{kind}: {matched}/{all}");
    }
    println!("unrecorded parser calls: {}", missing.len());
    let shown: Vec<&String> = report.wrong.iter().take(12).collect();
    assert!(
        report.wrong.is_empty() && missing.is_empty(),
        "{} differ, unrecorded parses {:?}\n{}",
        report.wrong.len(),
        missing.iter().take(8).collect::<Vec<_>>(),
        shown
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    );
}
