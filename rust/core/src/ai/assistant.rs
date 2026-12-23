//! The assistant (`app/src/ai/assistant.ts`): the app finds the right data first, the small model only understands
//! the request and phrases the answer. Everything stays on the device.
use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::{
    Env, Proposal,
    agent::{
        AGENT_SCHEMA, AGENT_SYSTEM, AgentPlan, Look, PlannedChange, Refs, Step, as_proposals,
        look_up, named_in, parse_agent_turn, plan_changes, sounds,
    },
    app_actions::{Run, Setting, SettingKey, parse_setting},
    facts::{Facts, Summary, facts, facts_text, rupee_tail, summary_text, udhaar_answer},
    fields,
    hinglish::spoken_hinglish,
    model::{Model, generate},
    record_actions::{
        ModelAction, RecordActionPlan, direct_record_action, explicit_record_change,
        plan_record_action,
    },
    task_commands::{TaskChange, TaskPlan, plan_task_change},
    text::{
        Js, clock_time, date_string, first16, id, js, kind, len16, private, record_name, round,
        when_text,
    },
};
use crate::{
    Record,
    actions::occurrence,
    jsval::{num, number_text, show, string, trim, truthy},
    udhaar::plan_repayment,
};

/// Money coming back, spread over the open udhaar entries with that person.
#[derive(Debug, Clone)]
pub struct Repayment {
    pub person: String,
    /// `lent` or `borrowed`.
    pub kind: &'static str,
    pub amount: f64,
    pub open: f64,
    pub entries: Vec<Record>,
}

/// What the assistant understood. Nothing here has been done yet.
#[derive(Debug, Clone, Default)]
pub struct Reply {
    pub text: String,
    pub proposals: Vec<Proposal>,
    pub used_model: bool,
    pub task_plan: Option<TaskPlan>,
    pub record_plan: Option<RecordActionPlan>,
    pub repay_plan: Option<Repayment>,
    pub agent_plan: Option<AgentPlan>,
    pub runs: Vec<Run>,
    pub settings: Vec<Setting>,
    /// Nothing was understood well enough to do.
    pub empty: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMessage {
    pub from_user: bool,
    pub text: String,
}

fn said(text: impl Into<String>, used_model: bool) -> Reply {
    Reply {
        text: text.into(),
        used_model,
        ..Reply::default()
    }
}

fn card(text: impl Into<String>, proposals: Vec<Proposal>, used_model: bool) -> Reply {
    Reply {
        proposals,
        ..said(text, used_model)
    }
}

const SMALL_TALK_WORDS: &str = "hi hii hiii hiiii hello helo hello hey heyy heyyy hlo hola yo sup wassup namaste namaskar \
good morning afternoon evening night gm gn thanks thank you thx ty tysm shukriya dhanyawad dhanyavaad ok okay okk k kk \
hmm hm hmmm lol lmao haha hahaha hehe nice cool great awesome bye tata bro bhai dude yaar ji test testing \
there ember kaise kaisa kaisi ho hai haal kya chal raha rha sab badhiya mast how are u doing whats what up";

pub const SMALL_TALK_REPLY: &str = "Hi! What should I remember? Try “bank tomorrow at 10 am”, “spent 250 on lunch” or “where is my passport?” Hindi and Hinglish work too.";

/// Greetings, thanks and chat fillers ("hi", "Hi lol", "ok thanks") are not things to save.
pub fn is_small_talk(input: &str) -> bool {
    let lower = input.to_lowercase();
    let plain = js!(r"[^\p{L}\p{N}\s']").replace_all(&lower, " ");
    let plain = trim(&plain);
    if plain.is_empty() || len16(plain) > 40 || js!(r"\d").test(plain) {
        return false;
    }
    let words = js!(r"\s+").split(plain);
    words.len() <= 6
        && words
            .iter()
            .all(|word| SMALL_TALK_WORDS.split(' ').any(|known| known == *word))
        && js!(i r"\b(?:hi+|hello|helo|hey+|hlo|hola|yo|sup|wassup|namaste|namaskar|gm|gn|good (?:morning|afternoon|evening|night)|thanks?|thank you|thx|tysm|ty|shukriya|dhanya?vaa?d|ok+|okay|k+|hm+|lol|lmao|(?:ha)+|(?:he)+|nice|cool|great|awesome|bye|tata|test(?:ing)?|kaise ho|kaisa hai|kya haal|how are (?:you|u))\b")
            .test(plain)
}

fn reminder_request() -> &'static Js {
    js!(i r"\b(?:remind me|set (?:a )?(?:reminder|timer)|yaad (?:dila(?:na|anaa|o|ao| dena| do))|(?:alarm|reminder|timer) (?:l(?:a)?ga\s*(?:do|de|dena|o)|set (?:karo|kar do)))\b")
}

fn is_question(input: &str) -> bool {
    js!(i r"^\s*(kya|kab|kaha|kahan|kitna|kitne|kitni|kaun|kaunsa|konsa|kaise|kyu|kyun|batao|bata|dikhao|show|list|what|when|where|how|which|who|summary)\b").test(input)
        || js!(i r"^\s*(?:tell me|bata(?:o|na)?|mujhe bata\w*)\b").test(input)
        // "passport kaha hai", without a question mark. "doctor se puchna kab aana hai" is a task.
        || (js!(i r"\b(?:kahaa?|kab|kya|kaunsa|konsa|kitn[aei])\s+(?:[a-z]+\s+){0,2}(?:hai|hain|hei|he|h|tha|thi|the|hua|hui|hue|hoga|hogi)\s*$").test(input)
            && !js!(i r"\b(?:puch|pooch|dekh|pata|check)\w*").test(input)
            && !reminder_request().test(input))
        || ((input.contains('?') || js!(i r"\b(?:kidhar|kidhr|kahan|kahaan|where)\b").test(input))
            && !reminder_request().test(input))
}

/// A note said in words ("note: …", "likh lo …"), kept exactly as written.
fn explicit_note(input: &str) -> Option<Proposal> {
    let found = js!(i r"^(?:(?:ek |naya |new |add |create )?note(?: bana(?:o| do| de)?| add (?:karo|kar(?: do| de))| likho)?\s*[:–—-]?\s+|note:\s*|(?:likh lo|likho|yaad rakh lo)\s*[:–—-]?\s+)([\s\S]+)$")
        .captures(trim(input))?;
    let content = trim(found[1]?);
    if content.is_empty() {
        return None;
    }
    let separator = content.find(':').filter(|at| *at > 0);
    let title = match separator {
        Some(at) => trim(&content[..at]).to_owned(),
        None => {
            let words = js!(r"\s+").split(content);
            words[..words.len().min(7)].join(" ")
        }
    };
    let mut chars = title.chars();
    let title = chars.next().map_or(String::new(), |first| {
        let first = if first.len_utf16() == 1 {
            first.to_uppercase().to_string()
        } else {
            first.to_string()
        };
        first + chars.as_str()
    });
    let body = separator.map_or(content, |at| trim(&content[at + 1..]));
    let mut fields = Record::new();
    fields.insert("title".into(), title.into());
    fields.insert("body".into(), body.into());
    Some(Proposal {
        kind: "note".into(),
        fields,
        summary: "Note".into(),
    })
}

/// The words of a question, spelling-blind.
fn words(text: &str) -> Vec<String> {
    const STOP: [&str; 14] = [
        "kya", "hai", "kab", "kaha", "kahan", "mera", "meri", "mere", "the", "tha", "thi", "and",
        "kitna", "batao",
    ];
    let lower = text.to_lowercase();
    js!(r"[^\p{L}\p{N}]+")
        .split(&lower)
        .into_iter()
        .filter(|w| len16(w) > 2 && !STOP.contains(w) && !["what", "where", "when"].contains(w))
        .map(sounds)
        .collect()
}

fn optional(record: &Record, field: &str) -> String {
    match record.get(field) {
        None | Some(Value::Null) => String::new(),
        value => show(value),
    }
}

/// `list.join(' ')` of a record's array, through `text`.
fn joined(
    record: &Record,
    field: &str,
    separator: &str,
    text: impl Fn(&Value) -> String,
) -> String {
    let list = record.get(field).and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .map(text)
        .collect::<Vec<_>>()
        .join(separator)
}

