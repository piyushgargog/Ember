//! The panel that edits one record. Only the fields the user touched are saved, on top of the newest version, so an
//! edit that arrived from the phone meanwhile is kept.
use std::{collections::HashMap, sync::Arc};

use ember_core::{Record, now_ms, parse::{CATEGORIES, blank, category_name}, today::{local, number, text}};
use gpui_kit::{
    component::{
        Sizable as _,
        date_picker::{DatePicker, DatePickerState},
        input::{Input, InputEvent, InputState, Textarea, TextareaState},
        switch::Switch,
        time_field::{HourCycle, TimePrecision},
    },
    prelude::FluentBuilder as _,
    *,
};
use jiff::{civil, tz::TimeZone};
use serde_json::{Value, json};

use crate::{Ember, theme::*, ui::*};

/// A file larger than this would be slow to seal and to sync.
const MAX_FILE: u64 = 40 * 1024 * 1024;
const LETTERS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+?";

type Choices = &'static [(&'static str, &'static str)];

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Line,
    Area,
    Number,
    When,
    Day,
    Pick(Choices),
    Category,
    Toggle,
    Times,
    Tags,
    Password,
    Secret,
    Checklist,
    Files,
    Every,
}

struct Field {
    key: &'static str,
    label: &'static str,
    kind: Kind,
    hint: &'static str,
}

const fn field(key: &'static str, label: &'static str, kind: Kind, hint: &'static str) -> Field {
    Field { key, label, kind, hint }
}

const REPEAT: Kind = Kind::Pick(&[("none", "Once"), ("daily", "Daily"), ("weekly", "Weekly"), ("monthly", "Monthly"), ("yearly", "Yearly")]);
const SHARE: Field = field("shareWithCalendar", "Share title and time with Google Calendar", Kind::Toggle, "");

/// The same fields as `app/src/components/Editor.tsx`.
fn fields(kind: &str) -> &'static [Field] {
    use Kind::*;
    match kind {
        "task" => &const { [
            field("title", "Title", Line, "What needs doing?"), field("due", "When", When, "No time"), field("remind", "Remind me", Toggle, ""),
            field("repeat", "Repeat", REPEAT, ""), field("every", "Remind again and again", Every, ""),
            field("priority", "Priority", Pick(&[("low", "Low"), ("normal", "Normal"), ("high", "High")]), ""), field("notes", "Notes", Area, ""), SHARE,
        ] },
        "note" => &const { [
            field("title", "Title", Line, ""), field("body", "Note", Area, ""), field("checklist", "Checklist", Checklist, "Add item"),
            field("tags", "Tags", Tags, "Separate with commas"), field("attachments", "Photos and files", Files, ""), field("pinned", "Pin to Today", Toggle, ""),
            field("secret", "Secret (never shown to AI)", Toggle, ""),
        ] },
        "bill" => &const { [
            field("title", "Bill", Line, "Bijli, Jio recharge, Rent"), field("amount", "Amount (₹)", Number, ""), field("due", "Next due", When, ""),
            field("repeat", "Repeat", REPEAT, ""), field("remindDaysBefore", "Remind days before", Number, ""), field("notes", "Notes (account number, how to pay)", Area, ""), SHARE,
        ] },
        "date" => &const { [
            field("title", "Title", Line, "Maa's birthday, bike insurance"), field("date", "Date", Day, ""),
            field("kind", "Type", Pick(&[("birthday", "Birthday"), ("anniversary", "Anniversary"), ("expiry", "Expiry or renewal"), ("other", "Other")]), ""),
            field("yearly", "Every year", Toggle, ""), field("remindDaysBefore", "Remind days before", Number, ""), field("notes", "Notes and gift ideas", Area, ""), SHARE,
        ] },
        "vault" => &const { [
            field("title", "Name", Line, "Gmail, SBI netbanking, Aadhaar"),
            field("kind", "Type", Pick(&[("login", "Login"), ("id", "ID number"), ("document", "Document"), ("other", "Other")]), ""),
            field("username", "Username or email", Line, ""), field("password", "Password", Password, ""), field("url", "Website or app", Line, ""),
            field("number", "ID or account number", Secret, ""), field("expires", "Expires on", Day, "Never"),
            field("expiryNoticeDays", "Remind this many days before", Number, "30"), field("notes", "Notes", Area, ""), field("attachments", "Document photos and PDFs", Files, ""),
        ] },
        "item" => &const { [
            field("title", "What", Line, "Passport, spare keys"), field("place", "Where is it kept", Line, "Top drawer of the wardrobe"), field("notes", "Notes", Area, ""),
            field("attachments", "Photo of the place", Files, ""),
        ] },
        "expense" => &const { [
            field("title", "What", Line, ""), field("amount", "Amount (₹)", Number, ""),
            field("kind", "Type", Pick(&[("spent", "Spent"), ("income", "Income"), ("lent", "Lent"), ("borrowed", "Borrowed")]), ""), field("category", "Category", Category, ""),
            field("at", "When", When, ""), field("person", "Person (lent or borrowed)", Line, ""), field("dueBy", "Return by", When, "No date"),
            field("settled", "Settled or returned", Toggle, ""),
        ] },
        "med" => &const { [
            field("name", "Medicine", Line, ""), field("dose", "Dose", Line, "1 tablet after food"), field("times", "Times every day (24 hour, separate with commas)", Times, "09:00, 21:00"),
            field("active", "Active", Toggle, ""), field("notes", "Notes and doctor", Area, ""),
        ] },
        _ => &[],
    }
}

