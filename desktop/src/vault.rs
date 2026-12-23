//! Vault: passwords, ID numbers and documents, and Secure Space behind its own passphrase.
use std::{sync::Arc, time::{Duration, Instant}};

use ember_core::{
    DataKey, Record,
    expiry::{DEFAULT_EXPIRY_NOTICE, expires_in},
    now_ms,
    password_health::{PasswordIssue, password_issues},
    space::{self, Entry, EntryKind},
    today::{number, text},
};
use gpui_kit::{
    component::{Sizable as _, input::{Input, InputState}},
    prelude::FluentBuilder as _,
    *,
};
use jiff::tz::TimeZone;

use crate::{Ember, lists::has_words, theme::*, ui::*};

/// Secure Space closes itself after this long without a click or a key.
const IDLE: Duration = Duration::from_secs(60);

const KINDS: [(u8, &str); 3] = [(0, "Password"), (1, "Environment variable"), (2, "Secret")];

fn number_of(kind: &EntryKind) -> u8 {
    match kind {
        EntryKind::Password => 0,
        EntryKind::Variable => 1,
        EntryKind::Secret => 2,
    }
}

/// One entry being read or changed.
struct Open {
    previous: Option<Arc<Record>>,
    kind: u8,
    name: Entity<InputState>,
    value: Entity<InputState>,
    shown: bool,
    removing: bool,
}

pub struct Space {
    key: Option<DataKey>,
    /// Whether the screen is showing Secure Space.
    pub shown: bool,
    touched: Instant,
    passphrase: Entity<InputState>,
    again: Entity<InputState>,
    open: Option<Open>,
    problem: Option<SharedString>,
}

impl Space {
    pub fn new(window: &mut Window, cx: &mut Context<Ember>) -> Self {
        let mut field = || cx.new(|cx| InputState::new(window, cx).masked(true));
        Self { key: None, shown: false, touched: Instant::now(), passphrase: field(), again: field(), open: None, problem: None }
    }

    pub fn fields(&self) -> [&Entity<InputState>; 2] {
        [&self.passphrase, &self.again]
    }

    pub fn is_open(&self) -> bool {
        self.key.is_some()
    }

    pub fn touch(&mut self) {
        self.touched = Instant::now();
    }
}

/// The value a row shows and copies.
pub fn secret_of(record: &Record) -> &str {
    let password = text(record, "password");
    if password.is_empty() { text(record, "number") } else { password }
}

