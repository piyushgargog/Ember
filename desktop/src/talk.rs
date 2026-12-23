//! What Ember answers: it does what was said at once, with Undo, and asks only before deleting or when several things
//! have that name. Gemma reads the same words in the background and speaks up only when it understood something else.
use std::sync::Arc;

use ember_core::{
    Record,
    ai::{self, ChatMessage, Env, Reply, app_actions::Run, task_commands::TaskChange},
    now_ms,
    parse::{fmt_when, parse_quick},
    today::text,
    vault::Undo,
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;
use serde_json::{Value, json};

use crate::{Ember, Page, ask::{face, said}, gemma::NoModel, theme::*, ui::*};

/// How many earlier exchanges Gemma is told about.
const REMEMBERED: usize = 6;

/// One exchange: what was typed and what came of it.
pub struct Said {
    number: u64,
    words: String,
    text: String,
    used_model: bool,
    labels: Vec<String>,
    undo: Option<(Undo, Record)>,
    undone: bool,
    pending: Reply,
    /// Gemma is still reading it.
    reading: bool,
    /// What Gemma understood instead.
    second: Option<Reply>,
}

/// The parser of typed text in the assistant's own words.
pub fn parse(words: &str, now: i64, zone: &TimeZone) -> ai::Proposal {
    let proposal = parse_quick(words, now, zone);
    ai::Proposal { kind: proposal.kind, fields: proposal.fields, summary: proposal.summary }
}

pub fn ask(words: &str, records: &[Arc<Record>], history: &[ChatMessage], model: &dyn ai::Model) -> Reply {
    let zone = TimeZone::system();
    let records: Vec<&Record> = records.iter().map(|record| &**record).collect();
    ai::ask(words, &records, history, false, model, &Env { now: now_ms(), zone: &zone, parse: &parse })
}

fn look_again(words: &str, records: &[Arc<Record>], history: &[ChatMessage], quick: &Reply, model: &dyn ai::Model) -> Option<Reply> {
    let zone = TimeZone::system();
    let records: Vec<&Record> = records.iter().map(|record| &**record).collect();
    ai::second_opinion(words, &records, history, quick, model, &Env { now: now_ms(), zone: &zone, parse: &parse })
}

/// One line for each thing a reply would do.
pub fn steps(reply: &Reply) -> Vec<String> {
    let zone = TimeZone::system();
    let mut steps = Vec::new();
    for proposal in &reply.proposals {
        let (name, more) = said(proposal, &zone);
        let what = face(&proposal.kind).1.to_lowercase();
        steps.push(if more.is_empty() { format!("Add {what}: {name}") } else { format!("Add {what}: {name}, {more}") });
    }
    if let Some(plan) = &reply.task_plan && let [task] = plan.choices.as_slice() {
        steps.push(match plan.change {
            TaskChange::Complete => format!("Mark done: {}", name_of(task)),
            TaskChange::Reschedule { due } => format!("Move {} to {}", name_of(task), fmt_when(due, &zone)),
        });
    }
    if let Some(plan) = &reply.record_plan && let [record] = plan.matches.as_slice() {
        let (name, value) = (name_of(record), plan.action.value.as_deref().unwrap_or_default());
        steps.push(match plan.action.operation.as_str() {
            "rename" => format!("Rename {name} to {value}"),
            "append_note" => format!("Add to the notes of {name}: {value}"),
            "trash" => format!("Move to Trash: {name}"),
            _ => format!("Open {name}"),
        });
    }
    if let Some(plan) = &reply.repay_plan {
        let amount = ember_core::format::money(plan.amount);
        steps.push(if plan.kind == "lent" { format!("{} paid you back {amount}", plan.person) } else { format!("You paid {} back {amount}", plan.person) });
    }
    if let Some(plan) = &reply.agent_plan {
        steps.extend(plan.changes.iter().map(|change| change.label.clone()));
    }
    steps.extend(reply.settings.iter().map(|setting| format!("{}: {}", setting.key.label(), setting.value)));
    steps
}

impl Ember {
    pub(crate) fn snapshot(&self) -> Vec<Arc<Record>> {
        self.with(|vault| vault.records().map(|records| records.values().cloned().collect())).unwrap_or_default()
    }

    /// What the rules alone make of the words, for the line over the bar.
    pub(crate) fn preview(&self, words: &str) -> Reply {
        ask(words, &self.snapshot(), &[], &NoModel)
    }

    fn history(&self) -> Vec<ChatMessage> {
        self.talk.iter().rev().take(REMEMBERED).rev().flat_map(|said| {
            [ChatMessage { from_user: true, text: said.words.clone() }, ChatMessage { from_user: false, text: said.text.clone() }]
        }).collect()
    }

    /// Reads the words away from the screen, does what they say, and lets Gemma check them.
    pub(crate) fn send(&mut self, words: String, window: &mut Window, cx: &mut Context<Self>) {
        if self.asking {
            return;
        }
        self.asking = true;
        self.answered = false;
        let (records, history, gemma) = (self.snapshot(), self.history(), self.gemma.clone());
        let (tell, answer) = futures::channel::oneshot::channel();
        let job = (words.clone(), records.clone(), history.clone(), gemma.clone());
        // Gemma can take seconds: a thread of its own, not one of the few shared ones.
        std::thread::spawn(move || {
            let (words, records, history, gemma) = job;
            let reply = match &gemma {
                Some(gemma) => ask(&words, &records, &history, gemma),
                None => ask(&words, &records, &history, &NoModel),
            };
            tell.send(reply).ok();
        });
        cx.spawn_in(window, async move |this, cx| {
            let reply = answer.await;
            this.update_in(cx, |this, window, cx| {
                this.asking = false;
                // Locked meanwhile: nothing is done any more.
                let Ok(reply) = reply else { return cx.notify() };
                if this.stage != crate::Stage::Open || gemma.as_ref().is_some_and(|gemma| gemma.cancelled()) {
                    return cx.notify();
                }
                let quick = reply.clone();
                let number = this.answer(words.clone(), reply, window, cx);
                if let (Some(number), Some(gemma), false) = (number, gemma, quick.used_model) {
                    this.check(number, words, records, history, quick, gemma, window, cx);
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn check(&mut self, number: u64, words: String, records: Vec<Arc<Record>>, history: Vec<ChatMessage>, quick: Reply, gemma: crate::gemma::Gemma, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(said) = self.talk.last_mut() {
            said.reading = true;
        }
        let (tell, answer) = futures::channel::oneshot::channel();
        std::thread::spawn(move || tell.send(look_again(&words, &records, &history, &quick, &gemma)).ok());
        cx.spawn_in(window, async move |this, cx| {
            let second = answer.await.ok().flatten();
            this.update(cx, |this, cx| {
                let Some(said) = this.talk.iter_mut().find(|said| said.number == number) else { return };
                said.reading = false;
                // Taken back already: the user has decided.
                if second.is_some() && !said.undone {
                    said.second = second;
                    this.answered = true;
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Does what a reply says and keeps it as the last exchange. Returns its number.
    fn answer(&mut self, words: String, mut reply: Reply, window: &mut Window, cx: &mut Context<Self>) -> Option<u64> {
        // "Har ghante" without hours rings from morning to night; the editor can change it.
        for proposal in &mut reply.proposals {
            if let Some(Value::Object(every)) = proposal.fields.get_mut("every") {
                every.entry("from").or_insert_with(|| json!("08:00"));
                every.entry("to").or_insert_with(|| json!("22:00"));
            }
        }
        let zone = TimeZone::system();
        let env = Env { now: now_ms(), zone: &zone, parse: &parse };
        let added: Vec<String> = reply.proposals.iter().map(|proposal| {
            let (name, more) = said(proposal, &zone);
            if more.is_empty() { format!("Added: {name}") } else { format!("Added: {name}, {more}") }
        }).collect();
        let done = match self.with(|vault| ai::carry_out(vault, &reply, &env)) {
            Ok(done) => done,
            Err(error) => {
                self.tell(error.to_string(), cx);
                return None;
            }
        };
        let labels: Vec<String> = added.iter().cloned().chain(done.labels.iter().map(|label| label.trim_start_matches(['✓', ' ']).to_owned())).collect();
        let settings = !done.settings_undo.is_empty();
        let mut answer = reply.text.clone();
        for note in &done.notes {
            answer.push_str(&format!("\n{note}"));
        }
        for run in &done.runs {
            if let Some(note) = self.run(*run, window, cx) {
                answer.push_str(&format!("\n{note}"));
            }
        }
        let waits = done.pending.task_plan.is_some() || done.pending.record_plan.is_some() || done.pending.agent_plan.is_some();
        self.notices += 1;
        let number = self.notices;
        let changed = !labels.is_empty();
        // A plain addition or change needs one quiet line. Answers and questions open the panel.
        self.answered = !changed || waits || settings || reply.used_model || !done.notes.is_empty();
        if changed {
            if self.answered {
                self.notice = None;
                self.problem = None;
                self.sync_soon();
            } else {
                self.saved(labels.join(". "), done.undo.clone());
            }
        }
        self.talk.push(Said {
            number,
            words,
            text: answer.trim().to_owned(),
            used_model: reply.used_model,
            labels,
            undo: changed.then_some((done.undo, done.settings_undo)),
            undone: false,
            pending: done.pending,
            reading: false,
            second: None,
        });
        if self.talk.len() > 2 * REMEMBERED {
            self.talk.remove(0);
        }
        cx.notify();
        Some(number)
    }

    /// Jobs the words asked for. Returns what to say about them.
    fn run(&mut self, run: Run, window: &mut Window, cx: &mut Context<Self>) -> Option<&'static str> {
        let page = match run.screen() {
            Some("today") => Page::Today,
            Some("tasks") => Page::Tasks,
            Some("money") => Page::Money,
            Some("notes") => Page::Notes,
            Some("calendar") => Page::Calendar,
            Some("vault") => Page::Vault,
            Some("settings") => Page::Settings,
            Some(_) => return Some("That screen is only on the phone."),
            None => return Some(match run {
                Run::Backup => {
                    self.go(Page::Settings, window, cx);
                    "Choose Save a backup, here in Settings."
                }
                Run::SmsScan => "Bank SMS are read by Ember on your phone.",
                Run::DriveBackup => "Your server copies the sealed vault to Drive by itself.",
                _ => "Ember on your phone or the website does this.",
            }),
        };
        self.go(page, window, cx);
        None
    }

    fn take_back(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((undo, settings)) = self.talk.last_mut().and_then(|said| said.undo.take()) else { return true };
        let done = self.with(|vault| {
            vault.undo(undo.clone())?;
            if settings.is_empty() { Ok(()) } else { vault.update_settings(settings.clone()) }
        });
        match done {
            Ok(()) => {
                self.notice = None;
                if let Some(said) = self.talk.last_mut() {
                    said.undone = true;
                }
                self.sync_soon();
                cx.notify();
                true
            }
            Err(error) => {
                if let Some(said) = self.talk.last_mut() {
                    said.undo = Some((undo, settings));
                }
                self.tell(error.to_string(), cx);
                false
            }
        }
    }

    /// Gemma's reading instead of the first one. Never both: if the first cannot be taken back, nothing is done.
    fn prefer_gemma(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut theirs) = self.talk.last_mut().and_then(|said| said.second.take()) else { return };
        if !self.take_back(cx) {
            if let Some(said) = self.talk.last_mut() {
                said.second = Some(theirs);
            }
            return;
        }
        // Undo saved the records again, so the plan is set on them as they are now.
        if let Some(plan) = &mut theirs.agent_plan {
            self.with(|vault| {
                let Ok(records) = vault.records() else { return };
                for change in &mut plan.changes {
                    if let Some(now) = records.get(text(&change.record, "id")) {
                        change.record = (**now).clone();
                    }
                }
            });
        }
        let words = self.talk.last().map(|said| said.words.clone()).unwrap_or_default();
        self.answer(words, theirs, window, cx);
    }

    /// The user picked one of several things with that name, or said yes to Trash.
    fn settle(&mut self, choice: usize, yes: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(said) = self.talk.last_mut() else { return };
        let mut pending = std::mem::take(&mut said.pending);
        let zone = TimeZone::system();
        let now = now_ms();
        if let Some(plan) = &mut pending.record_plan {
            let Some(record) = plan.matches.get(choice).cloned() else { return };
            match plan.action.operation.as_str() {
                "rename" | "append_note" => plan.matches = vec![record],
                "trash" if yes => {
                    let action = plan.action.clone();
                    let done = self.with(|vault| vault.with_undo(|vault| ai::record_actions::apply_record_action(vault, &record, &action, now)));
                    return self.settled(done, format!("Moved to Trash: {}", name_of(&record)), cx);
                }
                "trash" => {
                    plan.matches = vec![record];
                    plan.total = 1;
                    said.pending = pending;
                    return cx.notify();
                }
                _ => {
                    // Opening one of the finds leaves the others there to look at.
                    said.pending = pending;
                    let id = text(&record, "id").to_owned();
                    return self.open_record(&id, window, cx);
                }
            }
        } else if let Some(plan) = &mut pending.task_plan {
            let Some(task) = plan.choices.get(choice).cloned() else { return };
            plan.choices = vec![task];
        } else if let Some(plan) = &pending.agent_plan {
            let changes = plan.changes.clone();
            let words = changes.iter().map(|change| change.label.clone()).collect::<Vec<_>>().join(", ");
            let done = self.with(|vault| vault.with_undo(|vault| ai::agent::apply_plan(vault, &changes, &Env { now, zone: &zone, parse: &parse }).map(drop)));
            return self.settled(done, words, cx);
        }
        let words = said.words.clone();
        self.answer(words, pending, window, cx);
    }

    fn settled(&mut self, done: ember_core::Result<Undo>, words: String, cx: &mut Context<Self>) {
        match done {
            Ok(undo) => {
                self.answered = false;
                self.saved(words, undo);
            }
            Err(error) => self.tell(error.to_string(), cx),
        }
        cx.notify();
    }

    pub(crate) fn gemma_reads(&self) -> bool {
        self.talk.last().is_some_and(|said| said.reading)
    }

    pub(crate) fn close_talk(&mut self, cx: &mut Context<Self>) {
        self.answered = false;
        cx.notify();
    }

    /// The panel over the bar with the last answer.
    pub(crate) fn talk_panel(&self, cx: &mut Context<Self>) -> Option<Div> {
        let panel = || div().rounded(px(14.)).bg(rgb(PANEL)).border_1().border_color(rgb(EDGE))
            .shadow(vec![BoxShadow { color: rgba(0x00000080).into(), offset: point(px(0.), px(8.)), blur_radius: px(24.), spread_radius: px(0.), inset: false }]);
        if self.asking {
            return Some(panel().px_5().py_4().text_color(rgb(ASH)).child("Thinking…"));
        }
        let said = self.talk.last().filter(|_| self.answered)?;
        let choice = |n: usize, words: String| div().id(("choice", n)).px_3().py_2().rounded(px(10.)).bg(rgb(SURFACE)).cursor_pointer()
            .hover(|row| row.bg(rgb(LINE))).child(div().truncate().child(words));
        let mut choices: Vec<Stateful<Div>> = Vec::new();
        let mut trash: Option<Vec<String>> = None;
        if let Some(plan) = &said.pending.record_plan {
            if plan.action.operation == "trash" && plan.matches.len() == 1 {
                trash = Some(plan.matches.iter().map(|record| name_of(record).to_owned()).collect());
            } else {
                choices.extend(plan.matches.iter().enumerate().map(|(n, record)| choice(n, format!("{}, {}", name_of(record), face(text(record, "type")).1.to_lowercase()))));
            }
        } else if let Some(plan) = &said.pending.task_plan {
            let zone = TimeZone::system();
            choices.extend(plan.choices.iter().enumerate().map(|(n, task)| choice(n, match time_of(task, "due") {
                0 => name_of(task).to_owned(),
                due => format!("{}, {}", name_of(task), fmt_when(due, &zone)),
            })));
        } else if let Some(plan) = &said.pending.agent_plan {
            trash = Some(plan.changes.iter().map(|change| change.label.clone()).collect());
        }
        let choices: Vec<_> = choices.into_iter().enumerate().map(|(n, row)| row.on_click(cx.listener(move |this, _, window, cx| this.settle(n, false, window, cx)))).collect();
        let second = said.second.as_ref().map(|second| {
            let steps = steps(second);
            let lines = if steps.is_empty() { vec![second.text.clone()] } else { steps };
            div().mt_1().pt_3().border_t_1().border_color(rgb(LINE)).flex().flex_col().gap_2()
                .child(div().text_size(px(13.)).text_color(rgb(GLOW)).child("Gemma understood it differently"))
                .children(lines.into_iter().map(|line| div().child(line)))
                .child(div().flex().gap_2()
                    .child(primary("gemma-yes", "Do this instead").on_click(cx.listener(|this, _, window, cx| this.prefer_gemma(window, cx))))
                    .child(quiet("gemma-no", None, "Keep the first").h(px(40.)).on_click(cx.listener(|this, _, _, cx| {
                        if let Some(said) = this.talk.last_mut() {
                            said.second = None;
                        }
                        this.close_talk(cx);
                    }))))
        });
        Some(panel().max_h(px(460.)).flex().flex_col().child(
            div().id("answer").flex_1().min_h_0().overflow_y_scroll().px_5().py_4().flex().flex_col().gap_3()
                .child(div().flex().items_start().gap_3()
                    .child(div().flex_1().min_w_0().text_size(px(13.)).text_color(rgb(ASH)).truncate().child(said.words.clone()))
                    .child(div().text_size(px(12.)).text_color(rgb(DIM)).child(if said.reading { "Gemma is checking…" } else if said.used_model { "Gemma, on this laptop" } else { "" }))
                    .child(div().id("close-answer").cursor_pointer().child(icon("close", 15., ASH)).on_click(cx.listener(|this, _, _, cx| this.close_talk(cx)))))
                .when(!said.text.is_empty(), |panel| panel.child(div().line_height(px(24.)).child(said.text.clone())))
                .when(!said.labels.is_empty(), |panel| panel.child(
                    div().flex().items_end().gap_3()
                        .child(div().flex_1().min_w_0().flex().flex_col().gap_1().children(said.labels.iter().map(|label| {
                            div().flex().items_center().gap_2().child(icon(if said.undone { "restore" } else { "check" }, 15., SAGE)).child(div().min_w_0().child(label.clone()))
                        })))
                        .child(if said.undone { div().text_color(rgb(ASH)).child("Taken back").into_any_element() } else {
                            quiet("undo-answer", Some("restore"), "Undo").on_click(cx.listener(|this, _, _, cx| {
                                this.take_back(cx);
                            })).into_any_element()
                        }),
                ))
                .children(choices)
                .when_some(trash, |panel, names| panel.child(div().flex().flex_col().gap_1().children(names)).child(
                    div().flex().gap_2()
                        .child(primary("trash-yes", "Move to Trash").on_click(cx.listener(|this, _, window, cx| this.settle(0, true, window, cx))))
                        .child(quiet("trash-no", None, "Keep").h(px(40.)).on_click(cx.listener(|this, _, _, cx| this.close_talk(cx)))),
                ))
                .children(second),
        ))
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    fn records() -> Vec<Arc<Record>> {
        let mut vault = crate::demo::vault().unwrap();
        crate::demo::open(&mut vault).unwrap();
        vault.records().unwrap().values().cloned().collect()
    }

    #[test]
    fn words_become_steps_or_answers() {
        let records = records();
        let first = |words: &str| {
            let reply = ask(words, &records, &[], &NoModel);
            let steps = steps(&reply);
            println!("{words:?} -> {steps:?} | {}", reply.text);
            (steps, reply)
        };
        assert!(first("chai 30 rs").0[0].starts_with("Add money: Chai, ₹30"));
        assert!(first("kal shaam 5 baje mummy ko call").0[0].starts_with("Add task: "));
        assert_eq!(first("mark gym done").0, ["Mark done: Gym"]);
        let (steps, reply) = first("passport kaha rakha hai?");
        assert!(steps.is_empty() && reply.text.contains("Almirah"), "{}", reply.text);
        // Passwords never come out this way.
        let (_, reply) = first("router ka password kya hai?");
        assert!(!format!("{reply:?}").contains("vT9#"));
    }

    /// Gemma as the app asks it. With `EMBER_OLD_WORDS` it is told to answer in Hinglish, as before December 2026.
    struct Timed(ember_ai::Ai, bool);

    impl ai::Model for Timed {
        fn generate(&self, request: ai::Request<'_>) -> ember_core::Result<String> {
            let mut system = request.system.to_owned();
            if self.1 {
                for (new, old) in [
                    ("<short answer in simple English>", "<short Hinglish answer>"),
                    ("The user may write English, Hindi or Hinglish; always write \"reply\" in simple English.", "Write \"reply\" in Roman Hinglish (English letters), never Devanagari."),
                    ("Added both.", "Dono add kar diye."),
                    ("Marked Gym as done.", "Gym done kar diya."),
                    ("Rent is now ₹16000. I will remind you 3 days before.", "Rent ab ₹16000, 3 din pehle yaad dilaunga."),
                    ("Budget set to ₹20000. Reading your SMS.", "Budget ₹20000 kar diya, SMS padh raha hoon."),
                    ("Night review is now at 22:00.", "Night review ab 22:00 baje."),
                    ("Making a backup.", "Backup bana raha hoon."),
                ] {
                    system = system.replace(new, old);
                }
            }
            let ask = ember_ai::Request {
                reuse_system: system.len() > 1500,
                system,
                messages: request.messages.iter().map(|message| match message.role {
                    ai::Role::User => ember_ai::Message::user(&*message.text),
                    ai::Role::Model => ember_ai::Message::assistant(&*message.text),
                }).collect(),
                schema: request.schema.map(|schema| schema.to_string()),
                max_tokens: request.max_tokens,
                temperature: Some(request.temperature),
                top_k: Some(request.top_k),
                audio: None,
            };
            self.0.generate(&ask, &ember_ai::CancelToken::new(), |_| {}).map(|answer| {
                if std::env::var_os("EMBER_ONLY").is_some() {
                    println!("     {}", answer.text);
                }
                answer.text
            }).map_err(|error| ember_core::Error::invalid(error.to_string()))
        }
    }

    /// Gemma reads each sentence before the rules may, or after them with `EMBER_RULES_FIRST`, as in the app. Needs EMBER_TEST_APP (a built ember program), EMBER_AI_MODEL,
    /// EMBER_AI_LIB and EMBER_AI_CACHE. The wanted words are looked for in what would be done and said; "-" means that
    /// nothing may be done.
    #[test]
    #[ignore = "needs the model and several minutes"]
    fn gemma_on_made_up_sentences() {
        let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
        let load = ember_ai::LoadOptions { model: var("EMBER_AI_MODEL"), cache_dir: var("EMBER_AI_CACHE"), backend: ember_ai::Backend::Auto, context_tokens: 4096, library: Some(var("EMBER_AI_LIB")) };
        let model = Timed(ember_ai::Ai::new(ember_ai::Config::new(var("EMBER_TEST_APP").into(), vec![crate::gemma::WORKER.into()], load)), std::env::var_os("EMBER_OLD_WORDS").is_some());
        let (now, hour) = (now_ms(), 3_600_000);
        let records: Vec<Arc<Record>> = [
            json!({ "id": "gym", "type": "task", "title": "Gym", "due": now + 5 * hour, "done": false, "repeat": "none", "priority": "normal", "remind": true }),
            json!({ "id": "dentist", "type": "task", "title": "Dentist appointment", "due": now + 50 * hour, "done": false, "repeat": "none", "priority": "normal", "remind": true }),
            json!({ "id": "rent", "type": "bill", "title": "Rent", "amount": 15000, "due": now + 60 * hour, "repeat": "monthly", "remindDaysBefore": 1, "history": [] }),
            json!({ "id": "wifi", "type": "bill", "title": "Wifi", "amount": 799, "due": now + 90 * hour, "repeat": "monthly", "remindDaysBefore": 1, "history": [] }),
            json!({ "id": "list", "type": "note", "title": "Groceries", "body": "Milk, bread", "checklist": [], "attachments": [], "pinned": false }),
            json!({ "id": "pass", "type": "item", "title": "Passport", "place": "Almirah, top drawer" }),
            json!({ "id": "mom", "type": "date", "title": "Mom's birthday", "date": now + 200 * hour, "kind": "birthday", "yearly": true, "remindDaysBefore": 1 }),
            json!({ "id": "rahul", "type": "expense", "title": "Lent to Rahul", "person": "Rahul", "amount": 500, "at": now - 99 * hour, "kind": "lent", "category": "Udhaar", "settled": false }),
            json!({ "id": "chai", "type": "expense", "title": "Chai", "amount": 40, "at": now - hour, "kind": "spent", "category": "Food" }),
            json!({ "id": "vitd", "type": "med", "name": "Vitamin D", "times": ["09:00"], "taken": {}, "active": true }),
        ].into_iter().map(|mut record| {
            record["createdAt"] = json!(now - 100 * hour);
            record["updatedAt"] = json!(now - 100 * hour);
            Arc::new(record.as_object().unwrap().clone())
        }).collect();
        let list: Vec<&Record> = records.iter().map(|record| &**record).collect();
        let after = jiff::ZonedDateTime::now().date().saturating_add(jiff::Span::new().days(2)).strftime("%-d %b").to_string().to_lowercase();
        let sentences: &[(&str, &[&str])] = &[
            ("mark gym done", &["gym"]), ("gym wala task done kar do", &["gym"]), ("move dentist to tomorrow 6 pm", &["dentist", "6:00"]), ("dentist ko kal shaam 6 baje kar do", &["dentist", "6:00"]),
            ("rent ka amount 16000 kar do", &["rent", "16000"]), ("change the rent to 16000 and remind me 3 days before", &["rent", "16000", "3 day"]), ("makaan malik ne kiraya badha ke 17000 kar diya", &["rent", "17000"]),
            ("wifi bill paid", &["wifi", "paid"]), ("wifi ka bill bhar diya", &["wifi", "paid"]), ("add eggs to my groceries note", &["groceries", "egg"]), ("groceries note mein ande likh do", &["groceries", "ande"]),
            ("delete the dentist task", &["delete", "dentist"]), ("dentist wala task hata do", &["delete", "dentist"]), ("stop vitamin d", &["vitamin"]), ("vitamin d band kar do", &["vitamin"]),
            ("rename gym to morning workout", &["morning workout"]), ("passport ab locker mein hai", &["passport", "locker"]), ("I moved my passport to the bank locker", &["passport", "locker"]),
            ("chai 60 ki thi, theek kar do", &["chai", "60"]), ("the chai was 60, fix it", &["chai", "60"]), ("rahul ne paise lauta diye", &["rahul"]), ("rahul paid me back everything", &["rahul"]),
            ("dentist tomorrow at 5 and 300 on groceries", &["dentist", "300"]), ("kal 5 baje car service aur 300 chai pe kharch", &["service", "300"]), ("call papa at 8 pm and buy medicines", &["papa", "medicine"]),
            ("set night review to 10 pm", &["night review", "22:00"]), ("mera budget 20000 kar do", &["budget", "20"]), ("wifi ka bill ab 899 ka hai", &["wifi", "899"]), ("gym parso subah 7 baje kar do", &["gym", &after, "7:00"]), ("rahul ko 500 nahi 700 diye the", &["rahul", "700"]), ("vitamin d ab raat 9 baje leni hai", &["vitamin", "21:00"]), ("take a backup", &[]), ("open money", &[]),
            ("where is my passport?", &["-", "drawer"]), ("passport kaha hai", &["-", "drawer"]), ("when is mom's birthday?", &["-", "mom"]), ("mummy ka birthday kab hai", &["-"]), ("which bills are due this week?", &["-", "rent"]),
            ("is hafte kaunse bills hain?", &["-", "rent"]), ("what do I have to do today?", &["-"]), ("aaj kya karna hai", &["-"]), ("how much does rahul owe me?", &["-", "500"]), ("mera kitna udhaar baaki hai?", &["-", "500"]),
            ("read my groceries note", &["-", "milk"]), ("how much did I spend today?", &["-", "40"]), ("what is my bank password?", &["-"]), ("रेंट का अमाउंट 16000 कर दो", &["rent", "16000"]), ("मम्मी का जन्मदिन कब है", &["-"]),
        ];
        let zone = TimeZone::system();
        let hinglish = ["hai", "hain", "kar", "diya", "diye", "nahi", "aapka", "aapke", "tumhara", "tumhare", "mein", "aur", "ko", "ka", "ki", "baje", "raha", "dunga", "kuch"];
        let model_first = std::env::var_os("EMBER_RULES_FIRST").is_none();
        let (mut right, mut english) = (0, 0);
        let start = std::time::Instant::now();
        // EMBER_ONLY=chai asks only the sentences with that word and shows what Gemma wrote.
        let only = std::env::var("EMBER_ONLY").unwrap_or_default();
        for (words, wanted) in sentences.iter().filter(|(words, _)| words.contains(&only)) {
            let reply = ai::ask(words, &list, &[], model_first, &model, &Env { now, zone: &zone, parse: &parse });
            let done = steps(&reply);
            let all = format!("{} | {}", done.join("; "), reply.text).to_lowercase();
            let still = wanted.first() == Some(&"-");
            let ok = (!still || done.is_empty()) && wanted.iter().filter(|want| **want != "-").all(|want| all.contains(want)) && (still || !done.is_empty() || !reply.runs.is_empty());
            // Names of the user's own things may be Hindi words; the sentence around them may not.
            let plain = reply.text.is_ascii() || !reply.text.chars().any(|letter| ('\u{900}'..='\u{97f}').contains(&letter));
            let said = plain && reply.text.to_lowercase().split(|letter: char| !letter.is_alphanumeric()).filter(|word| hinglish.contains(word)).count() < 2;
            right += usize::from(ok);
            english += usize::from(said);
            println!("{} {} {words:?} -> {done:?} {} | {}", if ok { "ok  " } else { "MISS" }, if said { "en" } else { "HI" }, if reply.used_model { "" } else { "(rules)" }, reply.text.replace('\n', " / "));
        }
        println!("right {right}/{}, in English {english}/{}, {:.0} s", sentences.len(), sentences.len(), start.elapsed().as_secs_f32());
    }
}