pub fn type_name(kind: &str) -> &'static str {
    match kind {
        "task" => "task",
        "note" => "note",
        "bill" => "bill",
        "date" => "important date",
        "vault" => "vault item",
        "item" => "place",
        "expense" => "entry",
        "med" => "medicine",
        _ => "record",
    }
}

enum Widget {
    Line(Entity<InputState>),
    Area(Entity<TextareaState>),
    When(Entity<DatePickerState>),
}

#[derive(Clone)]
enum Picture {
    Loading,
    Shown(Arc<Image>),
    /// Not a picture, or it is not on this laptop yet.
    None,
}

pub struct Editor {
    /// The record as it was when the panel opened.
    before: Record,
    draft: Record,
    new: bool,
    widgets: HashMap<&'static str, Widget>,
    /// The daily window of "Remind again and again".
    hours: [Entity<InputState>; 2],
    item: Entity<InputState>,
    shown: Vec<&'static str>,
    pictures: HashMap<String, Picture>,
    /// Closing was asked for with changes that are not saved.
    leaving: bool,
    problem: Option<SharedString>,
    _inputs: Vec<Subscription>,
}

/// A number as JavaScript would write it: 799, not 799.0.
fn plain(n: f64) -> Value {
    if n.fract() == 0. && n.abs() < 9e15 { json!(n as i64) } else { json!(n) }
}

/// "₹1,299.50" typed by hand as a number; nothing usable means the field is empty.
fn typed_number(typed: &str) -> Option<Value> {
    let digits: String = typed.chars().filter(|c| c.is_ascii_digit() || *c == '.').collect();
    digits.parse::<f64>().ok().filter(|n| n.is_finite()).map(plain)
}

fn typed_times(typed: &str) -> Vec<String> {
    let mut times: Vec<String> = typed
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter_map(|time| {
            let (hour, minute) = time.split_once(':')?;
            let right = (1..=2).contains(&hour.len()) && minute.len() == 2;
            let (hour, minute) = (hour.parse::<u8>().ok()?, minute.parse::<u8>().ok()?);
            (right && hour < 24 && minute < 60).then(|| format!("{hour:02}:{minute:02}"))
        })
        .collect();
    times.sort();
    times.dedup();
    times
}

fn typed_tags(typed: &str) -> Vec<String> {
    typed.split(',').map(str::trim).filter(|tag| !tag.is_empty()).map(str::to_owned).collect()
}

fn list_text(value: Option<&Value>) -> String {
    let list = value.and_then(Value::as_array);
    list.map(|list| list.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default()
}

fn wall(ms: i64, zone: &TimeZone) -> civil::DateTime {
    let time = local(ms, zone).datetime();
    civil::DateTime::from_parts(time.date(), civil::time(time.hour(), time.minute(), 0, 0))
}

fn set(record: &mut Record, key: &str, value: Option<Value>) {
    match value {
        Some(value) => drop(record.insert(key.into(), value)),
        None => drop(record.shift_remove(key)),
    }
}

/// What the user changed, on top of the newest version of the record.
fn on_top(before: &Record, draft: &Record, newest: &Record) -> Record {
    let mut out = newest.clone();
    for key in before.keys().chain(draft.keys()) {
        if before.get(key) != draft.get(key) {
            set(&mut out, key, draft.get(key).cloned());
        }
    }
    out
}

fn new_password() -> ember_core::Result<String> {
    let mut out = String::with_capacity(20);
    // Bytes past the last whole round of the alphabet are thrown away, so every character is equally likely.
    let fair = 256 - 256 % LETTERS.len();
    while out.len() < 20 {
        for byte in ember_core::crypto::random::<32>()?.iter() {
            if usize::from(*byte) < fair && out.len() < 20 {
                out.push(char::from(LETTERS[usize::from(*byte) % LETTERS.len()]));
            }
        }
    }
    Ok(out)
}

fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "webm" => "audio/webm",
        _ => "application/octet-stream",
    }
}