fn record_text(r: &Record) -> String {
    let title = show(r.get("title"));
    let notes = optional(r, "notes");
    let part = |v: &Value| {
        if v.is_null() {
            String::new()
        } else {
            show(Some(v))
        }
    };
    match kind(r) {
        "task" => format!("{title} {notes}"),
        "note" => {
            let tags = joined(r, "tags", " ", part);
            let checklist = joined(r, "checklist", " ", |c| {
                c.get("text").map_or_else(String::new, part)
            });
            format!("{title} {} {tags} {checklist}", show(r.get("body")))
        }
        "bill" => format!("{title} bill {notes}"),
        "date" => format!("{title} {} {notes}", show(r.get("kind"))),
        "item" => format!("{title} {} {notes}", show(r.get("place"))),
        "expense" => format!(
            "{title} {} {} {}",
            show(r.get("category")),
            optional(r, "person"),
            show(r.get("kind"))
        ),
        "med" => format!("{} medicine dawai {notes}", show(r.get("name"))),
        _ => String::new(),
    }
}

/// One line about a record, as the model and the answers show it. Never used for private records.
pub(super) fn describe(r: &Record, env: &Env) -> String {
    let value = |field: &str| show(r.get(field));
    let title = value("title");
    let date = |field: &str| date_string(num(r.get(field)), env.zone);
    let tail = |field: &str, before: &str, after: &str| {
        if truthy(r.get(field)) {
            format!("{before}{}{after}", value(field))
        } else {
            String::new()
        }
    };
    match kind(r) {
        "task" => {
            let due = if truthy(r.get("due")) {
                format!(", due {}", when_text(num(r.get("due")), env.zone))
            } else {
                String::new()
            };
            let done = if truthy(r.get("done")) { " (done)" } else { "" };
            let repeat = if r.get("repeat").and_then(Value::as_str) == Some("none") {
                String::new()
            } else {
                format!(", repeats {}", value("repeat"))
            };
            format!("Task: {title}{due}{done}{repeat}")
        }
        "note" => {
            let checklist = joined(r, "checklist", ", ", |c| {
                let mark = if truthy(c.get("done")) { "✓" } else { "○" };
                format!("{mark}{}", show(c.get("text")))
            });
            let checklist = if checklist.is_empty() {
                String::new()
            } else {
                format!(" [checklist: {checklist}]")
            };
            format!(
                "Note: {title} — {}{checklist}",
                first16(string(r, "body"), 200)
            )
        }
        "bill" => format!(
            "Bill: {title}{}, due {}, {}",
            rupee_tail(r),
            when_text(num(r.get("due")), env.zone),
            value("repeat")
        ),
        "date" => {
            let at = occurrence(r, env.now, env.zone).map_or(f64::NAN, |at| at as f64);
            format!(
                "{}: {title} on {}",
                value("kind"),
                date_string(at, env.zone)
            )
        }
        "item" => format!(
            "Item \"{title}\" is kept at: {}{}",
            value("place"),
            tail("notes", " (", ")")
        ),
        "expense" => {
            let person = if truthy(r.get("person")) {
                let settled = if truthy(r.get("settled")) {
                    ", settled"
                } else {
                    ""
                };
                format!(" ({}{settled})", value("person"))
            } else {
                String::new()
            };
            format!(
                "{} ₹{} {title} on {}{person}",
                value("kind"),
                value("amount"),
                date("at")
            )
        }
        "med" => {
            let times = joined(r, "times", ", ", |t| show(Some(t)));
            let stopped = if truthy(r.get("active")) {
                ""
            } else {
                " (stopped)"
            };
            format!(
                "Medicine {}{} at {times}{stopped}",
                value("name"),
                tail("dose", " ", "")
            )
        }
        _ => "undefined".into(),
    }
}

/// The records a question is about: most matching words first, then the most recently changed.
pub(super) fn search<'a>(records: &[&'a Record], query: &str, limit: usize) -> Vec<&'a Record> {
    let wanted = words(query);
    if wanted.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(u32, &Record)> = records
        .iter()
        .copied()
        .filter(|r| !truthy(r.get("deletedAt")) && !private(r))
        .filter_map(|r| {
            let text = sounds(&record_text(r));
            let score = wanted
                .iter()
                .filter(|w| text.contains(w.as_str()))
                .map(|w| if len16(w) > 4 { 2 } else { 1 })
                .sum();
            (score > 0).then_some((score, r))
        })
        .collect();
    scored.sort_by(|a, b| {
        let newer = num(b.1.get("updatedAt")) - num(a.1.get("updatedAt"));
        b.0.cmp(&a.0)
            .then(newer.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal))
    });
    scored.into_iter().take(limit).map(|(_, r)| r).collect()
}

fn no_action(used_model: bool) -> Reply {
    Reply {
        empty: true,
        ..said(
            "Nothing was changed. Say which entry and what to change.",
            used_model,
        )
    }
}

fn action_reply(plan: RecordActionPlan, used_model: bool) -> Reply {
    let text = if plan.total == 0 {
        "No matching entry found.".to_owned()
    } else if plan.action.operation == "find" {
        format!("{} found.", plan.total)
    } else if plan.matches.len() > 1 {
        "More than one matches. Which one?".into()
    } else if plan.action.operation == "trash" {
        "Confirm before it moves to Trash.".into()
    } else {
        "Done.".into()
    };
    Reply {
        record_plan: Some(plan),
        ..said(text, used_model)
    }
}

fn todo_words(input: &str) -> bool {
    js!(i r"\b(?:karna|karni|karne|krna|krni|lana|lani|lane|lena|leni|dena|deni|jana|jaana|jaani|bharna|bharni|kharidna|kharidni|book|call|buy|get|pay|meeting|renew|submit|check|pick up|drop|send|email|remind|yaad|todo|to do|wake me|wake up|utha(?:na|dena|do)?|alarm)\b").test(input)
}

/// Words that change something already there.
fn change_words(input: &str) -> bool {
    js!(i r"\b(?:done|complete|completed|ho gaya|ho gya|kar liya|kr liya|paid kar\w*|mark|bhar diya|bhar diye|bhar di|hata\w*|delete|remove|badal\w*|badl\w*|change|move|shift|reschedule|postpone|cancel|settle|(?:theek|thik|sahi) kar\w*|fix|update|rename)\b").test(input)
}

/// "passport wale note mein likh do …": text added to a note that exists.
fn note_append(input: &str) -> bool {
    js!(i r"\bnotes?\s+(?:mein|me|main|men|par|pe|mai)\s+(?:likh|jod|add|daal|dal)\w*").test(input)
}

/// A setting by name: the model must change it, never turn it into a task.
fn setting_named(input: &str) -> bool {
    js!(i r"\b(?:night review|morning brief|monthly budget|budget|auto[- ]?read sms|phone backup)\b").test(input)
}

/// Jobs and settings of the app itself, never a capture.
fn app_words(input: &str) -> bool {
    js!(i r"\b(?:backup|sync|scan|sms\s+(?:check|padh\w*|dekh\w*)|budget|setting\w*|morning brief|night review|(?:money|tasks?|notes?|calendar|settings|today)\s+(?:dikha\w*|khol\w*|open))\b|\bopen\s+(?:money|tasks?|notes?|calendar|settings|today)\b").test(input)
}

fn udhaar_words(input: &str) -> bool {
    js!(i r"\b(?:udhaar|udhar|udhari|owe|owes|lena|dena|lene|dene)\b").test(input)
}

/// The user names an existing record and one of its fields ("rent ka amount 16000 kar do").
fn edits_existing(input: &str, records: &[&Record]) -> bool {
    let field = js!(i r"\b(?:ka|ki|ke)\s+(?:amount|date|time|din|naam|name|title|category|repeat|priority|jagah|place|dose|due|reminder|person|kind|note|notes|body)\b|\b(?:set|change|update|make)\b.*\b(?:amount|date|time|name|title|category|repeat|priority|place|dose|due|reminder|notes?)\b.*\bto\b");
    let verb = js!(i r"\b(?:kar\s*do|kardo|kr\s*do|krdo|kar\s*de|repeat|pin|unpin)\b|\bab\b.*\b(?:mein|me|par|pe)\b");
    (field.test(input) && !search(records, input, 3).is_empty())
        || (verb.test(input)
            && records
                .iter()
                .any(|r| !private(r) && !truthy(r.get("deletedAt")) && named_in(r, input)))
}

