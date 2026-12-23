//! Ember for the laptop. The screens live here; storage, sync and unlock are in `ember-core`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod acts;
mod ask;
mod bell;
mod brief;
mod calendar;
mod demo;
mod editor;
mod gemma;
#[cfg(windows)]
mod hello;
mod home;
mod lists;
mod live;
mod money;
mod settings;
mod quick;
mod setup;
mod system;
mod talk;
mod theme;
mod toast;
mod today;
#[cfg(windows)]
mod tray;
mod ui;
mod unlock;
mod update;
mod vault;
mod voice;

use std::sync::Arc;

use ember_core::{SharedVault, Vault, server::Server, sqlite::SqliteStore};
use futures::StreamExt as _;
use gpui_kit::{
    component::{TitleBar, input::{InputEvent, InputState}},
    prelude::FluentBuilder as _,
    *,
};
use theme::*;

actions!(ember, [Lock, Ask, Save, Close]);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Page {
    Today,
    Tasks,
    Money,
    Calendar,
    Notes,
    Dates,
    Meds,
    Items,
    Vault,
    Trash,
    Settings,
}

/// The side menu: page, icon and name. The last two sit at the bottom.
const PAGES: [(Page, &str, &str); 11] = [
    (Page::Today, "sun", "Today"),
    (Page::Tasks, "tasks", "Tasks"),
    (Page::Money, "money", "Money"),
    (Page::Calendar, "calendar", "Calendar"),
    (Page::Notes, "notes", "Notes"),
    (Page::Dates, "cake", "Dates"),
    (Page::Meds, "pill", "Medicines"),
    (Page::Items, "place", "Where is it"),
    (Page::Vault, "vault", "Vault"),
    (Page::Trash, "trash", "Trash"),
    (Page::Settings, "settings", "Settings"),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// No server yet.
    Connect,
    /// Connected, but the vault was never opened here.
    Recovery,
    /// Opened with the Recovery Code; this laptop has no password yet.
    Password,
    Hello,
    Locked,
    Open,
}

struct Fields {
    server: Entity<InputState>,
    code: Entity<InputState>,
    recovery: Entity<InputState>,
    password: Entity<InputState>,
    again: Entity<InputState>,
    ask: Entity<InputState>,
}

pub struct Ember {
    vault: SharedVault,
    server: Option<Arc<Server>>,
    live: Option<live::Live>,
    /// Rings the reminders; it lives on without the window.
    bell: Option<bell::Bell>,
    demo: bool,
    stage: Stage,
    busy: bool,
    problem: Option<SharedString>,
    /// What the last sync said, for the side menu.
    synced: Option<Result<bool, SharedString>>,
    focus: FocusHandle,
    fields: Fields,
    page: Page,
    editor: Option<editor::Editor>,
    /// The search box of the lists.
    search: Entity<InputState>,
    /// The box for a repayment or the monthly budget.
    amount: Entity<InputState>,
    forms: settings::Forms,
    space: vault::Space,
    idea: Option<ask::Idea>,
    /// The chosen row over the bar: 0 adds, the rest open what was found.
    choice: usize,
    notice: Option<acts::Notice>,
    notices: u64,
    task_tab: lists::TaskTab,
    money_tab: money::MoneyTab,
    repaying: Option<money::Repaying>,
    budgeting: bool,
    day: jiff::civil::Date,
    revealed: Option<String>,
    purging: Option<String>,
    attention: bool,
    /// The last exchanges with Ember, forgotten when it locks.
    talk: Vec<talk::Said>,
    asking: bool,
    /// Whether the last answer is on the screen.
    answered: bool,
    model: gemma::File,
    gemma: Option<gemma::Gemma>,
    fetching: Option<ember_ai::CancelToken>,
    brief: brief::Brief,
    voice: voice::Voice,
    /// Ember has looked around since the last unlock.
    looked: bool,
    _inputs: Vec<Subscription>,
}

/// Opens this laptop's vault file.
fn begin(demo: bool) -> ember_core::Result<(Vault, Option<Arc<Server>>)> {
    if demo {
        return Ok((demo::vault()?, None));
    }
    let vault = Vault::new(Box::new(SqliteStore::open(&system::vault_file()?)?))?;
    let server = system::link()?.map(|link| Arc::new(Server::new(link, system::save_link)));
    Ok((vault, server))
}

#[cfg(windows)]
use hello::{enroll as hello_enroll, secret as hello_secret, supported as hello_ready};
#[cfg(not(windows))]
fn hello_ready() -> bool {
    false
}
#[cfg(not(windows))]
fn hello_enroll() -> ember_core::Result<zeroize::Zeroizing<[u8; 32]>> {
    Err(ember_core::Error::invalid("This computer has no quick unlock"))
}
#[cfg(not(windows))]
use hello_enroll as hello_secret;

