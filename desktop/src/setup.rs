//! Connecting this laptop to a vault that already exists: the server, the Recovery Code, then this laptop's own
//! password and Windows Hello. The vault's header is only read, so every other device keeps working.
use std::sync::Arc;

use ember_core::{Error, header, locks::MIN_PASSWORD_CHARS, server, sync};
use gpui_kit::{
    component::{Disableable as _, Sizable as _, button::{Button, ButtonVariants as _}, input::{Input, InputState}},
    prelude::FluentBuilder as _,
    *,
};
use zeroize::Zeroizing;

use crate::{Ember, Stage, system, theme::*};

impl Ember {
    /// Reads a field once and empties it.
    fn take(&self, field: &Entity<InputState>, window: &mut Window, cx: &mut Context<Self>) -> Zeroizing<String> {
        let typed = Zeroizing::new(field.read(cx).value().to_string());
        field.update(cx, |field, cx| field.set_value("", window, cx));
        typed
    }

    fn connect(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let address = self.fields.server.read(cx).value().to_string();
        let code = self.take(&self.fields.code.clone(), window, cx);
        if code.trim().is_empty() {
            return self.tell("Type your server's setup code.", cx);
        }
        self.work(window, cx, move || {
            let link = server::pair(&address, &code, &system::computer_name())?;
            system::save_link(&link)?;
            Ok(link)
        }, |this, link, _, cx| {
            this.server = Some(Arc::new(server::Server::new(link, system::save_link)));
            cx.global_mut::<crate::home::Home>().server = this.server.clone();
            this.stage = Stage::Recovery;
            cx.notify();
        });
    }

    fn open_with_recovery(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let code = self.take(&self.fields.recovery.clone(), window, cx);
        let (server, vault) = (self.server.clone(), self.vault.clone());
        self.work(window, cx, move || {
            // A forgotten password needs no network: this laptop already has the header.
            let have = vault.lock().unwrap_or_else(|broken| broken.into_inner()).header()?;
            let header = match (have, server) {
                (Some(header), _) => header,
                (None, Some(server)) => sync::fetch_header(&*server)?,
                (None, None) => return Err(Error::invalid("Connect this laptop to your server first.")),
            };
            let key = header::key_from_recovery(&header, &code)?;
            let mut vault = vault.lock().unwrap_or_else(|broken| broken.into_inner());
            vault.join(&header)?;
            vault.unlock(key)
        }, |this, (), _, cx| {
            this.stage = Stage::Password;
            cx.notify();
        });
    }

    fn choose_password(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let password = self.take(&self.fields.password.clone(), window, cx);
        let again = self.take(&self.fields.again.clone(), window, cx);
        if password.chars().count() < MIN_PASSWORD_CHARS {
            return self.tell(format!("Use at least {MIN_PASSWORD_CHARS} characters."), cx);
        }
        if password != again {
            return self.tell("The two passwords are not the same. Type them again.", cx);
        }
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let part = system::new_password_part()?;
            vault.lock().unwrap_or_else(|broken| broken.into_inner()).set_password(&password, &part)
        }, |this, (), window, cx| {
            if crate::hello_ready() {
                this.stage = Stage::Hello;
                cx.notify();
            } else {
                this.opened_now(window, cx);
            }
        });
    }

    fn add_hello(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let secret = crate::hello_enroll()?;
            vault.lock().unwrap_or_else(|broken| broken.into_inner()).set_device_lock(&secret)
        }, |this, (), window, cx| this.opened_now(window, cx));
    }

    pub(crate) fn next_step(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.stage {
            Stage::Connect => self.connect(window, cx),
            Stage::Recovery => self.open_with_recovery(window, cx),
            Stage::Password => self.choose_password(window, cx),
            Stage::Hello => self.add_hello(window, cx),
            Stage::Locked => self.unlock(window, cx),
            Stage::Open => {}
        }
    }

    pub(crate) fn setup(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let label = |text: &'static str| div().mt_4().mb_2().text_size(px(13.)).text_color(rgb(ASH)).child(text);
        let field = |field: &Entity<InputState>| Input::new(field).large();
        let (title, why, fields, action) = match self.stage {
            Stage::Connect => ("Connect this laptop", "Use the address of your Ember server and its setup code. Your phone and browser stay connected.",
                div().child(label("Server address")).child(field(&self.fields.server)).child(label("Setup code")).child(field(&self.fields.code).mask_toggle()), "Connect"),
            Stage::Recovery => ("Open your vault", "Type the Recovery Code from your Recovery Kit. It is used once on this laptop and is not saved.",
                div().child(label("Recovery Code")).child(field(&self.fields.recovery).mask_toggle()), "Open vault"),
            Stage::Password => ("Choose a password", "It opens Ember on this laptop only. Your phone and browser keep their own.",
                div().child(label("Password")).child(field(&self.fields.password).mask_toggle()).child(label("Same password again")).child(field(&self.fields.again).mask_toggle()), "Save password"),
            _ => ("Use Windows Hello?", "Open Ember with your face, finger or PIN. Your password still works, and is asked for every 14 days.", div(), "Turn on Windows Hello"),
        };
        let step = match self.stage {
            Stage::Connect => 1,
            Stage::Recovery => 2,
            _ => 3,
        };
        // Here because the password was forgotten, not to connect a new laptop.
        let forgot = self.stage == Stage::Recovery && self.with(|vault| vault.has_password().unwrap_or(false));
        self.hearth(
            div().w(px(420.)).flex().flex_col()
                .when(!forgot, |page| page.child(div().text_size(px(13.)).text_color(rgb(GLOW)).child(format!("Step {step} of 3"))))
                .child(div().mt_2().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(38.)).line_height(px(44.)).text_color(rgb(BRIGHT)).child(title))
                .child(div().mt_2().text_color(rgb(SOFT)).child(why))
                .child(fields)
                .child(Button::new("next").primary().large().mt_6().w_full().h(px(44.)).disabled(self.busy)
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(if self.busy { "Working…" } else { action }))
                    .on_click(cx.listener(|this, _, window, cx| this.next_step(window, cx))))
                .when(self.stage == Stage::Hello, |page| page.child(
                    div().id("skip").mt_4().cursor_pointer().text_color(rgb(ASH)).hover(|text| text.text_color(rgb(BRIGHT))).child("Not now")
                        .on_click(cx.listener(|this, _, window, cx| this.opened_now(window, cx))),
                ))
                .when(forgot, |page| page.child(
                    div().id("back").mt_4().cursor_pointer().text_color(rgb(ASH)).hover(|text| text.text_color(rgb(BRIGHT))).child("Back to the password")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.take(&this.fields.recovery.clone(), window, cx);
                            this.problem = None;
                            this.stage = Stage::Locked;
                            this.focus_first(window, cx);
                            cx.notify();
                        })),
                ))
                .child(self.problem_line()),
        )
    }
}