impl Ember {
    pub(crate) fn vault_page(&self, cx: &mut Context<Self>) -> Div {
        if self.space.shown {
            return self.space_page(cx);
        }
        let (now, zone) = (now_ms(), TimeZone::system());
        let mut all = self.all("vault");
        all.retain(|item| !space::is_entry(item));
        all.sort_by_key(|item| text(item, "title").to_lowercase());
        let issues = password_issues(all.iter().map(|item| &**item));
        let issue = |id: &str| issues.iter().find(|(other, _)| other == id).map(|(_, issues)| issues.as_slice()).unwrap_or_default();
        let with = |wanted: PasswordIssue| issues.iter().filter(|(_, issues)| issues.contains(&wanted)).count();
        let (any, words, attention) = (!all.is_empty(), self.searched(cx), self.attention && !issues.is_empty());
        let lines: Vec<Line> = all.iter()
            .filter(|item| (!attention || !issue(text(item, "id")).is_empty()) && (words.is_empty() || has_words(&format!("{} {} {}", text(item, "title"), text(item, "username"), text(item, "url")), &words)))
            .map(|item| {
                let id = text(item, "id");
                let username = text(item, "username");
                let mut about = vec![if username.is_empty() { match text(item, "kind") { "login" => "Login", "id" => "ID", "document" => "Document", _ => "Other" }.to_owned() } else { username.to_owned() }];
                match count(item, "attachments") {
                    0 => {}
                    1 => about.push("1 file".into()),
                    n => about.push(format!("{n} files")),
                }
                let mut color = None;
                let found = issue(id);
                if !found.is_empty() {
                    about.push(format!("{} password", found.iter().map(|issue| issue.label()).collect::<Vec<_>>().join(" and ")));
                    color = Some(GLOW);
                }
                if let Some(expires) = number(item, "expires") {
                    about.push(expires_in(expires, now, &zone));
                    if expires - now < number(item, "expiryNoticeDays").unwrap_or(DEFAULT_EXPIRY_NOTICE) * crate::lists::DAY {
                        color = Some(GLOW);
                    }
                }
                let line = Line { note: about.join(", ").into(), note_color: color, lead: Lead::Icon(match text(item, "kind") { "login" => "lock", "document" => "clip", _ => "vault" }, DIM), ..Line::of(item) };
                let secret = secret_of(item);
                if secret.is_empty() {
                    return line;
                }
                let shown = self.revealed.as_deref() == Some(id);
                Line { value: if shown { secret.to_owned().into() } else { "".into() }, value_color: Some(BRIGHT), ..line }
                    .act(Act::Reveal, Some(if shown { "hide" } else { "eye" }), "").act(Act::Copy, Some("copy"), "")
            })
            .collect();
        let banner = div().flex_none().mb_3().px_4().py_3().rounded(px(12.)).border_1().border_color(rgba(0xffb16855)).flex().items_center().gap_3()
            .child(icon("warning", 18., GLOW))
            .child(div().flex_1().min_w_0()
                .child(if issues.len() == 1 { "1 password needs changing".to_owned() } else { format!("{} passwords need changing", issues.len()) })
                .child(div().text_size(px(13.)).text_color(rgb(ASH)).child({
                    let parts: Vec<String> = [(with(PasswordIssue::Reused), "reused"), (with(PasswordIssue::Weak), "weak")].into_iter().filter(|(n, _)| *n > 0).map(|(n, word)| format!("{n} {word}")).collect();
                    format!("{}. Checked on this laptop only.", parts.join(", "))
                })))
            .child(quiet("attention", None, if attention { "Show all" } else { "Show them" }).on_click(cx.listener(move |this, _, _, cx| {
                this.attention = !attention;
                cx.notify();
            })));
        self.page("Vault", "Passwords, IDs and documents. Never given to the AI.", div().mt_1().flex().gap_2()
            .child(quiet("space", Some("space"), "Secure Space").on_click(cx.listener(|this, _, window, cx| this.show_space(window, cx))))
            .child(quiet("add", Some("plus"), "New item").on_click(cx.listener(|this, _, window, cx| this.new_record("vault", Record::default(), window, cx)))))
            .when(!issues.is_empty(), |page| page.child(banner))
            .when(any, |page| page.child(self.search_box()))
            .map(|page| match lines.is_empty() {
                true if any => page.child(empty(format!("Nothing matches “{words}”."))),
                true => page.child(empty("Your vault is empty. Save a password, an ID number or a document with New item.")),
                false => page.child(self.lines("vault", lines, cx)),
            })
    }

    fn show_space(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_editor(window, cx) {
            return;
        }
        self.space.shown = true;
        self.space.problem = None;
        self.space.passphrase.update(cx, |field, cx| field.focus(window, cx));
        cx.notify();
    }

    /// Forgets the Secure Space key and everything typed or shown there.
    pub(crate) fn close_space(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.space.key = None;
        self.space.open = None;
        self.space.problem = None;
        for field in [self.space.passphrase.clone(), self.space.again.clone()] {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        }
        cx.notify();
    }