fn picture_format(mime: &str) -> Option<ImageFormat> {
    Some(match mime {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        "image/webp" => ImageFormat::Webp,
        "image/gif" => ImageFormat::Gif,
        "image/bmp" => ImageFormat::Bmp,
        _ => return None,
    })
}

fn files(record: &Record) -> Vec<Value> {
    record.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default()
}

impl Editor {
    pub fn id(&self) -> &str {
        text(&self.before, "id")
    }

    fn open(record: Record, new: bool, window: &mut Window, cx: &mut Context<Ember>) -> Self {
        let zone = TimeZone::system();
        let mut widgets = HashMap::new();
        let mut inputs = Vec::new();
        for field in fields(text(&record, "type")) {
            let value = record.get(field.key);
            let line = |start: String, secret: bool, window: &mut Window, cx: &mut Context<Ember>| {
                cx.new(|cx| InputState::new(window, cx).placeholder(field.hint).masked(secret).default_value(start))
            };
            let widget = match field.kind {
                Kind::Line => Widget::Line(line(text(&record, field.key).to_owned(), false, window, cx)),
                Kind::Password | Kind::Secret => Widget::Line(line(text(&record, field.key).to_owned(), true, window, cx)),
                Kind::Number => Widget::Line(line(value.and_then(Value::as_f64).map(|n| plain(n).to_string()).unwrap_or_default(), false, window, cx)),
                Kind::Times | Kind::Tags => Widget::Line(line(list_text(value), false, window, cx)),
                Kind::Area => {
                    let start = text(&record, field.key).to_owned();
                    let most = if field.key == "body" { 22 } else { 8 };
                    Widget::Area(cx.new(|cx| TextareaState::new(window, cx).auto_grow(if field.key == "body" { 6 } else { 2 }, most).default_value(start)))
                }
                Kind::When | Kind::Day => {
                    let at = number(&record, field.key).map(|ms| wall(ms, &zone));
                    let state = cx.new(|cx| {
                        let state = DatePickerState::new(window, cx);
                        let mut state = if field.kind == Kind::Day {
                            state.date_format("%a, %-d %b %Y")
                        } else {
                            state.date_format("%a, %-d %b %Y, %-I:%M %P").time_precision(TimePrecision::Minute).hour_cycle(HourCycle::H12).default_time(civil::time(9, 0, 0, 0))
                        };
                        if let Some(at) = at {
                            state.set_date_time(at, window, cx);
                        }
                        state
                    });
                    Widget::When(state)
                }
                _ => continue,
            };
            if let Widget::Line(state) = &widget {
                inputs.push(cx.subscribe_in(state, window, |this: &mut Ember, _, event: &InputEvent, window, cx| {
                    if let InputEvent::PressEnter { .. } = event {
                        this.save_editor(window, cx);
                    }
                }));
            }
            widgets.insert(field.key, widget);
        }
        let hour = |key: &str, other: &str| record.get("every").and_then(|every| every[key].as_str()).unwrap_or(other).to_owned();
        let hours = [hour("from", "08:00"), hour("to", "22:00")].map(|start| cx.new(|cx| InputState::new(window, cx).default_value(start)));
        let item = cx.new(|cx| InputState::new(window, cx).placeholder("Add item"));
        inputs.push(cx.subscribe_in(&item, window, |this: &mut Ember, item, event: &InputEvent, window, cx| {
            if !matches!(event, InputEvent::PressEnter { .. }) {
                return;
            }
            let words = item.read(cx).value().trim().to_owned();
            let (Some(editor), false) = (&mut this.editor, words.is_empty()) else { return };
            let Ok(id) = ember_core::crypto::random_id::<12>() else { return };
            editor.list("checklist").push(json!({ "id": id, "text": words, "done": false }));
            item.update(cx, |item, cx| item.set_value("", window, cx));
            cx.notify();
        }));
        Self { draft: record.clone(), before: record, new, widgets, hours, item, shown: Vec::new(), pictures: HashMap::new(), leaving: false, problem: None, _inputs: inputs }
    }

    fn list(&mut self, key: &str) -> &mut Vec<Value> {
        let list = self.draft.entry(key).or_insert_with(|| json!([]));
        if !list.is_array() {
            *list = json!([]);
        }
        list.as_array_mut().expect("just made a list")
    }