fn setting(key: SettingKey, value: impl Into<String>) -> Setting {
    Setting {
        key,
        value: value.into(),
    }
}

/// Settings said plainly ("night review 10 baje", "budget 20k", "auto sms band"): read here, not guessed.
fn rule_settings(input: &str) -> Vec<Setting> {
    let s = input.to_lowercase();
    let mut out = Vec::new();
    let clock = |from: usize, night: bool| {
        let found = js!(r"\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?").captures(&s[from..])?;
        let mut hour: u32 = found[1]?.parse().ok()?;
        if found[3] == Some("pm") && hour < 12 {
            hour += 12;
        }
        if found[3] == Some("am") && hour == 12 {
            hour = 0;
        }
        if night && found[3].is_none() && (1..=11).contains(&hour) {
            hour += 12;
        }
        Some(format!("{hour:02}:{}", found[2].unwrap_or("00")))
    };
    let at = |pattern: &Js| pattern.find(&s).and_then(|found| found[0].clone());
    if let Some(found) = at(js!(r"\bnight review\b|\braat ka review\b"))
        && let Some(time) = clock(found.start, true)
    {
        out.push(setting(SettingKey::NightTime, time));
    }
    if let Some(found) = at(js!(r"\bmorning brief\b|\bsubah ka brief\b"))
        && let Some(time) = clock(found.start, false)
    {
        out.push(setting(SettingKey::MorningTime, time));
    }
    let budget = js!(r"\bbudget\b\D{0,25}?(\d[\d,]*(?:\.\d+)?\s*(?:k|hazar|hazaar|lakh|lac)?)\b");
    if let Some(found) = budget.captures(&s) {
        out.push(setting(
            SettingKey::MonthlyBudget,
            trim(found[1].unwrap_or_default()),
        ));
    }
    let mut on_off = |named: &Js, key: SettingKey| {
        if !named.test(&s) {
        } else if js!(r"\b(?:band|bandh|off|stop|nahi|disable)\b").test(&s) {
            out.push(setting(key, "false"));
        } else if js!(r"\b(?:chalu|on|shuru|start|enable)\b").test(&s) {
            out.push(setting(key, "true"));
        }
    };
    on_off(
        js!(r"\bauto[- ]?(?:read )?sms\b|\bsms auto\b"),
        SettingKey::SmsAuto,
    );
    on_off(js!(r"\bphone backup\b"), SettingKey::PhoneBackup);
    out
}

/// Jobs of the app said plainly.
fn rule_runs(input: &str, settings: &[Setting]) -> Vec<Run> {
    let rules: [(Run, &Js); 10] = [
        (
            Run::DriveBackup,
            js!(i r"\bdrive\b.*\bbackup\b|\bbackup\b.*\bdrive\b"),
        ),
        (
            Run::Backup,
            js!(i r"\bbackup\b.*\b(?:le|lo|lelo|kar|karo|bana|banao|now|abhi)\b|\btake a backup\b|\bbackup (?:now|karo|lo)\b"),
        ),
        (
            Run::SmsScan,
            js!(i r"\b(?:sms|messages?)\b.*\b(?:check|scan|padh\w*|dekh\w*|read)\b|\b(?:check|scan|read)\b.*\b(?:sms|messages?)\b"),
        ),
        (
            Run::CalendarSync,
            js!(i r"\bcalendar\b.*\bsync\b|\bsync\b.*\bcalendar\b"),
        ),
        (
            Run::OpenMoney,
            js!(i r"\bmoney\b.*\b(?:dikha\w*|khol\w*|open)\b|\b(?:open|show)\b.*\bmoney\b"),
        ),
        (
            Run::OpenTasks,
            js!(i r"\btasks?\b.*\b(?:khol\w*|open)\b|\bopen\b.*\btasks?\b"),
        ),
        (
            Run::OpenCalendar,
            js!(i r"\bcalendar\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bcalendar\b"),
        ),
        (
            Run::OpenSettings,
            js!(i r"\bsettings?\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bsettings?\b"),
        ),
        (
            Run::OpenNotes,
            js!(i r"\bnotes\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bnotes\b"),
        ),
        (
            Run::OpenToday,
            js!(i r"\btoday\b.*\b(?:khol\w*|open)\b|\bopen\b.*\btoday\b"),
        ),
    ];
    let mut out: Vec<Run> = rules
        .iter()
        .filter(|(_, pattern)| pattern.test(input))
        .map(|(run, _)| *run)
        .collect();
    // "drive pe backup" is the Drive job; "phone backup off" is a setting, not a backup.
    if out.contains(&Run::DriveBackup) || settings.iter().any(|x| x.key == SettingKey::PhoneBackup)
    {
        out.retain(|run| *run != Run::Backup);
    }
    out
}

/// Settings are checked before they are shown as done; a bad one is said, never applied.
fn check_settings(list: &[Setting]) -> (Vec<Setting>, Vec<String>) {
    let (mut ok, mut bad) = (Vec::new(), Vec::new());
    for x in list {
        match parse_setting(x.key, &x.value) {
            Ok(_) => ok.push(x.clone()),
            Err(why) => bad.push(format!("{} needs {why}", x.key.label())),
        }
    }
    (ok, bad)
}

fn not_done(bad: &[String]) -> String {
    if bad.is_empty() {
        String::new()
    } else {
        format!("\n(Not done: {})", bad.join("; "))
    }
}

/// The reminder to the model of what can be set on the records the user named.
fn fields_of(given: &[&Record], refs: &Refs, input: &str) -> String {
    let named: Vec<String> = given
        .iter()
        .filter(|r| !private(r) && named_in(r, input))
        .filter_map(|r| Some((refs.ref_of(r)?, r)))
        .take(3)
        .map(|(target, r)| {
            let names = fields::names(kind(r)).join(", ");
            format!("{target} ({}): {names}", record_name(r))
        })
        .collect();
    if named.is_empty() {
        String::new()
    } else {
        format!(" Fields you can set: {}.", named.join("; "))
    }
}

fn set_due(proposal: &mut Proposal, due: i64, env: &Env) {
    proposal.fields.insert("due".into(), due.into());
    proposal.fields.insert("remind".into(), true.into());
    proposal.summary = format!("Task — remind {}", when_text(due as f64, env.zone));
}

fn number_due(fields: &Record) -> Option<i64> {
    fields
        .get("due")
        .and_then(Value::as_f64)
        .map(|due| due as i64)
}

/// For each add without a time, the part of the user's sentence about it ("call papa at 8pm") gives the time.
fn recover_times(proposals: &mut [Proposal], input: &str, env: &Env) {
    let parts: Vec<&str> = js!(i r"\s*(?:,|\band\b|\baur\b|\bphir\b)\s*")
        .split(input)
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    let words = |text: &str| -> HashSet<String> {
        let lower = text.to_lowercase();
        js!(r"[^a-z0-9]+")
            .split(&lower)
            .into_iter()
            .filter(|w| w.len() >= 3)
            .map(str::to_owned)
            .collect()
    };
    for proposal in proposals {
        if proposal.kind != "task" || truthy(proposal.fields.get("due")) {
            continue;
        }
        let mine = words(&optional(&proposal.fields, "title"));
        // A time at the very start ("2:20 pe padhna aur walk") may be for every item: not guessed.
        let part = parts
            .iter()
            .skip(1)
            .find(|part| !words(part).is_disjoint(&mine));
        if let Some(due) = part.and_then(|part| env.due(part)) {
            set_due(proposal, due, env);
        }
    }
}

fn lines_of(found: &str) -> String {
    let lines: Vec<String> = found
        .split('\n')
        .map(|line| format!("• {}", js!(r"^r\d+ ").replace_first(line, "")))
        .collect();
    format!("Found:\n{}", lines.join("\n"))
}

fn bullets(rows: &[&Record], text: impl Fn(&Record) -> String) -> String {
    rows.iter().map(|r| text(r)).collect::<Vec<_>>().join("\n")
}