    pub(crate) fn unlock_space(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.space.is_open() {
            return;
        }
        let typed = zeroize::Zeroizing::new(self.space.passphrase.read(cx).value().to_string());
        let new = !self.with(|vault| vault.has_space()).unwrap_or(true);
        if typed.trim().chars().count() < 16 {
            self.space.problem = Some("Use at least 16 characters.".into());
            return cx.notify();
        }
        if new && self.space.again.read(cx).value() != typed.as_str() {
            self.space.problem = Some("The two passphrases are not the same.".into());
            return cx.notify();
        }
        self.space.problem = None;
        self.busy = true;
        cx.notify();
        let vault = self.vault.clone();
        cx.spawn_in(window, async move |this, cx| {
            let opened = cx
                .background_executor()
                .spawn(async move {
                    let vault_key = vault.lock().unwrap_or_else(|broken| broken.into_inner()).key()?;
                    let key = space::key(&vault_key, &typed)?;
                    vault.lock().unwrap_or_else(|broken| broken.into_inner()).check_space(&key)?;
                    ember_core::Result::Ok(key)
                })
                .await;
            this.update_in(cx, |this, window, cx| {
                this.busy = false;
                match opened {
                    // Left or locked while it was opening: the key is dropped.
                    Ok(_) if this.stage != crate::Stage::Open || !this.space.shown => {}
                    Ok(key) => {
                        this.close_space(window, cx);
                        this.space.key = Some(key);
                        this.space.touch();
                        this.watch_space(window, cx);
                    }
                    Err(error) => this.space.problem = Some(error.to_string().into()),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn watch_space(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                let go_on = this.update_in(cx, |this, window, cx| {
                    if this.space.is_open() && this.space.touched.elapsed() > IDLE {
                        this.close_space(window, cx);
                    }
                    this.space.is_open()
                });
                if !go_on.unwrap_or(false) {
                    break;
                }
            }
        })
        .detach();
    }

    fn space_page(&self, cx: &mut Context<Self>) -> Div {
        let back = quiet("space-back", Some("left"), "Vault").mt_1().on_click(cx.listener(|this, _, window, cx| {
            this.close_space(window, cx);
            this.space.shown = false;
        }));
        let boxed = |field: &Entity<InputState>| div().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(field).appearance(false).large().mask_toggle());
        let problem = self.space.problem.clone();
        let Some(key) = &self.space.key else {
            let used = self.with(|vault| vault.has_space()).unwrap_or(true);
            return self.page("Secure Space", "Keys and secrets behind a second passphrase", back).child(
                div().max_w(px(440.)).flex().flex_col()
                    .child(div().line_height(px(24.)).text_color(rgb(SOFT)).child(if used {
                        "It locks again after one minute, or when you leave Ember's window."
                    } else {
                        "Choose a passphrase of at least 16 characters, different from your password. Ember cannot recover it, and the Recovery Kit does not include it."
                    }))
                    .child(label("Secure Space passphrase")).child(boxed(&self.space.passphrase))
                    .when(!used, |form| form.child(label("Same passphrase again")).child(boxed(&self.space.again)))
                    .when_some(problem, |form, problem| form.child(div().mt_3().text_color(rgb(KILN)).child(problem)))
                    .child(div().mt_5().flex().child(primary("open-space", if self.busy { "Opening…" } else if used { "Unlock" } else { "Start Secure Space" }).on_click(cx.listener(|this, _, window, cx| this.unlock_space(window, cx))))),
            );
        };
        let mut all = self.all("vault");
        all.retain(|item| space::is_entry(item));
        let read: Vec<(Arc<Record>, Entry)> = all.iter().filter_map(|item| Some((item.clone(), space::read(key, item).ok()?))).collect();
        let (missing, none) = (all.len() - read.len(), read.is_empty());
        let mut lines: Vec<Line> = read.iter().map(|(item, entry)| {
            let kind = KINDS[usize::from(number_of(&entry.kind))].1;
            let copy = if text(item, "title").starts_with("Conflict copy") { ", conflict copy" } else { "" };
            Line { title: entry.name.clone().into(), note: format!("{kind}{copy}").into(), lead: Lead::Icon("space", SAGE), fixed: true, ..Line::of(item) }.act(Act::CopySecret, Some("copy"), "").act(Act::OpenSecret, None, "Open")
        }).collect();
        lines.sort_by_key(|line| line.title.to_lowercase());
        self.page("Secure Space", "Locks after one minute, or when you leave this window", div().flex().gap_2().child(back)
            .child(quiet("space-lock", Some("lock"), "Lock").mt_1().on_click(cx.listener(|this, _, window, cx| {
                this.close_space(window, cx);
                this.space.passphrase.update(cx, |field, cx| field.focus(window, cx));
            })))
            .child(quiet("add", Some("plus"), "New secret").mt_1().on_click(cx.listener(|this, _, window, cx| this.open_secret(None, window, cx)))))
            .when_some(self.space.open.as_ref(), |page, open| page.child(self.secret_form(open, cx)))
            .when_some(problem, |page, problem| page.child(div().flex_none().pb_2().text_color(rgb(KILN)).child(problem)))
            .when(missing > 0, |page| page.child(div().flex_none().pb_2().text_size(px(13.)).text_color(rgb(GLOW)).child("Some entries were saved with a different Secure Space passphrase.")))
            .map(|page| if none { page.child(empty("No secrets yet. Add API keys, environment variables or passwords you never want the AI to see.")) } else { page.child(self.lines("secrets", lines, cx)) })
    }

    fn read_secret(&self, id: &str) -> Option<(Arc<Record>, Entry)> {
        let record = self.with(|vault| vault.records().ok()?.get(id).cloned())?;
        let entry = space::read(self.space.key.as_ref()?, &record).ok()?;
        Some((record, entry))
    }

    pub(crate) fn copy_space_secret(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some((_, entry)) = self.read_secret(id) {
            self.copy_secret(&entry.value, cx);
        }
    }

    pub(crate) fn open_secret(&mut self, id: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        let found = id.and_then(|id| self.read_secret(id));
        let (previous, kind, name, value) = match &found {
            Some((record, entry)) => (Some(record.clone()), number_of(&entry.kind), entry.name.clone(), entry.value.clone()),
            None => (None, 0, String::new(), String::new()),
        };
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("Name, or the variable's key").default_value(name));
        let value = cx.new(|cx| InputState::new(window, cx).masked(true).placeholder("Value").default_value(value));
        name.update(cx, |name, cx| name.focus(window, cx));
        self.space.problem = None;
        self.space.open = Some(Open { previous, kind, name, value, shown: false, removing: false });
        cx.notify();
    }

    fn secret_form(&self, open: &Open, cx: &mut Context<Self>) -> Div {
        let boxed = |field: &Entity<InputState>| div().flex_1().min_w_0().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(field).appearance(false));
        let (shown, value) = (open.shown, open.value.clone());
        div().flex_none().mb_3().p_4().rounded(px(14.)).bg(rgb(PANEL)).border_1().border_color(rgb(LINE)).flex().flex_col().gap_3()
            .child(boxed(&open.name).flex_none())
            .child(choices("secret-kind", &KINDS, open.kind, cx, |this, kind, _, _| {
                if let Some(open) = &mut this.space.open {
                    open.kind = kind;
                }
            }))
            .child(div().flex().items_center().gap_2().child(boxed(&open.value))
                .child(quiet("secret-eye", Some(if shown { "hide" } else { "eye" }), "").on_click(cx.listener(move |this, _, window, cx| {
                    value.update(cx, |value, cx| value.set_masked(shown, window, cx));
                    if let Some(open) = &mut this.space.open {
                        open.shown = !shown;
                    }
                    cx.notify();
                }))))
            .child(div().flex().gap_2()
                .child(primary("save-secret", "Save").on_click(cx.listener(|this, _, _, cx| this.save_secret(cx))))
                .child(quiet("close-secret", None, "Cancel").h(px(40.)).on_click(cx.listener(|this, _, _, cx| {
                    this.space.open = None;
                    cx.notify();
                })))
                .child(div().flex_1())
                .when(open.previous.is_some(), |row| row.child(quiet("trash-secret", Some("trash"), if open.removing { "Really move to Trash" } else { "" }).h(px(40.)).on_click(cx.listener(|this, _, _, cx| this.trash_secret(cx))))))
    }