    /// Moves what is in the boxes into the draft. A box that still says what the record says changes nothing.
    fn read(&mut self, cx: &App) {
        let zone = TimeZone::system();
        for field in fields(text(&self.before, "type")) {
            let Some(widget) = self.widgets.get(field.key) else { continue };
            let old = self.before.get(field.key);
            let typed = match widget {
                Widget::Line(state) => state.read(cx).value(),
                Widget::Area(state) => state.read(cx).value(),
                Widget::When(state) => {
                    let picked = state.read(cx).date_time().start();
                    let kept = number(&self.before, field.key).filter(|ms| picked == Some(wall(*ms, &zone)));
                    let at = picked.and_then(|at| at.to_zoned_datetime(zone.clone()).ok()).map(|at| json!(at.timestamp().as_millisecond()));
                    let value = if kept.is_some() || (picked.is_none() && old.is_none_or(Value::is_null)) { old.cloned() } else { at };
                    set(&mut self.draft, field.key, value);
                    continue;
                }
            };
            let value = match field.kind {
                Kind::Number => {
                    let typed = typed_number(&typed);
                    if typed.as_ref().and_then(Value::as_f64) == old.and_then(Value::as_f64) { old.cloned() } else { typed }
                }
                Kind::Times | Kind::Tags => {
                    let list = if field.kind == Kind::Times { typed_times(&typed) } else { typed_tags(&typed) };
                    if list.is_empty() && old.is_none() { None } else { Some(json!(list)) }
                }
                _ if typed.is_empty() && old.is_none_or(Value::is_null) => old.cloned(),
                _ => Some(json!(typed.as_str())),
            };
            set(&mut self.draft, field.key, value);
        }
        if self.draft.get("every").is_some_and(Value::is_object) {
            let typed = self.hours.each_ref().map(|hour| typed_times(&hour.read(cx).value()).pop());
            let round = self.draft["every"]["to"] == "24:00" && self.draft["every"]["from"] == "00:00";
            if let ([Some(from), Some(to)], false) = (typed, round) {
                self.draft["every"]["from"] = json!(from);
                self.draft["every"]["to"] = json!(if to == "23:59" { "24:00".to_owned() } else { to });
            }
        }
    }

    fn changed(&mut self, cx: &App) -> bool {
        self.read(cx);
        self.new && !name_of(&self.draft).trim().is_empty() && name_of(&self.draft) != name_of(&self.before) || !self.new && self.draft != self.before
    }

    /// The same checks as the web app.
    fn wrong(&self) -> Option<&'static str> {
        let amount = self.draft.get("amount").and_then(Value::as_f64);
        match text(&self.draft, "type") {
            _ if name_of(&self.draft).trim().is_empty() => Some("Add a name or title."),
            "expense" if amount.is_none() => Some("Add an amount."),
            "expense" | "bill" if amount.is_some_and(|amount| amount <= 0.) => Some("The amount must be more than 0."),
            "bill" if number(&self.draft, "due").is_none() => Some("Choose when it is due."),
            "date" if number(&self.draft, "date").is_none() => Some("Choose a date."),
            "expense" if number(&self.draft, "at").is_none() => Some("Choose when it was."),
            _ => None,
        }
    }
}

impl Ember {
    pub(crate) fn open_record(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let record = self.with(|vault| Some((**vault.records().ok()?.get(id)?).clone()));
        if let Some(record) = record.filter(|record| !ember_core::space::is_entry(record) && !fields(text(record, "type")).is_empty()) {
            self.edit(record, false, window, cx);
        }
    }

    pub(crate) fn new_record(&mut self, kind: &str, given: Record, window: &mut Window, cx: &mut Context<Self>) {
        match blank(kind, given, now_ms()) {
            Ok(record) => self.edit(record, true, window, cx),
            Err(error) => self.tell(error.to_string(), cx),
        }
    }

    fn edit(&mut self, record: Record, new: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.as_ref().is_some_and(|editor| editor.id() == text(&record, "id")) || !self.leave_editor(window, cx) {
            return;
        }
        let editor = Editor::open(record, new, window, cx);
        let first = fields(text(&editor.before, "type")).first().and_then(|field| editor.widgets.get(field.key));
        match first {
            Some(Widget::Line(state)) if new => state.update(cx, |state, cx| state.focus(window, cx)),
            _ => window.focus(&self.focus, cx),
        }
        self.editor = Some(editor);
        self.load_pictures(cx);
        cx.notify();
    }

