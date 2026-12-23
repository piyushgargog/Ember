//! The screens that are plain lists: tasks, notes, important dates, medicines, "Where is it" and the trash.
use std::sync::Arc;

use ember_core::{
    Record, Vault,
    actions::day_key,
    every::{Every, every_label, with_window},
    now_ms,
    today::{date_occurrence, day_start, local, number, text},
};
use gpui_kit::{component::input::Input, prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;
use serde_json::Value;

use crate::{Ember, theme::*, ui::*};

pub const DAY: i64 = 86_400_000;

#[derive(Clone, Copy, PartialEq, Default)]
pub enum TaskTab {
    #[default]
    Scheduled,
    Anytime,
    Done,
}

/// Every word of the search is somewhere in the text.
pub fn has_words(text: &str, words: &str) -> bool {
    let text = text.to_lowercase();
    words.to_lowercase().split_whitespace().all(|word| text.contains(word))
}

fn joined<'a>(record: &'a Record, field: &str, part: impl Fn(&'a Value) -> Option<&'a str>) -> String {
    let list = record.get(field).and_then(Value::as_array);
    list.map(|list| list.iter().filter_map(part).collect::<Vec<_>>().join(" ")).unwrap_or_default()
}

/// The next midnight, also on days that are not 24 hours long.
fn next_day(start: i64, zone: &TimeZone) -> i64 {
    day_start(start + 36 * 3_600_000, zone)
}

/// Whole days from today to `ms`.
pub fn days_until(ms: i64, now: i64, zone: &TimeZone) -> i64 {
    let (then, today) = (local(ms, zone).date(), local(now, zone).date());
    today.until(then).map_or(0, |span| i64::from(span.get_days()))
}

fn task_line(task: &Record, now: i64, zone: &TimeZone) -> Line {
    let done = flag(task, "done");
    let due = number(task, "due").filter(|due| *due != 0);
    let mut note: Vec<String> = Vec::new();
    if let Some(due) = due {
        note.push(due_label(due, now, zone));
    }
    if let Some(every) = task.get("every").filter(|_| !done).and_then(|every| serde_json::from_value::<Every>(every.clone()).ok()) {
        note.push(every_label(&with_window(&every)));
    }
    let repeat = text(task, "repeat");
    if !repeat.is_empty() && repeat != "none" {
        note.push(repeat.to_owned());
    }
    Line {
        note: note.join(", ").into(),
        note_color: due.filter(|due| !done && *due < now).map(|_| KILN),
        lead: Lead::Tick { done, high: text(task, "priority") == "high" },
        struck: done,
        ..Line::of(task)
    }
}

impl Ember {
    /// Records of one type that are not in the trash.
    pub(crate) fn all(&self, kind: &str) -> Vec<Arc<Record>> {
        self.with(|vault| vault.live(kind).map(|records| records.cloned().collect())).unwrap_or_default()
    }

    /// The top of a page: its name, one quiet line, and what can be added.
    pub(crate) fn page(&self, title: &'static str, under: impl Into<SharedString>, side: impl IntoElement) -> Div {
        let under: SharedString = under.into();
        div().flex_1().min_w_0().min_h_0().flex().flex_col().px(px(28.)).child(
            div().flex_none().flex().items_start().gap_3().pb_4()
                .child(div().flex_1().min_w_0().child(heading(title)).when(!under.is_empty(), |top| top.child(div().text_color(rgb(ASH)).child(under))))
                .child(side),
        )
    }

    pub(crate) fn add_button(&self, kind: &'static str, word: &'static str, cx: &mut Context<Self>) -> Stateful<Div> {
        quiet("add", Some("plus"), word).mt_1().on_click(cx.listener(move |this, _, window, cx| this.new_record(kind, Record::default(), window, cx)))
    }

    pub(crate) fn search_box(&self) -> Div {
        div().flex_none().mb_2().flex().items_center().h(px(40.)).pl_3().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(LINE))
            .child(icon("search", 16., DIM))
            .child(div().flex_1().child(Input::new(&self.search).appearance(false)))
    }

    pub(crate) fn searched(&self, cx: &App) -> String {
        self.search.read(cx).value().trim().to_owned()
    }

    pub(crate) fn tasks_page(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let tasks = self.all("task");
        let open: Vec<&Arc<Record>> = tasks.iter().filter(|task| !flag(task, "done")).collect();
        let high = |task: &Record| text(task, "priority") == "high";
        let due = |task: &Record| time_of(task, "due");
        let mut lines = Vec::new();
        let mut group = |title: &str, list: Vec<&Arc<Record>>| {
            if !list.is_empty() {
                lines.push(Line::group(title.to_owned()));
                lines.extend(list.iter().map(|task| task_line(task, now, &zone)));
            }
        };
        let nothing = match self.task_tab {
            TaskTab::Scheduled => {
                let tomorrow = next_day(day_start(now, &zone), &zone);
                let after = next_day(tomorrow, &zone);
                group("Again and again", open.iter().filter(|task| task.contains_key("every")).copied().collect());
                let mut timed: Vec<_> = open.iter().filter(|task| due(task) != 0 && !task.contains_key("every")).copied().collect();
                timed.sort_by_key(|task| (due(task), !high(task)));
                for (title, from, to) in [("Overdue", i64::MIN, now), ("Today", now, tomorrow), ("Tomorrow", tomorrow, after), ("Later", after, i64::MAX)] {
                    group(title, timed.iter().filter(|task| (from..to).contains(&due(task))).copied().collect());
                }
                "Nothing scheduled. Add a task with a time, like “bank tomorrow at 10 am”."
            }
            TaskTab::Anytime => {
                let mut list: Vec<_> = open.iter().filter(|task| due(task) == 0 && !task.contains_key("every")).copied().collect();
                list.sort_by_key(|task| (!high(task), -time_of(task, "updatedAt")));
                group("Whenever you get to it", list);
                "No tasks without a date. Tasks you add without a time land here."
            }
            TaskTab::Done => {
                let mut list: Vec<_> = tasks.iter().filter(|task| flag(task, "done")).collect();
                list.sort_by_key(|task| -time_of(task, "doneAt"));
                group("Completed", list);
                "Completed tasks show up here."
            }
        };
        let under = if open.is_empty() { String::new() } else { format!("{} open", open.len()) };
        self.page("Tasks", under, self.add_button("task", "New task", cx))
            .child(choices("task-tab", &[(TaskTab::Scheduled, "Scheduled"), (TaskTab::Anytime, "Anytime"), (TaskTab::Done, "Done")], self.task_tab, cx, |this, tab, _, _| this.task_tab = tab).flex_none())
            .map(|page| if lines.is_empty() { page.child(empty(nothing)) } else { page.child(self.lines("tasks", lines, cx)) })
    }

    pub(crate) fn notes_page(&self, cx: &mut Context<Self>) -> Div {
        let mut notes = self.all("note");
        notes.sort_by_key(|note| (!flag(note, "pinned"), -time_of(note, "updatedAt")));
        let (any, words) = (!notes.is_empty(), self.searched(cx));
        let lines: Vec<Line> = notes.iter().filter(|note| {
            let secret = flag(note, "secret");
            let items = joined(note, "checklist", |item| item["text"].as_str());
            words.is_empty() || has_words(&format!("{} {} {} {items}", text(note, "title"), if secret { "" } else { text(note, "body") }, joined(note, "tags", Value::as_str)), &words)
        }).map(|note| {
            let mut about: Vec<String> = Vec::new();
            let body = text(note, "body").split_whitespace().collect::<Vec<_>>().join(" ");
            if flag(note, "secret") {
                about.push("Secret".into());
            } else if !body.is_empty() {
                about.push(body.chars().take(160).collect());
            }
            let items = note.get("checklist").and_then(Value::as_array).cloned().unwrap_or_default();
            if !items.is_empty() {
                about.push(format!("{} of {} done", items.iter().filter(|item| item["done"] == true).count(), items.len()));
            }
            match count(note, "attachments") {
                0 => {}
                1 => about.push("1 file".into()),
                n => about.push(format!("{n} files")),
            }
            let tags = joined(note, "tags", Value::as_str);
            let lead = if flag(note, "pinned") { Lead::Icon("pin", GLOW) } else if flag(note, "secret") { Lead::Icon("lock", ASH) } else { Lead::Icon("notes", DIM) };
            Line { note: about.join(if text(note, "body").trim_end().ends_with(['.', '!', '?', '।']) { " " } else { ", " }).into(), value: tags.split_whitespace().take(3).map(|tag| format!("#{tag}")).collect::<Vec<_>>().join(" ").into(), value_color: Some(DIM), lead, ..Line::of(note) }
        }).collect();
        self.page("Notes", "", self.add_button("note", "New note", cx))
            .when(any, |page| page.child(self.search_box()))
            .map(|page| match lines.is_empty() {
                true if any => page.child(empty(format!("Nothing matches “{words}”."))),
                true => page.child(empty("No notes yet. Type “Note: ” and your words in the bar below.")),
                false => page.child(self.lines("notes", lines, cx)),
            })
    }

    pub(crate) fn dates_page(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let mut dates: Vec<_> = self.all("date").into_iter().map(|date| (date_occurrence(&date, now, &zone), date)).collect();
        dates.sort_by_key(|(at, _)| *at);
        let lines: Vec<Line> = dates.iter().map(|(at, date)| {
            let left = days_until(*at, now, &zone);
            let symbol = match text(date, "kind") {
                "birthday" => "cake",
                "anniversary" => "heart",
                "expiry" => "hourglass",
                _ => "calendar",
            };
            let when = match left {
                ..0 => "Passed".to_owned(),
                0 => "Today".to_owned(),
                1 => "Tomorrow".to_owned(),
                _ => format!("in {left} days"),
            };
            Line { note: local(*at, &zone).strftime("%A, %-d %B").to_string().into(), value: when.into(), value_color: Some(if left == 0 { GLOW } else { ASH }), lead: Lead::Icon(symbol, if left == 0 { GLOW } else { DIM }), ..Line::of(date) }
        }).collect();
        self.page("Dates", "Birthdays, anniversaries and renewals", self.add_button("date", "New date", cx)).map(|page| {
            if lines.is_empty() { page.child(empty("Nothing here yet. Ember reminds you before each date you add.")) } else { page.child(self.lines("dates", lines, cx)) }
        })
    }

    pub(crate) fn items_page(&self, cx: &mut Context<Self>) -> Div {
        let mut items = self.all("item");
        items.sort_by_key(|item| text(item, "title").to_lowercase());
        let (any, words) = (!items.is_empty(), self.searched(cx));
        let lines: Vec<Line> = items.iter()
            .filter(|item| words.is_empty() || has_words(&format!("{} {} {}", text(item, "title"), text(item, "place"), text(item, "notes")), &words))
            .map(|item| {
                let place = text(item, "place");
                Line { note: if place.is_empty() { "No place saved".into() } else { place.to_owned().into() }, lead: Lead::Icon("place", DIM), ..Line::of(item) }
            })
            .collect();
        self.page("Where is it", "Where you kept things", self.add_button("item", "New place", cx))
            .when(any, |page| page.child(self.search_box()))
            .map(|page| match lines.is_empty() {
                true if any => page.child(empty(format!("Nothing matches “{words}”."))),
                true => page.child(empty("Tell Ember where you kept something, like “passport is in the top drawer”.")),
                false => page.child(self.lines("items", lines, cx)),
            })
    }

    pub(crate) fn meds_page(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let today = day_key(now, &zone);
        let mut meds = self.all("med");
        meds.sort_by_key(|med| (!flag(med, "active"), text(med, "name").to_lowercase()));
        let lines: Vec<Line> = meds.iter().map(|med| {
            let active = flag(med, "active");
            let mut line = Line { note: if active { text(med, "dose").to_owned().into() } else { "Paused".into() }, lead: Lead::Icon("pill", DIM), faded: !active, ..Line::of(med) };
            for time in med.get("times").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|_| active) {
                let slot = format!("{today} {time}");
                let taken = med.get("taken").and_then(|taken| taken.get(&slot)).is_some_and(|at| at.as_f64().is_some_and(|at| at > 0.));
                line = line.act(if taken { Act::None } else { Act::Dose(slot) }, taken.then_some("check"), short_time(time));
            }
            line
        }).collect();
        let under = if meds.iter().any(|med| flag(med, "active")) { "Click a time when you take that dose" } else { "" };
        self.page("Medicines", under, self.add_button("med", "New medicine", cx)).map(|page| {
            if lines.is_empty() { page.child(empty("No medicines yet. Add one with its times and Ember reminds you for each dose.")) } else { page.child(self.lines("meds", lines, cx)) }
        })
    }

    pub(crate) fn trash_page(&self, cx: &mut Context<Self>) -> Div {
        let now = now_ms();
        let mut gone: Vec<Arc<Record>> = self.with(|vault: &mut Vault| vault.records().map(|records| records.values().filter(|record| time_of(record, "deletedAt") > 0).cloned().collect())).unwrap_or_default();
        gone.sort_by_key(|record| -time_of(record, "deletedAt"));
        let lines: Vec<Line> = gone.iter().map(|record| {
            let left = (30 - (now - time_of(record, "deletedAt")) / DAY).max(0);
            let kind = crate::editor::type_name(text(record, "type"));
            let line = Line { note: format!("{}{}, {left} days left", kind[..1].to_uppercase(), &kind[1..]).into(), fixed: true, ..Line::of(record) };
            if self.purging.as_deref() == Some(text(record, "id")) {
                line.act(Act::Purge, Some("trash"), "Delete forever").act(Act::Keep, None, "Keep")
            } else {
                line.act(Act::Restore, Some("restore"), "Restore").act(Act::AskPurge, Some("trash"), "")
            }
        }).collect();
        self.page("Trash", "Deleted for good after 30 days", div())
            .map(|page| if lines.is_empty() { page.child(empty("Trash is empty.")) } else { page.child(self.lines("trash", lines, cx)) })
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn tasks_say_when_and_how_often() {
        let zone = TimeZone::get("Asia/Kolkata").unwrap();
        let at = |text: &str| text.parse::<jiff::civil::DateTime>().unwrap().to_zoned_datetime(zone.clone()).unwrap().timestamp().as_millisecond();
        let now = at("2026-12-23T15:00");
        let task = |value: Value| value.as_object().unwrap().clone();
        let late = task_line(&task(serde_json::json!({ "id": "a", "title": "Gym", "due": at("2026-12-23T07:00"), "repeat": "daily" })), now, &zone);
        assert_eq!((late.note.as_ref(), late.note_color), ("7:00 am, daily", Some(KILN)));
        let again = task_line(&task(serde_json::json!({ "id": "b", "title": "Paani", "every": { "minutes": 60 } })), now, &zone);
        assert_eq!(again.note.as_ref(), "Every 1 hour, 8 am–10 pm");
        assert_eq!([at("2026-12-24T00:05"), at("2026-12-23T23:59"), at("2026-12-22T23:59")].map(|ms| days_until(ms, now, &zone)), [1, 0, -1]);
        assert!(has_words("Passport almari ke UPAR", "upar pass") && !has_words("Passport", "pass x"));
    }
}