fn rule_answer(question: &str, hits: &[&Record], f: &Facts, env: &Env) -> String {
    let s = question.to_lowercase();
    if js!(r"kaha|kahan|kidhar|where|rakha|rakhi").test(&s) {
        let items: Vec<&Record> = hits.iter().copied().filter(|r| kind(r) == "item").collect();
        if !items.is_empty() {
            return bullets(&items, |i| {
                format!("📍 {}: {}", show(i.get("title")), show(i.get("place")))
            });
        }
    }
    if udhaar_words(&s) {
        return udhaar_answer(f);
    }
    if js!(r"kharch|spent|spend|paisa|paise|money|kitna").test(&s) {
        let mut out = format!(
            "Spent today ₹{}, this month ₹{}.",
            number_text(f.today_spent),
            number_text(f.month_spent)
        );
        for (name, total) in super::facts::largest(&f.by_category) {
            out.push_str(&format!("\n• {name}: ₹{}", number_text(*total)));
        }
        return out;
    }
    if js!(r"bill|due|bharna").test(&s) {
        return if f.bills.is_empty() {
            "No bills due this week.".into()
        } else {
            bullets(&f.bills, |b| {
                let due = when_text(num(b.get("due")), env.zone);
                format!("• {}{} — {due}", show(b.get("title")), rupee_tail(b))
            })
        };
    }
    if js!(r"aaj|today|summary|kya karna").test(&s) {
        return summary_text(f, Summary::Morning, env);
    }
    if !hits.is_empty() {
        return bullets(&hits[..hits.len().min(6)], |r| {
            format!("• {}", describe(r, env))
        });
    }
    "Nothing found. Try other words, or use Search.".into()
}

/// "kal 10 baje bank", "rent ka amount 16000 kar do", "chabi kahan hai?": what to say and what to do.
///
/// The rules answer at once when they can; otherwise the model looks at chosen records and plans. With `model_first`
/// the model reads the request before the rules may answer it (see [`second_opinion`]).
pub fn ask(
    input: &str,
    records: &[&Record],
    history: &[ChatMessage],
    model_first: bool,
    model: &dyn Model,
    env: &Env,
) -> Reply {
    // Vault entries, secret notes and Secure Space are gone before anything else looks.
    let records: Vec<&Record> = records.iter().copied().filter(|r| !private(r)).collect();
    let mut asking = Asking {
        records: &records,
        env,
        model,
        quick: None,
        model_first,
    };
    asking.run(input, history)
}

/// Two things may be said in one sentence.
fn compound(input: &str) -> bool {
    js!(i r",|\b(?:aur|and|phir|then|also)\b").test(input)
}

fn read_out(input: &str) -> bool {
    js!(i r"\b(?:read|show|padh\w*|dikha\w*|suna\w*)\b").test(input)
}

/// What the user's own words change in the one record they named, however the model read them: field and value.
fn correction(
    input: &str,
    record: &Record,
    added: &[Proposal],
    env: &Env,
) -> Option<(&'static str, String)> {
    // "rahul ko 500 nahi 700 diye the", "700 not 500": the amount that is not there yet is the right one.
    let plain = js!(r"(\d),(\d)").replace_all(input, "$1$2");
    if let "expense" | "bill" = kind(record)
        && let Some(two) = js!(i r"(\d+(?:\.\d+)?)\s*(?:rs|rupees|rupaye)?\s+(?:nahi|nahin|not)\s+(?:₹\s*)?(\d+(?:\.\d+)?)").captures(&plain)
        && let (Some(Ok(a)), Some(Ok(b))) = (two[1].map(str::parse::<f64>), two[2].map(str::parse::<f64>))
        && a != b
    {
        let amount = num(record.get("amount"));
        if amount == a || amount == b {
            return Some(("amount", number_text(if amount == a { b } else { a })));
        }
    }
    // "chai 60 ki thi, theek kar do": the only number is the right amount.
    if kind(record) == "expense"
        && let [only] = js!(r"\d+(?:\.\d+)?").matches(&plain).as_slice()
        && let Ok(right) = only.parse::<f64>()
        && right > 0.0
        && right != num(record.get("amount"))
        && js!(i r"\b(?:(?:theek|thik|sahi)\s+kar\w*|fix(?:\s+(?:it|this|that))?|correct\s+(?:it|this|that))\b").test(input)
        && !js!(i r"\b(?:baje|am|pm|din|days?|tarikh|date)\b|\d(?:am|pm|:)").test(input)
    {
        return Some(("amount", number_text(right)));
    }
    // "vitamin d ab raat 9 baje leni hai": the new time of a medicine taken once a day, not a new task.
    if let [task] = added
        && task.kind == "task"
        && kind(record) == "med"
        && truthy(record.get("active"))
        && record
            .get("times")
            .and_then(Value::as_array)
            .is_some_and(|times| times.len() == 1)
        && !reminder_request().test(input)
    {
        let at = jiff::Timestamp::from_millisecond(number_due(&task.fields)?).ok()?;
        let at = at.to_zoned_datetime(env.zone.clone());
        return Some(("times", format!("{:02}:{:02}", at.hour(), at.minute())));
    }
    None
}

fn day_after(input: &str) -> bool {
    js!(i r"\b(?:parso|parson|day after tomorrow)\b").test(input)
}

struct Asking<'a, 'e> {
    records: &'a [&'a Record],
    env: &'e Env<'e>,
    model: &'e dyn Model,
    /// What the rules would have said, for when the model is missing or unreadable.
    quick: Option<Reply>,
    model_first: bool,
}

struct Request<'a> {
    input: String,
    question: bool,
    change_requested: bool,
    original: Option<Proposal>,
    said_settings: Vec<Setting>,
    said_runs: Vec<Run>,
    hits: Vec<&'a Record>,
}

/// Returns the rules' reply, unless the model reads the request first: then it is kept for later.
macro_rules! by_rule {
    ($self:ident, $reply:expr) => {{
        let reply = $reply;
        if !$self.model_first {
            return reply;
        }
        $self.quick.get_or_insert(reply);
    }};
}

