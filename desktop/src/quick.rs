//! The small window of the shortcut: one line, Enter, gone. With Ember locked the line is sealed for the next unlock.
use ember_core::{ai, now_ms, parse::{locked_note, parse_quick}};
use gpui_kit::{component::{Sizable as _, input::{Input, InputEvent, InputState}}, *};
use jiff::tz::TimeZone;

use crate::{Close, ask::{face, said}, home::{self, Home}, theme::*};

pub struct Quick {
    line: Entity<InputState>,
    open: bool,
    said: Option<SharedString>,
    problem: Option<SharedString>,
    _input: Subscription,
    _away: Subscription,
}

pub fn open(cx: &mut App) {
    // The shortcut again closes it.
    for window in cx.windows() {
        if let Some(quick) = window.downcast::<Quick>() {
            quick.update(cx, |_, window, _| window.remove_window()).ok();
            return;
        }
    }
    let mut bounds = Bounds::centered(None, size(px(620.), px(124.)), cx);
    bounds.origin.y = (bounds.origin.y - px(160.)).max(px(40.));
    let options = WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), titlebar: None, kind: WindowKind::PopUp, is_resizable: false, is_minimizable: false, ..Default::default() };
    cx.open_window(options, |window, cx| {
        window.activate_window();
        cx.new(|cx| Quick::new(window, cx))
    }).detach_and_log_err(cx);
}

impl Quick {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let line = cx.new(|cx| InputState::new(window, cx).placeholder("bank tomorrow at 10 am"));
        line.update(cx, |line, cx| line.focus(window, cx));
        let _input = cx.subscribe_in(&line, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => this.think(cx),
            InputEvent::PressEnter { .. } => this.add(window, cx),
            _ => {}
        });
        let _away = cx.observe_window_activation(window, |this, window, cx| {
            if !window.is_window_active() && this.line.read(cx).value().is_empty() {
                window.remove_window();
            }
        });
        Self { line, open: cx.global::<Home>().with(|vault| vault.is_open()), said: None, problem: None, _input, _away }
    }

    fn think(&mut self, cx: &mut Context<Self>) {
        let words = self.line.read(cx).value().trim().to_owned();
        let zone = TimeZone::system();
        self.problem = None;
        self.said = (!words.is_empty()).then(|| {
            let proposal = parse_quick(&words, now_ms(), &zone);
            let proposal = ai::Proposal { kind: proposal.kind, fields: proposal.fields, summary: proposal.summary };
            let (name, more) = said(&proposal, &zone);
            let what = face(&proposal.kind).1;
            if more.is_empty() { format!("{what}: {name}") } else { format!("{what}: {name}, {more}") }.into()
        });
        cx.notify();
    }

    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let words = self.line.read(cx).value().trim().to_owned();
        if words.is_empty() {
            return window.remove_window();
        }
        let done = cx.global::<Home>().with(|vault| {
            if !vault.is_open() {
                return vault.drop_note(&words, false);
            }
            let (now, zone) = (now_ms(), TimeZone::system());
            let proposal = locked_note(&words, now, now, &zone);
            vault.save(ember_core::parse::blank(&proposal.kind, proposal.fields, now)?).map(drop)
        });
        match done {
            Ok(()) => {
                window.remove_window();
                cx.defer(home::changed);
            }
            Err(error) => {
                self.problem = Some(error.to_string().into());
                cx.notify();
            }
        }
    }
}

impl Render for Quick {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (words, color) = match (&self.problem, &self.said) {
            (Some(problem), _) => (problem.clone(), KILN),
            (None, Some(said)) => (said.clone(), GLOW),
            (None, None) if self.open => ("Enter adds it. Esc closes.".into(), DIM),
            (None, None) => ("Ember is locked. This is sealed and added when you unlock.".into(), DIM),
        };
        div().size_full().flex().flex_col().justify_center().gap_2().px_4().bg(rgb(PANEL)).border_1().border_color(rgb(EDGE)).text_color(rgb(TEXT)).font_family(BODY).text_size(px(15.))
            .key_context("Ember")
            .on_action(cx.listener(|_, _: &Close, window, _| window.remove_window()))
            .child(div().flex().items_center().gap_1().child(img("ember/ember.svg").w(px(18.)).h(px(22.))).child(div().flex_1().child(Input::new(&self.line).appearance(false).large())))
            .child(div().pl(px(32.)).truncate().text_size(px(13.)).text_color(rgb(color)).child(words))
    }
}
