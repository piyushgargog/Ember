//! The one bar for everything: it says what your words would add, and finds what is already there.
use std::sync::Arc;

use ember_core::{
    Record,
    ai::{Proposal, Reply},
    parse::fmt_when,
    search::search_records,
    today::{number, text},
};
use gpui_kit::{component::{Sizable as _, input::Input}, prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;
use serde_json::Value;

use crate::{Ember, talk::steps, theme::*, ui::*};

const FOUND: usize = 5;

/// What Enter would do with the words in the bar.
pub struct Idea {
    pub reply: Reply,
    pub found: Vec<Arc<Record>>,
}

/// The type's icon and name in the side menu.
pub fn face(kind: &str) -> (&'static str, &'static str) {
    match kind {
        "task" => ("tasks", "Task"),
        "note" => ("notes", "Note"),
        "bill" => ("receipt", "Bill"),
        "date" => ("cake", "Date"),
        "vault" => ("vault", "Vault"),
        "item" => ("place", "Where is it"),
        "expense" => ("money", "Money"),
        "med" => ("pill", "Medicine"),
        _ => ("notes", "Record"),
    }
}

fn detail(record: &Record, zone: &TimeZone) -> String {
    use ember_core::format::money;
    let on = |field: &str| day(time_of(record, field), zone);
    match text(record, "type") {
        "task" if flag(record, "done") => "Done".into(),
        "task" => number(record, "due").filter(|due| *due != 0).map(|due| fmt_when(due, zone)).unwrap_or_else(|| "No time".into()),
        "bill" => format!("{}due {}", record.get("amount").and_then(Value::as_f64).map(|amount| format!("{}, ", money(amount))).unwrap_or_default(), on("due")),
        "date" => on("date"),
        "vault" => text(record, "username").to_owned(),
        "item" => text(record, "place").to_owned(),
        "expense" => format!("{}, {}", money(amount(record, "amount")), on("at")),
        _ => String::new(),
    }
}

/// "Mummy ko call" and "Thu, 24 Dec, 5:00 pm": what a proposal would add, and when or where.
pub fn said(proposal: &Proposal, zone: &TimeZone) -> (String, String) {
    let mut record = proposal.fields.clone();
    record.insert("type".into(), proposal.kind.clone().into());
    match name_of(&record) {
        "" => (proposal.summary.clone(), String::new()),
        name if record.contains_key("every") => (name.to_owned(), proposal.summary.clone()),
        name => (name.to_owned(), detail(&record, zone)),
    }
}

impl Ember {
    /// Reads the bar again after every key.
    pub(crate) fn think(&mut self, cx: &mut Context<Self>) {
        let words = self.fields.ask.read(cx).value().trim().to_owned();
        self.choice = 0;
        self.idea = (!words.is_empty()).then(|| {
            let found = self.with(|vault| {
                vault.records().map(|records| {
                    let hits = search_records(records.values().map(|record| &**record), &words, FOUND);
                    hits.iter().filter_map(|hit| records.get(text(hit, "id")).cloned()).collect()
                })
            });
            Idea { reply: self.preview(&words), found: found.unwrap_or_default() }
        });
        cx.notify();
    }

    pub(crate) fn clear_ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.idea = None;
        self.choice = 0;
        self.fields.ask.update(cx, |ask, cx| ask.set_value("", window, cx));
        cx.notify();
    }

    /// Up and down move through the list over the bar.
    fn ask_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some(idea) = &self.idea else { return };
        let last = idea.found.len();
        self.choice = match event.keystroke.key.as_str() {
            "up" => self.choice.checked_sub(1).unwrap_or(last),
            "down" if self.choice < last => self.choice + 1,
            "down" => 0,
            _ => return,
        };
        cx.stop_propagation();
        cx.notify();
    }

    /// Enter in the bar. `look` opens the new record first instead of adding it at once.
    pub(crate) fn ask_entered(&mut self, look: bool, window: &mut Window, cx: &mut Context<Self>) {
        // The words may have changed after the last look at them.
        let choice = self.choice;
        self.think(cx);
        let Some(idea) = self.idea.take() else { return };
        if let Some(record) = choice.checked_sub(1).and_then(|n| idea.found.get(n)) {
            let id = text(record, "id").to_owned();
            self.clear_ask(window, cx);
            return self.open_record(&id, window, cx);
        }
        let words = self.fields.ask.read(cx).value().trim().to_owned();
        self.clear_ask(window, cx);
        match idea.reply.proposals.into_iter().next() {
            Some(proposal) if look => self.new_record(&proposal.kind, proposal.fields, window, cx),
            _ => self.send(words, window, cx),
        }
    }

    fn ideas(&self, idea: &Idea, cx: &mut Context<Self>) -> Div {
        let zone = TimeZone::system();
        let row = |n: usize, symbol: &'static str, title: SharedString, note: SharedString, end: SharedString| {
            let on = self.choice == n;
            div().id(("idea", n)).flex().items_center().gap_3().px_3().h(px(46.)).rounded(px(10.)).cursor_pointer()
                .when(on, |row| row.bg(rgb(LINE)))
                .when(!on, |row| row.hover(|row| row.bg(rgba(0x2e282280))))
                .child(icon(symbol, 17., if on && n == 0 { EMBER } else { ASH }))
                .child(div().flex_1().min_w_0().truncate().child(title))
                .when(!note.is_empty(), |row| row.child(div().max_w(px(260.)).truncate().text_size(px(13.)).text_color(rgb(ASH)).child(note)))
                .child(div().flex_none().text_size(px(12.)).text_color(rgb(DIM)).child(end))
        };
        let first = match idea.reply.proposals.as_slice() {
            [proposal] => {
                let (name, more) = said(proposal, &zone);
                row(0, "plus", format!("Add {}: {name}", face(&proposal.kind).1.to_lowercase()).into(), more.into(), "Enter adds, Ctrl+Enter opens it first".into())
            }
            _ => match steps(&idea.reply).as_slice() {
                // A question, or nothing the rules know: the answer itself, as far as it fits on one line.
                [] => row(0, "wand", idea.reply.text.split_whitespace().collect::<Vec<_>>().join(" ").into(), "".into(), "Enter".into()),
                [step] => row(0, "wand", step.clone().into(), "".into(), "Enter".into()),
                steps => row(0, "wand", steps.join(", ").into(), "".into(), format!("Enter does all {}", steps.len()).into()),
            },
        };
        let add = first
            .on_click(cx.listener(|this, _, window, cx| {
                this.choice = 0;
                this.ask_entered(false, window, cx);
            }));
        let found = idea.found.iter().enumerate().map(|(n, record)| {
            let (symbol, name) = face(text(record, "type"));
            row(n + 1, symbol, name_of(record).to_owned().into(), detail(record, &zone).into(), name.into()).on_click(cx.listener(move |this, _, window, cx| {
                this.choice = n + 1;
                this.ask_entered(false, window, cx);
            }))
        });
        div().p(px(6.)).rounded(px(14.)).bg(rgb(PANEL)).border_1().border_color(rgb(EDGE)).flex().flex_col().gap(px(2.))
            .shadow(vec![BoxShadow { color: rgba(0x00000080).into(), offset: point(px(0.), px(8.)), blur_radius: px(24.), spread_radius: px(0.), inset: false }])
            .child(add).children(found)
    }

    pub(crate) fn ask_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let note = self.notice.as_ref().map(|notice| (notice.words.clone(), notice.undo.is_some()));
        div().flex_none().relative().px(px(28.)).pb_5().pt_2().flex().flex_col()
            .child(
                div().h(px(26.)).flex().items_center().gap_3().text_size(px(13.)).text_color(rgb(SOFT))
                    .when_some(self.problem.clone(), |line, problem| {
                        line.child(div().min_w_0().truncate().text_color(rgb(KILN)).child(problem)).child(div().id("seen").flex_none().cursor_pointer().child(icon("close", 14., DIM)).on_click(cx.listener(|this, _, _, cx| {
                            this.problem = None;
                            cx.notify();
                        })))
                    })
                    .when_some(note.filter(|_| self.problem.is_none() && self.idea.is_none()), |line, (words, undo)| {
                        line.child(div().min_w_0().truncate().child(words)).when(undo, |line| {
                            line.child(div().id("undo").flex_none().cursor_pointer().font_weight(FontWeight::SEMIBOLD).text_color(rgb(GLOW)).child("Undo").on_click(cx.listener(|this, _, _, cx| this.undo_last(cx))))
                        })
                    })
                    .when(self.gemma_reads() && !self.answered && self.idea.is_none(), |line| line.child(div().flex_none().text_color(rgb(DIM)).child("Gemma is checking…"))),
            )
            .child(
                div().capture_key_down(cx.listener(Self::ask_key)).flex().items_center().h(px(50.)).pl_2().pr_4().rounded(px(14.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE))
                    .child(div().flex_1().child(Input::new(&self.fields.ask).appearance(false).large()))
                    .children(self.mic(cx))
                    .child(div().text_size(px(12.)).text_color(rgb(DIM)).child("Ctrl+K")),
            )
            .when_some(self.talk_panel(cx).filter(|_| self.idea.is_none()), |bar, panel| bar.child(div().absolute().left(px(28.)).right(px(28.)).bottom(px(76.)).occlude().child(panel)))
            .when_some(self.idea.as_ref(), |bar, idea| bar.child(div().absolute().left(px(28.)).right(px(28.)).bottom(px(76.)).occlude().child(self.ideas(idea, cx))))
    }
}