impl<'a> Asking<'a, '_> {
    fn run(&mut self, input: &str, history: &[ChatMessage]) -> Reply {
        let env = self.env;
        let records = self.records;
        // Hindi script: the rules and the model both work on the Roman form ("रेंट का अमाउंट" → "rent ka amount").
        let mut input = input.to_owned();
        if js!(r"\p{Devanagari}").test(&input) {
            let roman = spoken_hinglish(&input);
            if !roman.is_empty() {
                input = roman;
            }
        }
        let input = input.as_str();
        // Answer at once: nothing to save, and no need to wait for the model.
        if is_small_talk(input) {
            by_rule!(self, said(SMALL_TALK_REPLY, false));
        }
        let question = is_question(input);
        let repay = (!question).then(|| plan_repayment(input, records.iter().copied()));
        if let Some(plan) = repay.flatten() {
            let left = plan.open - plan.amount;
            let amount = number_text(plan.amount);
            let done = if plan.kind == "lent" {
                format!("{} paid back ₹{amount}.", plan.person)
            } else {
                format!("You paid {} back ₹{amount}.", plan.person)
            };
            let rest = if left > 0.0 {
                format!("₹{} left.", number_text(left))
            } else {
                "All settled.".into()
            };
            let reply = Reply {
                repay_plan: Some(Repayment {
                    person: plan.person,
                    kind: plan.kind,
                    amount: plan.amount,
                    open: plan.open,
                    entries: plan.entries.into_iter().cloned().collect(),
                }),
                ..said(format!("{done} {rest}"), false)
            };
            by_rule!(self, reply);
        }
        let note = explicit_note(input);
        if !question && note.is_none() {
            let parts: Vec<&str> = js!(i r"\s*(?:\n|;|\b(?:and then|aur phir)\b)\s*")
                .split(input)
                .into_iter()
                .map(trim)
                .filter(|part| !part.is_empty())
                .collect();
            if parts.len() > 1
                && parts.len() <= 8
                && parts.iter().all(|part| {
                    !is_question(part) && plan_task_change(part, records, env).is_none()
                })
            {
                let proposals = parts.iter().map(|part| env.proposal(part)).collect();
                by_rule!(self, card("Check these, then save.", proposals, false));
            }
        }
        let task = if question {
            None
        } else {
            plan_task_change(input, records, env)
        };
        // The parser couldn't place it ("gym wala task"): the model looks for itself; this is the offline answer.
        let hint = match task {
            Some(Err(hint)) => Some(hint),
            Some(Ok(plan)) => {
                let text = if plan.choices.len() > 1 {
                    "More than one task matches. Choose one."
                } else {
                    "Done."
                };
                by_rule!(
                    self,
                    Reply {
                        task_plan: Some(plan),
                        ..said(text, false)
                    }
                );
                None
            }
            None => None,
        };
        if let Some(note) = note {
            by_rule!(
                self,
                card(
                    "Here is the note. Save it if it looks right.",
                    vec![note],
                    false
                )
            );
        }
        // "open settings" is a screen; "notes dikhao" still lists notes here.
        let direct = if app_words(input) && !js!(i r"\bdikha\w*").test(input) {
            None
        } else {
            direct_record_action(trim(input))
        };
        if let Some(plan) = direct.and_then(|action| plan_record_action(&action, records, input)) {
            by_rule!(self, action_reply(plan, false));
        }
        // Keep the user's amounts, dates and wording for structured captures.
        let original = (!question).then(|| env.proposal(input));
        // Several things in one sentence, or a change to something that exists: the model plans it.
        let for_model = question
            || compound(input)
            || change_words(input)
            || app_words(input)
            || note_append(input)
            || edits_existing(input, records);
        if let Some(original) = &original {
            let fields = &original.fields;
            if original.kind != "task" && !for_model {
                let reply = card(
                    "Check the details, then save.",
                    vec![original.clone()],
                    false,
                );
                by_rule!(self, reply);
            }
            // "har 1 ghante …" has no single time.
            if truthy(fields.get("every")) && !for_model {
                let chosen = truthy(fields.get("every").and_then(|every| every.get("from")));
                let text = if chosen {
                    "Check it, then press Save."
                } else {
                    "From when to when should I remind you? Choose, then press Save."
                };
                by_rule!(self, card(text, vec![original.clone()], false));
            }
            // A to-do with a time ("20 min baad oven check karna") is a card, not a chat.
            let repeats = fields.get("repeat").and_then(Value::as_str) != Some("none");
            if number_due(fields).is_some()
                && (reminder_request().test(input) && !change_words(input)
                    || (todo_words(input) || repeats) && !for_model)
            {
                let text = "Check the time, then press Save.";
                by_rule!(self, card(text, vec![original.clone()], false));
            }
        }
        let hits = search(records, input, 12);
        let f = facts(records, env);
        // Who owes whom is exact data: answered from the records, never in the model's words.
        if question && udhaar_words(input) && !js!(i r"\b(?:aur|and)\b").test(input) {
            by_rule!(self, said(udhaar_answer(&f), false));
        }
        // "chabi kahan hai?": where a named thing is kept is in its own record; read it out exactly.
        if question && js!(i r"\b(?:kahan|kahaan|kaha|kidhar|kidhr|where)\b").test(input) {
            let kept: Vec<&Record> = hits
                .iter()
                .copied()
                .filter(|r| (kind(r) == "item" || kind(r) == "note") && named_in(r, input))
                .take(3)
                .collect();
            if !kept.is_empty() {
                let text = bullets(&kept, |r| {
                    let title = show(r.get("title"));
                    if kind(r) == "item" {
                        format!("📍 {title}: {}", show(r.get("place")))
                    } else {
                        format!("📝 {title}: {}", first16(string(r, "body"), 300))
                    }
                });
                by_rule!(self, said(text, false));
            }
        }
        // Spending totals are sums: counted here, never guessed by the model.
        if question
            && js!(i r"\b(?:kitna|kitne|how much|total|tell|batao|bata|where|kahan|kaha|kis\w*)\b.*\b(?:kharch\w*|spent|spend\w*|expenses?)\b|\b(?:kharch\w*|spent|spend\w*|expenses?)\b.*\b(?:kitna|kitne|how much|kahan|kaha|where|batao|bata)\b").test(input)
            && !js!(i r"\b(?:aur|and)\b.*\b(?:kar|karo|add|daal|set|bana|delete|hata|likh)\w*").test(input)
        {
            by_rule!(self, said(rule_answer(input, &[], &f, env), false));
        }
        // Only a setting or an app job, said plainly: done at once, no model needed.
        let said_settings = if question {
            Vec::new()
        } else {
            rule_settings(input)
        };
        let said_runs = if question {
            Vec::new()
        } else {
            rule_runs(input, &said_settings)
        };
        if (!said_settings.is_empty() || !said_runs.is_empty())
            && !js!(i r"\b(?:aur|and|then|phir)\b|,").test(input)
            && !records.iter().any(|r| {
                !truthy(r.get("deletedAt"))
                    && kind(r) != "task"
                    && named_in(r, input)
                    && !js!(i r"\b(?:backup|calendar|money|settings?|notes|tasks?|sms)\b")
                        .test(&record_name(r))
            })
        {
            let (ok, bad) = check_settings(&said_settings);
            if !ok.is_empty() || !said_runs.is_empty() {
                let reply = Reply {
                    settings: ok,
                    runs: said_runs.clone(),
                    ..said(format!("Done.{}", not_done(&bad)), false)
                };
                by_rule!(self, reply);
            }
            let text = format!("This setting was not changed: {}", bad.join("; "));
            by_rule!(self, said(text, false));
        }
        let change_requested = !question
            && (explicit_record_change(input)
                || note_append(input)
                || edits_existing(input, records))
            && !reminder_request().test(input);
        let request = Request {
            input: input.to_owned(),
            question,
            change_requested,
            original,
            said_settings,
            said_runs,
            hits,
        };
        if let Some(reply) = self.consult(&request, &f, history) {
            return reply;
        }

        // The rules alone: no model, or it failed.
        if let Some(quick) = self.quick.take() {
            return quick;
        }
        if let Some(hint) = hint {
            return said(hint, false);
        }
        if request.change_requested {
            return no_action(false);
        }
        if !question {
            let proposal = env.proposal(input);
            let text = format!("{}. Save it?", proposal.summary);
            return card(text, vec![proposal], false);
        }
        said(rule_answer(input, &request.hits, &f, env), false)
    }

    /// Asks the model. `None` when it has nothing to say, so the rules answer.
    fn consult(
        &mut self,
        request: &Request<'a>,
        f: &Facts,
        history: &[ChatMessage],
    ) -> Option<Reply> {
        let env = self.env;
        let records = self.records;
        let input = request.input.as_str();
        let (question, change_requested) = (request.question, request.change_requested);
        let mut refs = Refs::default();
        // "mere notes padh ke batao": the kind is named but no record is. Show that kind up front.
        let kinds: [(&Js, &'static str); 7] = [
            (js!(i r"\bnotes?\b"), "note"),
            (js!(i r"\bbills?\b"), "bill"),
            (js!(i r"\b(?:tasks?|todos?|kaam)\b"), "task"),
            (js!(i r"\b(?:kharch\w*|expenses?)\b"), "expense"),
            (
                js!(i r"\b(?:birthdays?|anniversar\w*|dates?|expiry)\b"),
                "date",
            ),
            (
                js!(i r"\b(?:dawai|dawa|dawaiyan|medicines?|meds?|goli)\b"),
                "med",
            ),
            (js!(i r"\b(?:items?|saman|samaan|cheezein)\b"), "item"),
        ];
        let of = |kind: &'static str, open: bool, limit: usize| {
            let look = Look {
                kind: Some(kind),
                when: open.then_some("open"),
                query: None,
            };
            look_up(records, &look, env, limit)
        };
        let mut given: Vec<&Record> = Vec::new();
        let kind_rows = kinds
            .iter()
            .filter(|(pattern, _)| pattern.test(input))
            .flat_map(|(_, kind)| of(kind, *kind == "task" || *kind == "bill", 12));
        let mut seen = HashSet::new();
        for row in request.hits.iter().copied().chain(kind_rows) {
            if seen.insert(id(row)) {
                given.push(row);
            }
        }
        let shown = refs.show(&given, change_requested, env);
        // On its second look the model also gets the names of what is open, so "kiraya 17000 ho gaya" can find Rent.
        let mut others = Vec::new();
        if self.model_first {
            for kind in ["bill", "med", "expense", "item", "date", "task", "note"] {
                others.extend(
                    of(kind, true, 3)
                        .into_iter()
                        .filter(|r| !seen.contains(id(r))),
                );
            }
        }
        let mut listed = Vec::new();
        if !given.is_empty() {
            listed.push(shown);
        }
        if !others.is_empty() {
            // For a question it needs what they say: with names alone it made a birthday up.
            let asks = js!(i r"\?|\b(?:kya|kab|kaha\w*|kidhar|kidhr|kitn[aei]|kaun\w*|kons[aei]|kaise|kyu\w*|what|when|where|how|which|who|why)\b").test(input);
            listed.push(refs.show(&others, change_requested || !asks, env));
        }
        let listed = listed.join("\n");
        let conversation = history[history.len().saturating_sub(6)..]
            .iter()
            .map(|m| {
                let who = if m.from_user { "User" } else { "Ember" };
                format!("{who}: {}", m.text)
            })
            .collect::<Vec<_>>()
            .join("\n");
        let records_part = if listed.is_empty() {
            String::new()
        } else {
            format!("Records for this request:\n{listed}")
        };
        let chat = if conversation.is_empty() {
            String::new()
        } else {
            format!("Recent chat:\n{conversation}\n\n")
        };
        let mut prompt = format!(
            "Today is {} {}.\nDATA:\n{}\n{records_part}\n\n{chat}User: {input}",
            date_string(env.now as f64, env.zone),
            clock_time(env.now, env.zone),
            facts_text(f, env)
        );

        // Jobs run only when the user named them: the model never starts a scan or backup on its own here.
        let asked = |run: &Run| {
            let pattern = match run {
                Run::SmsScan => js!(i r"\b(?:sms|message|bank)\w*"),
                Run::Backup => js!(i r"\bbackup\b"),
                Run::DriveBackup => js!(i r"\bdrive\b"),
                Run::CalendarSync => js!(i r"\bcalendar\b"),
                Run::OpenToday => js!(i r"\btoday"),
                Run::OpenTasks => js!(i r"\btask"),
                Run::OpenMoney => js!(i r"\bmoney"),
                Run::OpenNotes => js!(i r"\bnote"),
                Run::OpenCalendar => js!(i r"\bcalendar"),
                Run::OpenSettings => js!(i r"\bsetting"),
            };
            pattern.test(input)
        };

        let mut last_look = String::new();
        let (mut retried, mut nudged) = (false, false);
        let mut round = 0;
        // The model may look at records up to three times before it answers.
        while round < 4 {
            let out = generate(self.model, &AGENT_SYSTEM, &prompt, 512, Some(&AGENT_SCHEMA));
            let out = match out {
                Ok(out) if !out.is_empty() => out,
                Ok(_) => break,
                Err(_) => return None,
            };
            let Some(turn) = parse_agent_turn(&out) else {
                // A small model sometimes slips out of the format: tell it once and let it answer again.
                if !retried {
                    retried = true;
                    prompt.push_str(&format!("\n{}\nThat answer could not be read. Answer again with ONE JSON object exactly in the format above, nothing else.", first16(&out, 300)));
                    continue;
                }
                // Unreadable twice: what the user's own words said plainly still happens.
                if !request.said_settings.is_empty() || !request.said_runs.is_empty() {
                    let (ok, bad) = check_settings(&request.said_settings);
                    return Some(Reply {
                        settings: ok,
                        runs: request.said_runs.clone(),
                        ..said(format!("Done.{}", not_done(&bad)), true)
                    });
                }
                if let Some(quick) = self.quick.take() {
                    return Some(quick);
                }
                return Some(legacy_reply(&out, request, records, env));
            };
            // Asked to change something, the model said "done" but changed nothing: remind it once.
            if change_requested
                && !nudged
                && turn.look.is_none()
                && turn.change.is_empty()
                && turn.add.is_empty()
                && turn.setting.is_empty()
                && !turn.run.iter().any(asked)
            {
                nudged = true;
                prompt.push_str(&format!("\n{}\nYou changed nothing, but the user asked to change a record listed above. Put that step in \"change\" (for a field use {{\"do\":\"set\",\"ref\":\"r1\",\"field\":\"…\",\"value\":\"…\"}}).{} Answer again with ONE JSON object.", first16(&out, 300), fields_of(&given, &refs, input)));
                continue;
            }
            if let Some(look) = &turn.look {
                if round == 3 {
                    break;
                }
                last_look = refs.show(&look_up(records, look, env, 12), change_requested, env);
                prompt.push_str(&format!("\n{}\nRESULT:\n{last_look}", look_json(look)));
                round += 1;
                continue;
            }

            let mut proposals = if question {
                Vec::new()
            } else {
                as_proposals(&turn.add, env)
            };
            // "night review 10 baje kar do" is a setting; a new task in its place would be wrong.
            let unread = "I did not understand that setting. Try \"set night review to 22:00\", or change it in Settings.";
            if setting_named(input)
                && turn.setting.is_empty()
                && !proposals.is_empty()
                && turn.change.is_empty()
            {
                return Some(said(unread, true));
            }
            // A time the model dropped is taken back from the user's own words for that item.
            if proposals.len() > 1 {
                recover_times(&mut proposals, input, env);
            }
            if let [one] = proposals.as_mut_slice()
                && one.kind == "task"
                && !truthy(one.fields.get("due"))
                && let Some(original) = &request.original
                && original.kind == "task"
                && let Some(due) = number_due(&original.fields)
            {
                set_due(one, due, env);
            }
            let mut steps: Vec<Step> = turn.change.clone();
            let mine: Vec<&Record> = given
                .iter()
                .copied()
                .filter(|r| !private(r) && named_in(r, input))
                .collect();
            // "…, fix it" is the end of one thing, not a second one.
            let whole = js!(i r"\s*,\s*((?:please\s+)?(?:theek|thik|sahi|fix|correct)\b)")
                .replace_first(input, " $1");
            let own = match mine.as_slice() {
                [one] if !question && !compound(&whole) => {
                    correction(input, one, &proposals, env).zip(refs.ref_of(one))
                }
                _ => None,
            };
            let corrected = own.is_some();
            if let Some(((field, value), target)) = own {
                steps = vec![Step {
                    field: Some(field.into()),
                    ..step("set", &target, None, Some(value))
                }];
                proposals.clear();
            }
            if !question && !proposals.is_empty() && steps.is_empty() {
                let named: Vec<&Record> = given
                    .iter()
                    .copied()
                    .filter(|r| !private(r) && named_in(r, input))
                    .collect();
                let notes: Vec<&Record> = named
                    .iter()
                    .copied()
                    .filter(|r| kind(r) == "note")
                    .collect();
                let only_note = match notes.as_slice() {
                    [one]
                        if js!(i r"\bnotes?\b").test(input)
                            && js!(i r"\b(?:add|jod\w*|likh\w*|daal\w*|dal)\b").test(input) =>
                    {
                        refs.ref_of(one).map(|target| (*one, target))
                    }
                    _ => None,
                };
                if let Some((note, target)) = only_note {
                    // "add milk to groceries note": the model made a new item; it belongs in that note.
                    let name = sounds(&record_name(note));
                    let filler = ["to", "in", "into", "mein", "me", "mi", "the", "note", &name];
                    steps = turn
                        .add
                        .iter()
                        .map(|added| {
                            let kept: Vec<&str> = js!(r"\s+")
                                .split(added)
                                .into_iter()
                                .filter(|w| !filler.contains(&sounds(w).as_str()))
                                .collect();
                            let kept = kept.join(" ");
                            let kept =
                                js!(i r"\s+(?:likh|daal|dal|jod|add)o?(?:\s+(?:do|de|dena|lo))?$")
                                    .replace_all(&kept, "");
                            let value = if kept.is_empty() {
                                added.clone()
                            } else {
                                kept.to_string()
                            };
                            step("append", &target, None, Some(value))
                        })
                        .collect();
                    proposals.clear();
                } else if change_requested {
                    // A change was asked, so a new card would be wrong. A time for the one named task is a move.
                    let timed: Vec<&Record> = named
                        .iter()
                        .copied()
                        .filter(|r| kind(r) == "task" || kind(r) == "bill")
                        .collect();
                    if let ([one], [proposal]) = (timed.as_slice(), proposals.as_slice())
                        && number_due(&proposal.fields).is_some()
                        && let Some(target) = refs.ref_of(one)
                    {
                        steps = vec![step("move", &target, Some(input.to_owned()), None)];
                    }
                    proposals.clear();
                }
            }
            // "…aur uske notes mein likho ki pan card le jaana", written by the model as a new item: it is text for
            // that record.
            if !question && !steps.is_empty() && js!(i r"\b(?:notes?|likh\w*|write)\b").test(input)
            {
                for added in &turn.add {
                    let Some(found) = js!(r"^([^:]{0,79}[^:\d]):\s*(\S[\s\S]*)$").captures(added)
                    else {
                        continue;
                    };
                    let (Some(name), Some(text)) = (found[1], found[2]) else {
                        continue;
                    };
                    let target = steps
                        .iter()
                        .find(|x| refs.get(&x.target).is_some_and(|r| named_in(r, name)))
                        .map(|x| x.target.clone());
                    let Some(target) = target else { continue };
                    let written = steps.iter().any(|x| {
                        x.target == target
                            && (x.action == "append"
                                || js!(i r"^(?:notes?|body|text)$")
                                    .test(x.field.as_deref().unwrap_or_default()))
                    });
                    if !written {
                        steps.push(step("append", &target, None, Some(text.to_owned())));
                    }
                }
            }
            // "gym parso 7 baje kar do": a day the user said is never swapped for another one by the model.
            let mut other_day = false;
            if let [only] = steps.as_mut_slice()
                && only.action == "move"
                && !compound(input)
                && day_after(input)
                && !day_after(only.when.as_deref().unwrap_or_default())
            {
                only.when = Some(input.to_owned());
                other_day = true;
            }
            let plan = (!question).then(|| plan_changes(&steps, &refs, input, env));
            let (changes, skipped): (Vec<PlannedChange>, Vec<String>) =
                plan.map_or_else(Default::default, |p| (p.changes, p.skipped));
            // "rahul ko 500 nahi 700 diye the": one plain sentence that changed something holds no new thing as well.
            if !changes.is_empty()
                && !compound(input)
                && changes.iter().all(|c| named_in(&c.record, input))
            {
                proposals.clear();
            }
            // A new card naming the very record being corrected is a duplicate of the change.
            if change_requested && !changes.is_empty() && !proposals.is_empty() {
                let extra: HashSet<&String> = turn
                    .add
                    .iter()
                    .filter(|a| changes.iter().any(|c| named_in(&c.record, a)))
                    .collect();
                let mut at = 0;
                proposals.retain(|_| {
                    let keep = turn.add.get(at).is_none_or(|a| !extra.contains(a));
                    at += 1;
                    keep
                });
            }
            let mut skipped_text = not_done(&skipped);
            let agent_plan = (!changes.is_empty()).then(|| AgentPlan {
                changes,
                skipped: skipped.clone(),
            });
            let mut runs: Vec<Run> = turn.run.iter().copied().filter(|r| asked(r)).collect();
            for run in &request.said_runs {
                if !runs.contains(run) {
                    runs.push(*run);
                }
            }
            // Settings read from the user's own words win over the model's reading; every one is checked.
            let mut merged = request.said_settings.clone();
            if !question {
                merged.extend(
                    turn.setting
                        .iter()
                        .filter(|x| !request.said_settings.iter().any(|y| y.key == x.key))
                        .cloned(),
                );
            }
            let (settings, bad) = check_settings(&merged);
            skipped_text.push_str(&not_done(&bad));
            // A setting by name that the model didn't set is never turned into a task card.
            if setting_named(input) && settings.is_empty() && agent_plan.is_none() && !question {
                return Some(Reply {
                    runs,
                    ..said(unread, true)
                });
            }
            let nothing = proposals.is_empty()
                && agent_plan.is_none()
                && runs.is_empty()
                && settings.is_empty();
            // The model only chatted: fall back to the parser's card for anything that clearly is a capture.
            if let Some(original) = &request.original
                && !self.model_first
                && nothing
                && !question
                && !change_requested
                && !change_words(input)
                && (todo_words(input)
                    || original.kind != "task"
                    || original.fields.contains_key("due")
                    || truthy(original.fields.get("every")))
            {
                let text = "Check it, then press Save.";
                return Some(card(text, vec![original.clone()], true));
            }
            // "read my groceries note": "I read it" is no answer, the note itself is.
            let notes: Vec<&&Record> = mine.iter().filter(|r| kind(r) == "note").collect();
            if let [note] = notes.as_slice()
                && proposals.is_empty()
                && agent_plan.is_none()
                && settings.is_empty()
                && runs.iter().all(|run| *run == Run::OpenNotes)
                && read_out(input)
            {
                let list = note.get("checklist").and_then(Value::as_array);
                let inside: Vec<String> = std::iter::once(trim(string(note, "body")).to_owned())
                    .chain(list.into_iter().flatten().map(|c| {
                        let mark = if truthy(c.get("done")) { "✓" } else { "○" };
                        format!("{mark} {}", show(c.get("text")))
                    }))
                    .filter(|line| !line.is_empty())
                    .collect();
                let inside = inside.join("\n");
                let told = plain_words(&turn.reply, &refs).to_lowercase();
                if !inside.is_empty() && !told.contains(&first16(&inside, 20).to_lowercase()) {
                    return Some(said(format!("{}\n{inside}", record_name(note)), true));
                }
            }
            // Never let "done!" stand when nothing was changed.
            if nothing && !question && (change_requested || !turn.change.is_empty()) {
                let mut reply = no_action(true);
                if !skipped_text.is_empty() {
                    reply.text = format!("Nothing was changed.{skipped_text}");
                }
                return Some(reply);
            }
            let trashes = agent_plan
                .iter()
                .flat_map(|p| &p.changes)
                .any(|c| c.step.action == "trash");
            let words = if trashes {
                "Delete this? Confirm below.".to_owned()
            } else if other_day || corrected {
                // The model's words may name the wrong day or amount.
                "Done.".to_owned()
            } else {
                let named = plain_words(&turn.reply, &refs);
                if named.is_empty() {
                    "Done.".into()
                } else {
                    named
                }
            };
            return Some(Reply {
                proposals,
                agent_plan,
                runs,
                settings,
                ..said(words + &skipped_text, true)
            });
        }
        // The model only kept looking: a question is answered from the records, never with raw search lines.
        if last_look.is_empty() {
            return None;
        }
        let found = last_look != "nothing found";
        let text = match (found, question) {
            (true, _) => lines_of(&last_look),
            (false, true) => rule_answer(input, &given, f, env),
            (false, false) => "Nothing found.".into(),
        };
        Some(said(text, true))
    }
}

