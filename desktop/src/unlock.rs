//! The locked screen: one thing to do, over a bed of coals.
use gpui_kit::{
    component::{Disableable as _, Sizable as _, button::{Button, ButtonVariants as _}, input::Input},
    prelude::FluentBuilder as _,
    *,
};

use crate::{Ember, Stage, demo, system, theme::*};

impl Ember {
    /// The background shared by the screens before the vault is open.
    pub(crate) fn hearth(&self, page: impl IntoElement) -> Div {
        let glow = linear_gradient(0., linear_color_stop(rgba(0xff7a1a38), 0.), linear_color_stop(rgba(0xff7a1a00), 1.));
        div().relative().flex_1().flex().flex_col().items_center().justify_center()
            .child(div().absolute().bottom_0().left_0().right_0().h(relative(0.55)).bg(glow))
            .child(div().relative().child(page))
    }

    pub(crate) fn problem_line(&self) -> Div {
        div().mt_4().h(px(44.)).text_color(rgb(GLOW)).when_some(self.problem.clone(), |line, problem| line.child(problem))
    }

    pub(crate) fn unlock(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let typed = zeroize::Zeroizing::new(self.fields.password.read(cx).value().to_string());
        self.fields.password.update(cx, |password, cx| password.set_value("", window, cx));
        if self.demo {
            if typed.as_str() != demo::PASSWORD {
                return self.tell("Wrong password", cx);
            }
            if let Err(error) = self.with(demo::open) {
                return self.tell(error.to_string(), cx);
            }
            return self.opened_now(window, cx);
        }
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let part = system::password_part()?;
            vault.lock().unwrap_or_else(|broken| broken.into_inner()).unlock_with_password(&typed, &part)
        }, |this, (), window, cx| this.opened_now(window, cx));
    }

    fn unlock_with_hello(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let secret = crate::hello_secret()?;
            vault.lock().unwrap_or_else(|broken| broken.into_inner()).unlock_with_device(&secret)
        }, |this, (), window, cx| this.opened_now(window, cx));
    }

    pub(crate) fn locked(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        // Windows Hello is offered only while it can work: it was set up, and the password was typed in the last 14 days.
        let quick = self.demo || self.with(|vault| vault.has_device_lock().unwrap_or(false) && !vault.password_due().unwrap_or(true));
        let hello = Button::new("hello").primary().large().mt_7().w_full().h(px(44.)).disabled(self.busy)
            .child(div().flex().items_center().gap_2().font_weight(FontWeight::SEMIBOLD).child(icon("fingerprint", 18., COAL)).child("Unlock with Windows Hello"))
            .on_click(cx.listener(|this, _, window, cx| {
                if this.demo { this.tell("The demo password is: demo", cx) } else { this.unlock_with_hello(window, cx) }
            }));
        self.hearth(
            div().w(px(360.)).flex().flex_col()
                .child(img("ember/ember.svg").w(px(42.)).h(px(52.)))
                .child(div().mt_5().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(40.)).line_height(px(44.)).text_color(rgb(BRIGHT)).child("Ember is locked"))
                .child(div().mt_2().text_color(rgb(SOFT)).child("Your notes are sealed until you open it."))
                .when(quick, |page| page.child(hello))
                .child(div().mt_5().mb_2().text_size(px(13.)).text_color(rgb(ASH)).child(if quick { "Or use your password" } else { "Password for this laptop" }))
                .child(Input::new(&self.fields.password).large().mask_toggle())
                .child(self.problem_line())
                .when(!self.demo, |page| page.child(
                    div().id("forgot").cursor_pointer().text_size(px(13.)).text_color(rgb(ASH)).hover(|text| text.text_color(rgb(BRIGHT)))
                        .child("Forgot it? Use your Recovery Code")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.problem = None;
                            this.stage = Stage::Recovery;
                            this.focus_first(window, cx);
                            cx.notify();
                        })),
                )),
        )
    }
}