impl Ember {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let home = cx.global::<home::Home>();
        let (bell, vault, server, demo, problem, stage) = (home.bell.clone(), home.vault.clone(), home.server.clone(), home.demo, home.problem.clone(), home::stage(home));
        let mut field = |hint: &'static str, secret: bool| cx.new(|cx| InputState::new(window, cx).masked(secret).placeholder(hint));
        let fields = Fields {
            server: field("ember.yourname.workers.dev", false),
            code: field("", true),
            recovery: field("RC-", true),
            password: field("Password", true),
            again: field("", true),
            ask: field("Add or ask: bank tomorrow at 10 am", false),
        };
        let search = field("Search", false);
        let amount = field("Amount in ₹", false);
        let inputs = [&fields.code, &fields.recovery, &fields.password, &fields.again].map(|input| {
            cx.subscribe_in(input, window, |this: &mut Self, input, event: &InputEvent, window, cx| {
                if !matches!(event, InputEvent::PressEnter { .. }) {
                    return;
                }
                if this.stage == Stage::Password && *input == this.fields.password {
                    this.fields.again.update(cx, |again, cx| again.focus(window, cx));
                } else {
                    this.next_step(window, cx);
                }
            })
        });
        let forms = settings::Forms::new(window, cx);
        let space = vault::Space::new(window, cx);
        let mut inputs = Vec::from(inputs);
        inputs.push(cx.subscribe_in(&fields.ask, window, |this: &mut Self, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => this.think(cx),
            InputEvent::PressEnter { secondary, .. } => this.ask_entered(*secondary, window, cx),
            _ => {}
        }));
        inputs.push(cx.subscribe(&search, |_, _, event: &InputEvent, cx| if matches!(event, InputEvent::Change) { cx.notify() }));
        inputs.push(cx.subscribe_in(&amount, window, |this: &mut Self, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.amount_entered(window, cx);
            }
        }));
        for input in space.fields() {
            inputs.push(cx.subscribe_in(input, window, |this: &mut Self, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.unlock_space(window, cx);
                }
            }));
        }
        inputs.push(cx.subscribe_in(&forms.again, window, |this: &mut Self, _, event: &InputEvent, window, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.change_password(window, cx);
            }
        }));
        inputs.push(cx.observe_window_activation(window, |this, window, cx| {
            if !window.is_window_active() && this.space.is_open() {
                this.close_space(window, cx);
            }
        }));
        // The parser builds its rules on first use: do that before the first key.
        cx.background_executor().spawn(async { drop(ember_core::parse::parse_quick("kal 10 baje bank jaana", ember_core::now_ms(), &jiff::tz::TimeZone::system())) }).detach();
        // Times on the screen move on by themselves.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(std::time::Duration::from_secs(30)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
        .detach();
        let mut ember = Self {
            vault,
            server,
            live: None,
            bell,
            demo,
            stage,
            busy: false,
            problem,
            synced: None,
            focus: cx.focus_handle(),
            fields,
            page: Page::Today,
            editor: None,
            search,
            amount,
            forms,
            space,
            idea: None,
            choice: 0,
            notice: None,
            notices: 0,
            task_tab: Default::default(),
            money_tab: Default::default(),
            repaying: None,
            budgeting: false,
            day: jiff::ZonedDateTime::now().date(),
            revealed: None,
            purging: None,
            attention: false,
            talk: Vec::new(),
            asking: false,
            answered: false,
            model: gemma::File::Missing,
            gemma: None,
            fetching: None,
            brief: Default::default(),
            voice: Default::default(),
            looked: false,
            _inputs: inputs,
        };
        ember.focus_first(window, cx);
        ember
    }

    fn with<T>(&self, step: impl FnOnce(&mut Vault) -> T) -> T {
        step(&mut self.vault.lock().unwrap_or_else(|broken| broken.into_inner()))
    }

    /// Something was saved here: plan the reminders again and send it to the other devices.
    fn sync_soon(&self) {
        if let Some(bell) = &self.bell {
            bell.look();
        }
        if let Some(live) = &self.live {
            live.changed();
        }
    }

    fn tell(&mut self, problem: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.problem = Some(problem.into());
        cx.notify();
    }

    fn focus_first(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let field = match self.stage {
            Stage::Connect => &self.fields.server,
            Stage::Recovery => &self.fields.recovery,
            Stage::Password | Stage::Locked => &self.fields.password,
            Stage::Hello | Stage::Open => return window.focus(&self.focus, cx),
        };
        field.update(cx, |field, cx| field.focus(window, cx));
    }

    /// Runs slow work (network, password hashing, Windows Hello) away from the screen, one thing at a time.
    fn work<T: Send + 'static>(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        job: impl FnOnce() -> ember_core::Result<T> + Send + 'static,
        done: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
    ) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.problem = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx.background_executor().spawn(async move { job() }).await;
            this.update_in(cx, |this, window, cx| {
                this.busy = false;
                let before = this.stage;
                match result {
                    Ok(value) => done(this, value, window, cx),
                    Err(error) => this.tell(error.to_string(), cx),
                }
                if this.stage != before || this.problem.is_some() {
                    this.focus_first(window, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    /// The vault is open: show it and start syncing.
    fn opened_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.stage = Stage::Open;
        self.problem = None;
        self.page = Page::Today;
        self.wake_gemma(window, cx);
        self.add_waiting(cx);
        self.focus_first(window, cx);
        if let Some(server) = self.server.clone() {
            let (tell, mut news) = futures::channel::mpsc::unbounded();
            self.live = Some(live::Live::start(self.vault.clone(), server, tell));
            cx.spawn(async move |this, cx| {
                while let Some(event) = news.next().await {
                    let shown = this.update(cx, |this, cx| {
                        if let Some(bell) = &cx.global::<home::Home>().bell {
                            bell.look();
                        }
                        if matches!(event, live::Event::Synced(true)) {
                            this.look_around(cx);
                        }
                        this.synced = Some(match event {
                            live::Event::Synced(sent) => Ok(sent),
                            live::Event::Failed(why) => Err(why.into()),
                        });
                        cx.notify();
                    });
                    if shown.is_err() {
                        break;
                    }
                }
            })
            .detach();
        }
        cx.notify();
    }

    /// Adds what was typed in the small window while Ember was locked, and makes that possible next time.
    fn add_waiting(&mut self, cx: &mut Context<Self>) {
        let zone = jiff::tz::TimeZone::system();
        let mut added = 0;
        let done = self.with(|vault| {
            vault.ensure_inbox_key()?;
            vault.open_drops(|vault, note| {
                let proposal = ember_core::parse::locked_note(&note.text, note.at, ember_core::now_ms(), &zone);
                let mut record = ember_core::parse::blank(&proposal.kind, proposal.fields, ember_core::now_ms())?;
                // The same note opened twice (a crash in between) stays one record.
                record.insert("id".into(), note.id.into());
                vault.save(record)?;
                added += 1;
                Ok(())
            })
        });
        match done {
            Ok(0) => {}
            Ok(kept) => self.problem = Some(format!("{kept} notes written while locked could not be opened. They are kept.").into()),
            Err(error) => self.problem = Some(error.to_string().into()),
        }
        if added > 0 {
            self.say(if added == 1 { "Added the note you wrote while Ember was locked".to_owned() } else { format!("Added {added} notes you wrote while Ember was locked") }, cx);
        }
        if let Some(bell) = &cx.global::<home::Home>().bell {
            bell.look();
        }
    }

    /// Forgets what the page being left had typed, shown or half done.
    fn tidy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_space(window, cx);
        self.space.shown = false;
        self.clear_passwords(window, cx);
        self.search.update(cx, |search, cx| search.set_value("", window, cx));
        self.amount.update(cx, |amount, cx| amount.set_value("", window, cx));
        self.repaying = None;
        self.budgeting = false;
        self.revealed = None;
        self.purging = None;
        self.attention = false;
    }

    fn go(&mut self, page: Page, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_editor(window, cx) {
            return;
        }
        self.tidy(window, cx);
        self.page = page;
        if page == Page::Settings {
            self.fill_settings(window, cx);
        }
        cx.notify();
    }

    /// Esc: the list over the bar first, then the editor.
    fn close(&mut self, _: &Close, window: &mut Window, cx: &mut Context<Self>) {
        if self.idea.is_some() {
            self.clear_ask(window, cx);
        } else if self.answered {
            self.close_talk(cx);
        } else if self.editor.is_some() {
            self.leave_editor(window, cx);
        }
    }

    fn lock(&mut self, _: &Lock, window: &mut Window, cx: &mut Context<Self>) {
        if self.stage != Stage::Open {
            return;
        }
        self.live = None;
        self.with(Vault::lock);
        self.sleep_gemma();
        self.brief = Default::default();
        self.voice = Default::default();
        self.looked = false;
        self.talk.clear();
        self.answered = false;
        self.editor = None;
        self.notice = None;
        self.synced = None;
        self.problem = None;
        self.tidy(window, cx);
        self.clear_ask(window, cx);
        self.stage = Stage::Locked;
        home::locked(cx);
        self.focus_first(window, cx);
        cx.notify();
    }

    fn side(&self, open_tasks: usize, cx: &mut Context<Self>) -> impl IntoElement {
        let row = |id: SharedString, on: bool| {
            div().id(id).flex().flex_none().items_center().gap_3().h(px(36.)).px_3().rounded(px(10.)).cursor_pointer()
                .text_color(rgb(if on { BRIGHT } else { ASH }))
                .when(on, |row| row.bg(rgb(SURFACE)).font_weight(FontWeight::MEDIUM))
                .hover(|row| row.text_color(rgb(BRIGHT)))
        };
        let mut rows = PAGES.map(|(page, symbol, name)| {
            let on = self.page == page;
            row(name.into(), on)
                .child(icon(symbol, 18., if on { EMBER } else { DIM }))
                .child(div().flex_1().child(name))
                .when(page == Page::Tasks && open_tasks > 0, |row| row.child(div().text_size(px(13.)).text_color(rgb(DIM)).child(open_tasks.to_string())))
                .on_click(cx.listener(move |this, _, window, cx| this.go(page, window, cx)))
                .into_any_element()
        }).into_iter().collect::<Vec<_>>();
        let last = rows.split_off(PAGES.len() - 2);
        div().w(px(212.)).flex_none().flex().flex_col().gap(px(2.)).px_3().pb_4()
            .children(rows)
            .child(div().flex_1())
            .when_some(self.synced.clone(), |side, synced| {
                let (color, text) = match synced {
                    Ok(true) => (DIM, "Synced".into()),
                    Ok(false) => (GLOW, "Up to date. Changes made here are not sent yet.".into()),
                    Err(why) => (KILN, SharedString::from(format!("Not synced: {why}"))),
                };
                side.child(div().px_3().pb_2().flex().gap_3().text_size(px(13.)).text_color(rgb(color)).child(icon("synced", 18., color)).child(div().flex_1().min_w_0().child(text)))
            })
            .children(last)
            .child(row("lock".into(), false).child(icon("lock", 18., DIM)).child(div().flex_1().child("Lock"))
                .child(div().text_size(px(12.)).text_color(rgb(DIM)).child("Ctrl+L"))
                .on_click(cx.listener(|this, _, window, cx| this.lock(&Lock, window, cx))))
    }
}

impl Render for Ember {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = match self.stage {
            Stage::Open => self.opened(window, cx).into_any_element(),
            Stage::Locked => self.locked(cx).into_any_element(),
            _ => self.setup(cx).into_any_element(),
        };
        div().size_full().flex().flex_col().bg(rgb(COAL)).text_color(rgb(TEXT)).font_family(BODY).text_size(px(15.))
            .track_focus(&self.focus)
            .key_context("Ember")
            .on_action(cx.listener(Self::lock))
            .on_action(cx.listener(Self::close))
            .on_action(cx.listener(|this, _: &Save, window, cx| this.save_editor(window, cx)))
            .capture_key_down(cx.listener(|this, _, _, _| this.space.touch()))
            .capture_any_mouse_down(cx.listener(|this, _, _, _| this.space.touch()))
            .on_action(cx.listener(|this, _: &Ask, window, cx| this.fields.ask.update(cx, |ask, cx| ask.focus(window, cx))))
            .child(TitleBar::new().child(
                div().flex().items_center().gap_2().pl_1().text_size(px(13.)).text_color(rgb(ASH))
                    .child(img("ember/ember.svg").w(px(13.)).h(px(16.)))
                    .child("Ember"),
            ))
            .child(body)
    }
}

fn main() {
    // The second process that runs Gemma. It speaks over its output, so nothing may be printed before it.
    if std::env::args().nth(1).as_deref() == Some(gemma::WORKER) {
        std::process::exit(ember_ai::worker_main());
    }
    let has = |name: &str| std::env::args().any(|arg| arg == name);
    let (demo, hidden) = (has("--demo"), has("--hidden"));
    // A second start only brings up the first one's window: two programs must not write one vault file.
    if !demo && !system::first(if has("--quick-add") { "quick" } else { "show" }) {
        return;
    }
    gpui_kit::application().with_assets(Assets).run(move |cx| {
        gpui_kit::init(cx);
        theme::init(cx);
        cx.bind_keys([
            KeyBinding::new(if cfg!(target_os = "macos") { "cmd-l" } else { "ctrl-l" }, Lock, Some("Ember")),
            KeyBinding::new(if cfg!(target_os = "macos") { "cmd-k" } else { "ctrl-k" }, Ask, Some("Ember")),
            KeyBinding::new(if cfg!(target_os = "macos") { "cmd-s" } else { "ctrl-s" }, Save, Some("Ember")),
            KeyBinding::new("escape", Close, Some("Ember")),
        ]);
        home::start(demo, hidden, cx);
    });
}