fn step(action: &'static str, target: &str, when: Option<String>, value: Option<String>) -> Step {
    Step {
        action,
        target: target.to_owned(),
        when,
        value,
        field: None,
    }
}

fn look_json(look: &Look) -> String {
    let mut inner = Map::new();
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
    json!({ "look": inner }).to_string()
}

/// The model's short refs ("note r1") and job names ("open_money") in plain words.
fn plain_words(reply: &str, refs: &Refs) -> String {
    let named = js!(i r"\b(?:note |task |bill )?r(\d{1,3})\b").replace_with(reply, |found| {
        let number = found.rsplit(['r', 'R']).next().unwrap_or_default();
        refs.get(&format!("r{number}"))
            .map_or_else(|| found.to_owned(), record_name)
    });
    js!(r"\b(?:open|sms|drive|calendar)_[a-z]+\b").replace_with(&named, |found| {
        let Some(run) = Run::named(found) else {
            return found.to_owned();
        };
        let screen = match run {
            Run::OpenToday => "Today screen",
            Run::OpenTasks => "Tasks screen",
            Run::OpenMoney => "Money screen",
            Run::OpenNotes => "Notes screen",
            Run::OpenCalendar => "Calendar screen",
            Run::OpenSettings => "Settings screen",
            Run::SmsScan => "SMS check",
            Run::Backup => "backup",
            Run::DriveBackup => "Drive backup",
            Run::CalendarSync => "Calendar sync",
        };
        screen.to_owned()
    })
}