    fn save_secret(&mut self, cx: &mut Context<Self>) {
        let (Some(key), Some(open)) = (self.space.key.clone(), &self.space.open) else { return };
        let entry = Entry {
            kind: [EntryKind::Password, EntryKind::Variable, EntryKind::Secret].into_iter().nth(open.kind.into()).unwrap_or(EntryKind::Secret),
            name: open.name.read(cx).value().trim().to_owned(),
            value: open.value.read(cx).value().to_string(),
        };
        let previous = open.previous.clone();
        match self.with(|vault| vault.with_undo(|vault| vault.save_space_entry(&key, &entry, previous.as_deref()))) {
            Ok(undo) => {
                self.space.open = None;
                self.space.problem = None;
                self.saved("Secret saved", undo);
            }
            Err(error) => self.space.problem = Some(error.to_string().into()),
        }
        cx.notify();
    }

    fn trash_secret(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &mut self.space.open else { return };
        if !open.removing {
            open.removing = true;
            return cx.notify();
        }
        let Some(previous) = open.previous.clone() else { return };
        let mut record = (*previous).clone();
        record.insert("deletedAt".into(), now_ms().into());
        match self.with(|vault| vault.with_undo(|vault| vault.save_expecting(record, number(&previous, "updatedAt")).map(drop))) {
            Ok(undo) => {
                self.space.open = None;
                self.saved("Secret moved to Trash", undo);
            }
            Err(error) => self.space.problem = Some(error.to_string().into()),
        }
        cx.notify();
    }
}
