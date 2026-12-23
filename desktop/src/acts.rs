//! What the buttons in the lists do, and the line that says it was done.
use std::time::Duration;

use ember_core::{Vault, actions::PAID_LABEL, now_ms, today::text, vault::Undo};
use gpui_kit::*;
use jiff::tz::TimeZone;

use crate::{Ember, system, ui::*, vault::secret_of};

/// The line over the bar: what was just done, and how to take it back.
pub struct Notice {
    pub words: SharedString,
    pub undo: Option<Undo>,
    number: u64,
}

impl Ember {
    /// Shows a line for a few seconds.
    pub(crate) fn say(&mut self, words: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.notices += 1;
        let number = self.notices;
        self.notice = Some(Notice { words: words.into(), undo: None, number });
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(6)).await;
            this.update(cx, |this, cx| {
                if this.notice.as_ref().is_some_and(|notice| notice.number == number) {
                    this.notice = None;
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// Something was saved: offer Undo until the next change, and send it to the other devices.
    pub(crate) fn saved(&mut self, done: impl Into<SharedString>, undo: Undo) {
        self.notices += 1;
        self.notice = Some(Notice { words: done.into(), undo: Some(undo), number: self.notices });
        self.problem = None;
        self.sync_soon();
    }

    pub(crate) fn undo_last(&mut self, cx: &mut Context<Self>) {
        let Some(undo) = self.notice.take().and_then(|notice| notice.undo) else { return };
        match self.with(|vault| vault.undo(undo)) {
            Ok(()) => {
                self.sync_soon();
                self.say(ember_core::actions::UNDONE_LABEL, cx);
            }
            Err(error) => self.tell(error.to_string(), cx),
        }
    }

    pub(crate) fn copy_secret(&mut self, secret: &str, cx: &mut Context<Self>) {
        if secret.is_empty() {
            return;
        }
        match system::copy_secret(secret, cx) {
            Ok(()) => self.say("Copied. It is cleared in 30 seconds.", cx),
            Err(error) => self.tell(error.to_string(), cx),
        }
    }

    fn change(&mut self, done: impl Into<SharedString>, cx: &mut Context<Self>, step: impl FnOnce(&mut Vault) -> ember_core::Result<()>) {
        match self.with(|vault| vault.with_undo(step)) {
            Ok(undo) => self.saved(done, undo),
            Err(error) => self.tell(error.to_string(), cx),
        }
        cx.notify();
    }

    pub(crate) fn act(&mut self, id: &str, act: &Act, window: &mut Window, cx: &mut Context<Self>) {
        let zone = TimeZone::system();
        let Some(record) = self.with(|vault| vault.records().ok()?.get(id).cloned()) else {
            if let (Act::Repay, Some(person)) = (act, id.strip_prefix("person/")) {
                self.start_repaying(person, window, cx);
            }
            return;
        };
        let title = name_of(&record).to_owned();
        match act {
            Act::None | Act::Repay => {}
            Act::Toggle if flag(&record, "done") => self.change(format!("Not done: {title}"), cx, |vault| {
                let mut open = (*record).clone();
                open.insert("done".into(), false.into());
                vault.save(open).map(drop)
            }),
            Act::Toggle => self.change(format!("Done: {title}"), cx, |vault| vault.complete_task(id, &zone)),
            Act::Pay => self.change(format!("{PAID_LABEL}: {title}"), cx, |vault| vault.pay_bill(id, None, now_ms(), &zone)),
            Act::Dose(slot) => self.change(format!("Taken: {title}, {}", short_time(slot.rsplit(' ').next().unwrap_or_default())), cx, |vault| vault.take_med(id, slot, now_ms())),
            Act::Reveal => {
                let shown = self.revealed.as_deref() == Some(id);
                self.revealed = (!shown).then(|| id.to_owned());
                cx.notify();
            }
            Act::Copy => self.copy_secret(secret_of(&record), cx),
            Act::Restore => self.change(format!("Restored: {title}"), cx, |vault| vault.restore(id)),
            Act::AskPurge => {
                self.purging = Some(id.to_owned());
                cx.notify();
            }
            Act::Keep => {
                self.purging = None;
                cx.notify();
            }
            Act::Purge => {
                self.purging = None;
                match self.with(|vault| vault.purge(text(&record, "id"))) {
                    Ok(()) => {
                        self.sync_soon();
                        self.say(format!("Deleted forever: {title}"), cx);
                    }
                    Err(error) => self.tell(error.to_string(), cx),
                }
            }
            Act::OpenSecret => self.open_secret(Some(id), window, cx),
            Act::CopySecret => self.copy_space_secret(id, cx),
        }
    }
}