fn minute(value: Option<f64>) -> Option<f64> {
    value.map(|at| round(at / 60e3))
}

fn same_field(mine: Option<&Value>, theirs: Option<&Value>) -> bool {
    match (mine.and_then(Value::as_f64), theirs.and_then(Value::as_f64)) {
        (Some(a), Some(b)) => a == b,
        _ => mine == theirs,
    }
}

/// The same new thing: kind of record, amount and time agree. A detail the model left out is not a disagreement.
fn same_card(mine: &Proposal, theirs: &Proposal) -> bool {
    let (a, b) = (&mine.fields, &theirs.fields);
    let agrees = |key: &str| b.get(key).is_none() || same_field(a.get(key), b.get(key));
    let at = |fields: &Record| minute(fields.get("due").and_then(Value::as_f64));
    mine.kind == theirs.kind
        && agrees("kind")
        && agrees("amount")
        && (b.get("due").is_none() || at(a) == at(b))
}

/// Whether the model's changes do what the rules already did.
fn same_change(quick: &Reply, changes: &[PlannedChange]) -> bool {
    let on = |records: &[Record], ok: &dyn Fn(&PlannedChange) -> bool| {
        changes
            .iter()
            .all(|c| records.iter().any(|r| id(r) == id(&c.record)) && ok(c))
    };
    if let Some(repay) = &quick.repay_plan {
        return on(&repay.entries, &|_| true); // the exact sum is the rules' job
    }
    if let Some(task) = &quick.task_plan {
        return on(&task.choices, &|c| match task.change {
            TaskChange::Complete => c.step.action == "complete",
            TaskChange::Reschedule { due } => {
                let patched = c.patch.as_ref().and_then(|p| p.get("due"));
                let theirs = c.due.map(|d| d as f64).or(patched.and_then(Value::as_f64));
                minute(theirs) == minute(Some(due as f64))
            }
        });
    }
    if let Some(plan) = &quick.record_plan {
        let does: &[&str] = match plan.action.operation.as_str() {
            "rename" => &["rename", "set"],
            "append_note" => &["append", "set"],
            "trash" => &["trash"],
            _ => &[],
        };
        return on(&plan.matches, &|c| does.contains(&c.step.action));
    }
    false
}