    /// Closes the panel, or asks first when something in it is not saved. Returns whether it is closed.
    pub(crate) fn leave_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.editor.as_mut().is_some_and(|editor| editor.changed(cx)) {
            if let Some(editor) = &mut self.editor {
                editor.leaving = true;
            }
            cx.notify();
            return false;
        }
        self.drop_editor(window, cx);
        true
    }

    fn drop_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.editor = None;
        window.focus(&self.focus, cx);
        cx.notify();
    }

    pub(crate) fn save_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = &mut self.editor else { return };
        editor.read(cx);
        editor.leaving = false;
        editor.problem = editor.wrong().map(Into::into);
        if editor.problem.is_some() {
            return cx.notify();
        }
        let (before, draft, new) = (editor.before.clone(), editor.draft.clone(), editor.new);
        if !new && before == draft {
            return self.drop_editor(window, cx);
        }
        let id = text(&before, "id").to_owned();
        let saved = self.with(|vault| {
            let record = if new {
                draft
            } else {
                let newest = vault.records()?.get(&id).ok_or_else(|| ember_core::Error::invalid("This was deleted on another device."))?;
                on_top(&before, &draft, newest)
            };
            vault.with_undo(|vault| vault.save(record).map(drop))
        });
        match saved {
            Ok(undo) => {
                self.saved(if new { "Added" } else { "Saved" }, undo);
                self.drop_editor(window, cx);
            }
            Err(error) => {
                if let Some(editor) = &mut self.editor {
                    editor.problem = Some(error.to_string().into());
                }
                cx.notify();
            }
        }
    }

    fn trash_open_record(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.editor.as_ref().map(|editor| editor.id().to_owned()) else { return };
        match self.with(|vault| vault.with_undo(|vault| vault.trash(&id))) {
            Ok(undo) => {
                self.saved("Moved to Trash", undo);
                self.drop_editor(window, cx);
            }
            Err(error) => self.tell(error.to_string(), cx),
        }
    }

    /// Opens the pictures of the record in the panel, away from the screen's thread.
    fn load_pictures(&mut self, cx: &mut Context<Self>) {
        let Some(editor) = &mut self.editor else { return };
        for file in files(&editor.draft) {
            let (Some(id), format) = (file["id"].as_str().map(str::to_owned), picture_format(file["mime"].as_str().unwrap_or_default())) else { continue };
            if editor.pictures.contains_key(&id) {
                continue;
            }
            editor.pictures.insert(id.clone(), if format.is_some() { Picture::Loading } else { Picture::None });
            let Some(format) = format else { continue };
            let vault = self.vault.clone();
            cx.spawn(async move |this, cx| {
                let wanted = id.clone();
                let bytes = cx.background_executor().spawn(async move { vault.lock().unwrap_or_else(|broken| broken.into_inner()).load_file(&wanted) }).await;
                let picture = match bytes {
                    Ok(Some(bytes)) => Picture::Shown(Arc::new(Image::from_bytes(format, bytes.to_vec()))),
                    _ => Picture::None,
                };
                this.update(cx, |this, cx| {
                    if let Some(editor) = &mut this.editor {
                        editor.pictures.insert(id, picture);
                        cx.notify();
                    }
                })
                .ok();
            })
            .detach();
        }
    }

    fn add_files(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(owner) = self.editor.as_ref().map(|editor| editor.id().to_owned()) else { return };
        let Some(choosing) = crate::system::Choosing::begin() else { return };
        let chosen = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: true, prompt: None });
        let vault = self.vault.clone();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(paths))) = chosen.await else { return };
            drop(choosing);
            let added = cx
                .background_executor()
                .spawn(async move {
                    paths.iter().map(|path| {
                        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
                        let read = || -> ember_core::Result<Value> {
                            let size = std::fs::metadata(path).map_err(|_| ember_core::Error::invalid(format!("{name} could not be read.")))?.len();
                            if size > MAX_FILE {
                                return Err(ember_core::Error::invalid(format!("{name} is larger than 40 MB.")));
                            }
                            let bytes = std::fs::read(path).map_err(|_| ember_core::Error::invalid(format!("{name} could not be read.")))?;
                            let id = vault.lock().unwrap_or_else(|broken| broken.into_inner()).save_file(&bytes)?;
                            Ok(json!({ "id": id, "name": name, "mime": mime(&name), "size": bytes.len() }))
                        };
                        read()
                    }).collect::<Vec<_>>()
                })
                .await;
            this.update(cx, |this, cx| {
                let Some(editor) = this.editor.as_mut().filter(|editor| editor.id() == owner) else { return };
                for file in added {
                    match file {
                        Ok(file) => editor.list("attachments").push(file),
                        Err(error) => editor.problem = Some(error.to_string().into()),
                    }
                }
                this.load_pictures(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn save_a_copy(&mut self, id: String, name: String, window: &mut Window, cx: &mut Context<Self>) {
        // A name from another device must not choose the folder.
        let name: String = name.rsplit(['/', '\\']).next().unwrap_or_default().chars().filter(|c| !c.is_control() && !"<>:\"|?*".contains(*c)).collect();
        let folder = std::env::home_dir().map(|home| home.join("Downloads")).filter(|folder| folder.is_dir()).unwrap_or_default();
        let Some(choosing) = crate::system::Choosing::begin() else { return };
        let chosen = cx.prompt_for_new_path(&folder, Some(if name.is_empty() { "file" } else { &name }));
        let vault = self.vault.clone();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(path))) = chosen.await else { return };
            drop(choosing);
            let done = cx
                .background_executor()
                .spawn(async move {
                    let bytes = vault.lock().unwrap_or_else(|broken| broken.into_inner()).load_file(&id)?;
                    let bytes = bytes.ok_or_else(|| ember_core::Error::invalid("This file has not reached this laptop yet."))?;
                    std::fs::write(path, &*bytes).map_err(|error| ember_core::Error::invalid(format!("The copy was not saved: {error}")))
                })
                .await;
            this.update(cx, |this, cx| match (&mut this.editor, done) {
                (Some(editor), Err(error)) => {
                    editor.problem = Some(error.to_string().into());
                    cx.notify();
                }
                (_, _) => this.say("Copy saved", cx),
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn editor_panel(&self, whole: bool, cx: &mut Context<Self>) -> Option<AnyElement> {
        let editor = self.editor.as_ref()?;
        let kind = text(&editor.before, "type");
        let title = format!("{} {}", if editor.new { "New" } else { "Edit" }, type_name(kind));
        let body = div().id("editor-fields").flex_1().min_h_0().overflow_y_scroll().px_5().pb_5().children(fields(kind).iter().map(|field| self.field(editor, field, cx)));
        let foot = div().flex_none().px_5().py_4().border_t_1().border_color(rgb(LINE)).flex().flex_col().gap_3()
            .when_some(editor.problem.clone(), |foot, problem| foot.child(div().text_size(px(13.)).text_color(rgb(KILN)).child(problem)))
            .when(editor.leaving, |foot| foot.child(div().text_size(px(13.)).text_color(rgb(GLOW)).child("Your changes are not saved yet.")))
            .child(
                div().flex().gap_2()
                    .child(primary("save-record", "Save").flex_1().on_click(cx.listener(|this, _, window, cx| this.save_editor(window, cx))))
                    .when(editor.leaving, |row| {
                        row.child(quiet("discard", None, "Discard changes").h(px(40.)).on_click(cx.listener(|this, _, window, cx| this.drop_editor(window, cx))))
                    })
                    .when(!editor.new && !editor.leaving, |row| {
                        row.child(quiet("trash-record", Some("trash"), "").h(px(40.)).w(px(44.)).on_click(cx.listener(|this, _, window, cx| this.trash_open_record(window, cx))))
                    }),
            );
        Some(
            div().flex_none().h_full().flex().flex_col().bg(rgb(PANEL)).border_l_1().border_color(rgb(LINE))
                .when(whole, |panel| panel.flex_1().w_full())
                .when(!whole, |panel| panel.w(px(400.)))
                .child(
                    div().flex_none().flex().items_center().px_5().pt_4().pb_1()
                        .child(div().flex_1().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(20.)).text_color(rgb(BRIGHT)).child(title))
                        .child(quiet("close-editor", Some("close"), "").on_click(cx.listener(|this, _, window, cx| {
                    this.leave_editor(window, cx);
                }))),
                )
                .child(body)
                .child(foot)
                .into_any_element(),
        )
    }

    fn pick(&mut self, key: &'static str, value: Option<Value>, cx: &mut Context<Self>) {
        if let Some(editor) = &mut self.editor {
            set(&mut editor.draft, key, value);
        }
        cx.notify();
    }

    fn field(&self, editor: &Editor, field: &'static Field, cx: &mut Context<Self>) -> AnyElement {
        let key = field.key;
        let box_of = |child: AnyElement| div().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(child);
        let widget = editor.widgets.get(key);
        let input = match (field.kind, widget) {
            (Kind::Toggle, _) => {
                return div().mt_4().flex().items_center().gap_3()
                    .child(div().flex_1().child(field.label))
                    .child(Switch::new(key).checked(flag(&editor.draft, key)).accessibility_label(field.label).on_change(cx.listener(move |this, on: &bool, _, cx| this.pick(key, Some(json!(on)), cx))))
                    .into_any_element();
            }
            (Kind::Password | Kind::Secret, Some(Widget::Line(state))) => {
                let shown = editor.shown.contains(&key);
                let (eye, copy, wand) = (state.clone(), state.clone(), state.clone());
                div().flex().items_center().gap_2()
                    .child(box_of(Input::new(state).appearance(false).into_any_element()).flex_1().min_w_0())
                    .child(quiet((key, 0usize), Some(if shown { "hide" } else { "eye" }), "").on_click(cx.listener(move |this, _, window, cx| {
                        eye.update(cx, |state, cx| state.set_masked(shown, window, cx));
                        if let Some(editor) = &mut this.editor {
                            if shown { editor.shown.retain(|other| *other != key) } else { editor.shown.push(key) }
                        }
                        cx.notify();
                    })))
                    .child(quiet((key, 1usize), Some("copy"), "").on_click(cx.listener(move |this, _, _, cx| {
                        let secret = copy.read(cx).value();
                        this.copy_secret(&secret, cx);
                    })))
                    .when(field.kind == Kind::Password, |row| {
                        row.child(quiet((key, 2usize), Some("wand"), "").on_click(cx.listener(move |this, _, window, cx| match new_password() {
                            Ok(password) => {
                                wand.update(cx, |state, cx| {
                                    state.set_value(password, window, cx);
                                    state.set_masked(false, window, cx);
                                });
                                if let Some(editor) = this.editor.as_mut().filter(|editor| !editor.shown.contains(&key)) {
                                    editor.shown.push(key);
                                }
                                cx.notify();
                            }
                            Err(error) => this.tell(error.to_string(), cx),
                        })))
                    })
                    .into_any_element()
            }
            (_, Some(Widget::Line(state))) => box_of(Input::new(state).appearance(false).into_any_element()).into_any_element(),
            (_, Some(Widget::Area(state))) => box_of(Textarea::new(state).appearance(false).into_any_element()).into_any_element(),
            (_, Some(Widget::When(state))) => box_of(DatePicker::new(state).placeholder(if field.hint.is_empty() { "Choose" } else { field.hint }).cleanable(true).appearance(false).into_any_element()).into_any_element(),
            (Kind::Pick(options), _) => {
                let now = options.iter().map(|(value, _)| *value).find(|value| *value == text(&editor.draft, key)).unwrap_or_default();
                choices(key, options, now, cx, move |this, value, _, cx| this.pick(key, Some(json!(value)), cx)).into_any_element()
            }
            (Kind::Category, _) => {
                let options = CATEGORIES.map(|name| (name, category_name(name)));
                let now = options.iter().map(|(value, _)| *value).find(|value| *value == text(&editor.draft, key)).unwrap_or_default();
                choices(key, &options, now, cx, move |this, value, _, cx| this.pick(key, Some(json!(value)), cx)).into_any_element()
            }
            (Kind::Every, _) => self.every_field(editor, cx),
            (Kind::Checklist, _) => self.checklist(editor, cx),
            (Kind::Files, _) => self.file_list(editor, cx),
            _ => return div().into_any_element(),
        };
        div().child(label(field.label)).child(input).into_any_element()
    }

    fn every_field(&self, editor: &Editor, cx: &mut Context<Self>) -> AnyElement {
        let every = editor.draft.get("every").filter(|every| every.is_object());
        let minutes = every.and_then(|every| every["minutes"].as_f64()).unwrap_or(0.) as i64;
        let round = every.is_some_and(|every| every["from"] == "00:00" && every["to"] == "24:00");
        let mut options = vec![(0, "Off"), (15, "15 min"), (30, "30 min"), (60, "1 hour"), (120, "2 hours"), (180, "3 hours"), (240, "4 hours")];
        if !options.iter().any(|(value, _)| *value == minutes) {
            options.push((minutes, "As saved"));
        }
        let hour = |state: &Entity<InputState>| div().w(px(84.)).rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(state).appearance(false).small());
        div().flex().flex_col().gap_3()
            .child(choices("every", &options, minutes, cx, |this, minutes, _, cx| {
                let old = this.editor.as_ref().and_then(|editor| editor.draft.get("every").cloned()).filter(Value::is_object);
                let every = (minutes > 0).then(|| {
                    let mut every = old.unwrap_or_else(|| json!({ "from": "08:00", "to": "22:00" }));
                    every["minutes"] = json!(minutes);
                    every
                });
                this.pick("every", every, cx);
            }))
            .when(minutes > 0, |field| {
                field.child(
                    div().flex().items_center().gap_2().text_size(px(13.)).text_color(rgb(ASH))
                        .when(round, |row| row.child(div().flex_1().child("All day and night")))
                        .when(!round, |row| row.child("From").child(hour(&editor.hours[0])).child("to").child(hour(&editor.hours[1])).child(div().flex_1()))
                        .child(quiet("round", None, if round { "Set hours" } else { "All day" }).on_click(cx.listener(move |this, _, window, cx| {
                            let (from, to) = if round { ("08:00", "22:00") } else { ("00:00", "24:00") };
                            if let Some(editor) = &mut this.editor {
                                editor.draft["every"]["from"] = json!(from);
                                editor.draft["every"]["to"] = json!(to);
                                if round {
                                    for (state, time) in editor.hours.clone().iter().zip([from, to]) {
                                        state.update(cx, |state, cx| state.set_value(time, window, cx));
                                    }
                                }
                            }
                            cx.notify();
                        }))),
                )
                .child(div().text_size(px(13.)).text_color(rgb(DIM)).child("Rings once each time, until you mark it done."))
            })
            .into_any_element()
    }

    fn checklist(&self, editor: &Editor, cx: &mut Context<Self>) -> AnyElement {
        let items = editor.draft.get("checklist").and_then(Value::as_array).cloned().unwrap_or_default();
        div().flex().flex_col()
            .children(items.iter().enumerate().map(|(n, item)| {
                let done = item["done"] == true;
                div().flex().items_center().gap_3().py(px(5.))
                    .child(
                        div().id(("check", n)).size(px(20.)).flex_none().rounded(px(6.)).border_2().flex().items_center().justify_center().cursor_pointer()
                            .border_color(rgb(if done { SAGE } else { EDGE })).when(done, |tick| tick.bg(rgb(SAGE)).child(icon("check", 12., COAL)))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if let Some(item) = this.editor.as_mut().and_then(|editor| editor.list("checklist").get_mut(n)) {
                                    item["done"] = json!(!done);
                                }
                                cx.notify();
                            })),
                    )
                    .child(div().flex_1().min_w_0().when(done, |words| words.line_through().text_color(rgb(DIM))).child(item["text"].as_str().unwrap_or_default().to_owned()))
                    .child(div().id(("uncheck", n)).p_1().cursor_pointer().child(icon("close", 14., DIM)).on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(list) = this.editor.as_mut().map(|editor| editor.list("checklist")).filter(|list| n < list.len()) {
                            list.remove(n);
                        }
                        cx.notify();
                    })))
            }))
            .child(div().mt_1().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(&editor.item).appearance(false)))
            .into_any_element()
    }

    fn file_list(&self, editor: &Editor, cx: &mut Context<Self>) -> AnyElement {
        div().flex().flex_col().gap_2()
            .children(files(&editor.draft).iter().enumerate().map(|(n, file)| {
                let (id, name) = (file["id"].as_str().unwrap_or_default().to_owned(), file["name"].as_str().unwrap_or("File").to_owned());
                let picture = editor.pictures.get(&id).cloned();
                div().rounded(px(10.)).bg(rgb(SURFACE)).p_3().flex().flex_col().gap_2()
                    .when_some(picture, |card, picture| match picture {
                        Picture::Shown(image) => card.child(img(ImageSource::Image(image)).max_w_full().max_h(px(220.)).rounded(px(8.)).object_fit(ObjectFit::Contain)),
                        Picture::Loading => card.child(div().text_size(px(13.)).text_color(rgb(DIM)).child("Opening the picture")),
                        Picture::None => card,
                    })
                    .child(
                        div().flex().items_center().gap_2()
                            .child(icon("clip", 15., ASH))
                            .child(div().flex_1().min_w_0().truncate().text_size(px(13.)).child(name.clone()))
                            .child(quiet(("copy-file", n), Some("download"), "").on_click(cx.listener(move |this, _, window, cx| this.save_a_copy(id.clone(), name.clone(), window, cx))))
                            .child(quiet(("drop-file", n), Some("close"), "").on_click(cx.listener(move |this, _, _, cx| {
                                if let Some(list) = this.editor.as_mut().map(|editor| editor.list("attachments")).filter(|list| n < list.len()) {
                                    list.remove(n);
                                }
                                cx.notify();
                            }))),
                    )
            }))
            .child(div().flex().child(quiet("add-file", Some("clip"), "Add a file").on_click(cx.listener(|this, _, window, cx| this.add_files(window, cx)))))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    fn record(value: Value) -> Record {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn typed_words_become_values() {
        assert_eq!(typed_number("₹1,299.50"), Some(json!(1299.5)));
        assert_eq!(typed_number("799").unwrap().to_string(), "799");
        assert_eq!([typed_number(""), typed_number("."), typed_number("abc")], [None, None, None]);
        assert_eq!(typed_times("21:00, 9:00 25:00 9:5, x"), ["09:00", "21:00"]);
        assert_eq!(typed_tags(" ghar, , kaam "), ["ghar", "kaam"]);
    }

    #[test]
    fn an_edit_keeps_what_another_device_changed() {
        let before = record(json!({ "id": "a", "title": "Gym", "notes": "old", "priority": "low", "future": { "x": 1 } }));
        let draft = record(json!({ "id": "a", "title": "Gym at 7", "priority": "low", "future": { "x": 1 } }));
        let newest = record(json!({ "id": "a", "title": "Gym", "notes": "old", "priority": "high", "future": { "x": 2 }, "due": 5 }));
        assert_eq!(on_top(&before, &draft, &newest), record(json!({ "id": "a", "title": "Gym at 7", "priority": "high", "future": { "x": 2 }, "due": 5 })));
    }

    #[test]
    fn passwords_are_long_and_mixed() {
        let (one, two) = (new_password().unwrap(), new_password().unwrap());
        assert_eq!((one.len(), two.len()), (20, 20));
        assert_ne!(one, two);
        assert!(one.bytes().all(|byte| LETTERS.contains(&byte)));
    }

    #[test]
    fn every_type_starts_with_its_name() {
        for kind in ["task", "note", "bill", "date", "vault", "item", "expense", "med"] {
            assert_eq!(fields(kind)[0].key, if kind == "med" { "name" } else { "title" });
        }
    }
}