/// The rules answered at once; the model now reads the same request on its own. Returns what it understood only when
/// that is something else, for the user to choose. Sums, settings and app jobs said plainly get no second look.
/// `records` are the ones from before the rules' change.
pub fn second_opinion(
    input: &str,
    records: &[&Record],
    history: &[ChatMessage],
    quick: &Reply,
    model: &dyn Model,
    env: &Env,
) -> Option<Reply> {
    let changes_records = quick
        .record_plan
        .as_ref()
        .is_some_and(|plan| plan.action.operation != "find");
    if quick.used_model
        || (quick.proposals.is_empty()
            && quick.task_plan.is_none()
            && quick.repay_plan.is_none()
            && !changes_records)
    {
        return None;
    }
    let mut theirs = ask(input, records, history, true, model, env);
    if !theirs.used_model || theirs.empty {
        return None;
    }
    // Someone's udhaar, a birthday or a thing's place is that one only if its name was said. A bill, task or medicine
    // may be meant by other words ("kiraya" is Rent), but not to rename it or write in its notes.
    let writes = |s: &Step| {
        s.action == "rename"
            || s.action == "append"
            || js!(i r"^(?:title|name|notes?|body|text)$")
                .test(s.field.as_deref().unwrap_or_default())
    };
    // When both made the same new card, a change to some other unnamed record on top of it is a stray.
    let same_cards = !quick.proposals.is_empty()
        && quick.proposals.len() == theirs.proposals.len()
        && quick
            .proposals
            .iter()
            .zip(&theirs.proposals)
            .all(|(a, b)| same_card(a, b));
    let mut changes = Vec::new();
    if let Some(plan) = theirs.agent_plan.take() {
        changes = plan.changes;
        changes.retain(|c| {
            named_in(&c.record, input)
                || (!same_cards
                    && !["expense", "date", "item"].contains(&kind(&c.record))
                    && !writes(&c.step))
        });
        if !changes.is_empty() {
            theirs.agent_plan = Some(AgentPlan {
                changes: changes.clone(),
                skipped: plan.skipped,
            });
        }
    }
    if !changes.is_empty() {
        let same = theirs.proposals.is_empty() && same_change(quick, &changes);
        return (!same).then_some(theirs);
    }
    if !theirs.proposals.is_empty() {
        return (!same_cards && !quick.proposals.is_empty()).then_some(theirs);
    }
    if !theirs.settings.is_empty() || !theirs.runs.is_empty() {
        return Some(theirs);
    }
    // Only words: worth showing when the user asked something and got a card instead of an answer.
    let asks = js!(i r"\?|\b(?:kya|kab|kaha\w*|kidhar|kidhr|kitn[aei]|kaun\w*|kons[aei]|kaise|kyu\w*|what|when|where|how|which|who|why)\b").test(input);
    (!quick.proposals.is_empty() && asks && !trim(&theirs.text).is_empty()).then_some(theirs)
}

/// Replies in the older format (`{"add":…,"action":…,"reminder":…}`) or plain text.
fn legacy_reply(out: &str, request: &Request, records: &[&Record], env: &Env) -> Reply {
    let input = request.input.as_str();
    let question = request.question;
    let parsed = out
        .find('{')
        .zip(out.rfind('}'))
        .and_then(|(start, end)| out.get(start..end + 1))
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| {
            ember_vault::rules::model_reply(&value).and_then(|r| serde_json::to_value(r).ok())
        });
    let Some(j) = parsed else {
        // Unreadable JSON is never shown to the user as the answer.
        if request.change_requested {
            return no_action(true);
        }
        if js!(r"[{}`]").test(out) {
            return said("I did not understand that. Try other words.", true);
        }
        let proposals = if question {
            Vec::new()
        } else {
            vec![env.proposal(input)]
        };
        return card(trim(out), proposals, true);
    };
    let duration = js!(i r"\b(?:\d{1,5}|one|two|three|four|five|six|seven|eight|nine|ten|half|ek|do|teen|chaar|paanch|das|aadha|aadhe|dedh)\b");
    if let Some(reminder) = j.get("reminder").filter(|r| r.is_object())
        && !question
        && duration.test(input)
    {
        let seconds = reminder["afterSeconds"].as_i64().unwrap_or(0);
        let due = env.now + seconds * 1000;
        let mut fields = Record::new();
        let title = trim(reminder["title"].as_str().unwrap_or_default());
        fields.insert("title".into(), title.into());
        fields.insert("due".into(), due.into());
        fields.insert("remind".into(), true.into());
        fields.insert("repeat".into(), "none".into());
        let proposal = Proposal {
            kind: "task".into(),
            fields,
            summary: format!("Task — remind {}", when_text(due as f64, env.zone)),
        };
        return card("Check the time, then press Save.", vec![proposal], true);
    }
    let action = j.get("action").filter(|a| a.is_object()).map(|a| {
        let text = |key: &str| a.get(key).and_then(Value::as_str).map(str::to_owned);
        ModelAction {
            operation: text("operation").unwrap_or_default(),
            query: text("query").unwrap_or_default(),
            kind: text("kind"),
            value: text("value"),
        }
    });
    let plan = action
        .filter(|a| a.operation == "find" || !question)
        .and_then(|a| plan_record_action(&a, records, input));
    if let Some(plan) = plan {
        return action_reply(plan, true);
    }
    let added: Vec<String> = j["proposals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.as_str().map(str::to_owned))
        .collect();
    if request.change_requested || (!question && reminder_request().test(input) && added.is_empty())
    {
        return no_action(true);
    }
    let proposals = if question {
        Vec::new()
    } else {
        as_proposals(&added, env)
    };
    if let Some(original) = &request.original
        && !question
        && proposals.is_empty()
        && todo_words(input)
    {
        return card("Check it, then press Save.", vec![original.clone()], true);
    }
    card(j["reply"].as_str().unwrap_or_default(), proposals, true)
}

#[cfg(test)]
mod question_tests {
    #[test]
    fn questions_need_no_question_mark() {
        for asked in [
            "passport kaha hai",
            "passport kaha rakha hai",
            "mummy ka birthday kab hai",
            "aaj kitna kharch hua",
            "wifi ka password kya hai",
        ] {
            assert!(super::is_question(asked), "{asked}");
        }
        for told in [
            "doctor se puchna kab aana hai",
            "doodh lana hai",
            "kal bank jaana hai",
            "yaad dilana ki meeting kab hai",
        ] {
            assert!(!super::is_question(told), "{told}");
        }
    }
}
