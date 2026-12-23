//! Settings: the locks of this laptop, sync, backups and the daily times.
use ember_core::{Error, Record, now_ms, today::{local, text}};
use gpui_kit::{
    component::{input::{Input, InputState}, switch::Switch},
    prelude::FluentBuilder as _,
    *,
};
use jiff::tz::TimeZone;
use serde_json::json;

use crate::{Ember, home::Home, system, theme::*, ui::*};

pub struct Forms {
    pub old: Entity<InputState>,
    pub new: Entity<InputState>,
    pub again: Entity<InputState>,
    pub morning: Entity<InputState>,
    pub night: Entity<InputState>,
}

impl Forms {
    pub fn new(window: &mut Window, cx: &mut Context<Ember>) -> Self {
        let mut field = |hint: &'static str, secret: bool| cx.new(|cx| InputState::new(window, cx).masked(secret).placeholder(hint));
        Self { old: field("Password now", true), new: field("New password", true), again: field("New password again", true), morning: field("08:00", false), night: field("21:30", false) }
    }
}

fn boxed(field: &Entity<InputState>, width: f32) -> Div {
    div().w(px(width)).rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(field).appearance(false))
}

fn part(title: &'static str, note: &'static str) -> Div {
    div().flex().flex_col().gap_3().py_5().border_t_1().border_color(rgb(LINE))
        .child(div().child(div().font_weight(FontWeight::SEMIBOLD).text_color(rgb(BRIGHT)).child(title)).when(!note.is_empty(), |top| top.child(div().text_color(rgb(ASH)).child(note))))
}

/// "9:5" is not a time; "9:05" is 09:05.
fn typed_time(typed: &str) -> Option<String> {
    let (hour, minute) = typed.trim().split_once(':')?;
    let time = jiff::civil::Time::new(hour.parse().ok()?, minute.parse().ok().filter(|_| minute.len() == 2)?, 0, 0).ok()?;
    Some(time.strftime("%H:%M").to_string())
}

impl Ember {
    /// Puts the saved times in their boxes when Settings opens.
    pub(crate) fn fill_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let settings = self.with(|vault| vault.settings().cloned()).unwrap_or_default();
        for (field, key) in [(self.forms.morning.clone(), "morningTime"), (self.forms.night.clone(), "nightTime")] {
            let time = text(&settings, key).to_owned();
            field.update(cx, |field, cx| field.set_value(time, window, cx));
        }
        self.clear_passwords(window, cx);
    }

    pub(crate) fn clear_passwords(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for field in [&self.forms.old, &self.forms.new, &self.forms.again] {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        }
    }

    pub(crate) fn change_settings(&mut self, patch: Record, done: String, cx: &mut Context<Self>) {
        match self.with(|vault| vault.update_settings(patch)) {
            Ok(()) => {
                self.sync_soon();
                self.say(done, cx);
            }
            Err(error) => self.tell(error.to_string(), cx),
        }
    }

    fn save_times(&mut self, cx: &mut Context<Self>) {
        let read = |field: &Entity<InputState>| typed_time(&field.read(cx).value());
        let (Some(morning), Some(night)) = (read(&self.forms.morning), read(&self.forms.night)) else {
            return self.say("Write both times like 08:00 and 21:30.", cx);
        };
        self.change_settings(Record::from_iter([("morningTime".to_owned(), json!(morning)), ("nightTime".to_owned(), json!(night))]), "Times saved".into(), cx);
    }

    pub(crate) fn change_password(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let read = |field: &Entity<InputState>| zeroize::Zeroizing::new(field.read(cx).value().to_string());
        let (old, new, again) = (read(&self.forms.old), read(&self.forms.new), read(&self.forms.again));
        if self.demo {
            return self.say("The demo has no password to change.", cx);
        }
        if new.chars().count() < ember_core::locks::MIN_PASSWORD_CHARS {
            return self.say(format!("Use at least {} characters.", ember_core::locks::MIN_PASSWORD_CHARS), cx);
        }
        if new != again {
            return self.say("The two new passwords are not the same.", cx);
        }
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let part = system::password_part()?;
            let mut vault = vault.lock().unwrap_or_else(|broken| broken.into_inner());
            if !vault.is_password(&old, &part)? {
                return Err(Error::invalid("The password you use now is different."));
            }
            vault.set_password(&new, &part)
        }, |this, (), window, cx| {
            this.clear_passwords(window, cx);
            this.say("Password changed", cx);
        });
    }

    fn switch_hello(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.demo {
            return self.say("Windows Hello is not used in the demo.", cx);
        }
        let vault = self.vault.clone();
        self.work(window, cx, move || {
            let secret = if on { Some(crate::hello_enroll()?) } else { None };
            let mut vault = vault.lock().unwrap_or_else(|broken| broken.into_inner());
            match secret {
                Some(secret) => vault.set_device_lock(&secret),
                None => vault.remove_device_lock(),
            }
        }, move |this, (), _, cx| this.say(if on { "Windows Hello is on" } else { "Windows Hello is off" }, cx));
    }

    fn save_backup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let today = local(now_ms(), &TimeZone::system()).strftime("%Y-%m-%d").to_string();
        let folder = std::env::home_dir().map(|home| home.join("Documents")).filter(|folder| folder.is_dir()).unwrap_or_default();
        let Some(choosing) = crate::system::Choosing::begin() else { return };
        let chosen = cx.prompt_for_new_path(&folder, Some(&format!("ember-backup-{today}.json")));
        let vault = self.vault.clone();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(path))) = chosen.await else { return };
            drop(choosing);
            this.update_in(cx, |this, window, cx| {
                this.work(window, cx, move || {
                    let backup = vault.lock().unwrap_or_else(|broken| broken.into_inner()).backup()?;
                    std::fs::write(&path, backup).map_err(|error| Error::Storage(format!("The backup was not saved: {error}")))
                }, |this, (), _, cx| this.say("Backup saved", cx));
            })
            .ok();
        })
        .detach();
    }

    fn open_backup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(choosing) = crate::system::Choosing::begin() else { return };
        let chosen = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: false, prompt: None });
        let vault = self.vault.clone();
        cx.spawn_in(window, async move |this, cx| {
            let Some(path) = chosen.await.ok().and_then(Result::ok).flatten().and_then(|paths| paths.into_iter().next()) else { return };
            drop(choosing);
            this.update_in(cx, |this, window, cx| {
                this.work(window, cx, move || {
                    let bytes = std::fs::read(&path).map_err(|_| Error::invalid("The file could not be read."))?;
                    vault.lock().unwrap_or_else(|broken| broken.into_inner()).restore_backup(&bytes)
                }, |this, brought, _, cx| {
                    this.sync_soon();
                    this.say(match brought {
                        0 => "Everything in that backup is already here.".to_owned(),
                        1 => "1 entry brought back".to_owned(),
                        n => format!("{n} entries brought back"),
                    }, cx);
                });
            })
            .ok();
        })
        .detach();
    }

    /// Reminders, the shortcut and starting by itself: only for this laptop.
    #[cfg(not(target_os = "macos"))]
    fn here(&self, cx: &mut Context<Self>) -> Div {
        let home = cx.global::<Home>();
        let (choices, works) = (home.choices.clone(), home.shortcut_works());
        let row = |id: &'static str, title: &'static str, note: &'static str, on: bool, change: fn(&mut Self, bool, &mut Context<Self>) -> ember_core::Result<()>, cx: &mut Context<Self>| {
            div().flex().items_center().gap_4()
                .child(div().flex_1().min_w_0().child(div().child(title)).child(div().text_size(px(13.)).text_color(rgb(ASH)).child(note)))
                .child(Switch::new(id).checked(on).accessibility_label(title).on_change(cx.listener(move |this, on: &bool, _, cx| {
                    if let Err(error) = change(this, *on, cx) {
                        this.tell(error.to_string(), cx);
                    }
                    cx.notify();
                })))
        };
        part("This laptop", "")
            .child(row("ring-here", "Ring reminders here", "Your phone rings too. While Ember is locked, a reminder does not say what it is about.", choices.ring, |_, on, cx| cx.global_mut::<Home>().choose(|choices| choices.ring = on), cx))
            .when(cfg!(target_os = "linux"), |part| part.child(div().child("Quick add")
                .child(div().text_size(px(13.)).text_color(rgb(ASH)).child("In your desktop's keyboard settings, give a shortcut the command: ember --quick-add"))))
            .when(cfg!(windows), |part| part.child(row("quick-here", "Quick add with Ctrl+Alt+E", if choices.quick_add && !works { "Another program is using this shortcut." } else { "A small line to type into, from any program." }, choices.quick_add, |_, on, cx| cx.global_mut::<Home>().choose(|choices| choices.quick_add = on), cx)))
            .child(row("start-here", if cfg!(windows) { "Start with Windows" } else { "Start when you sign in" }, "Without a window, only beside the clock. Reminders need Ember to be running.", system::starts_itself(), |_, on, _| system::start_itself(on), cx))
            .child(row("update-here", "Look for new versions", "Once a day, on GitHub. A new version is installed only when you say so and its signature is right.", choices.updates, |_, on, cx| cx.global_mut::<Home>().choose(|choices| choices.updates = on), cx))
    }

    pub(crate) fn settings_page(&self, cx: &mut Context<Self>) -> Div {
        let hello = self.with(|vault| vault.has_device_lock()).unwrap_or(false);
        let unreadable = self.with(|vault| vault.unreadable()).unwrap_or(0);
        let (sync, color) = match &self.synced {
            Some(Ok(())) => ("Everything is sent and received.".into(), SOFT),
            Some(Err(why)) => (SharedString::from(format!("Not synced: {why}")), KILN),
            None if self.server.is_some() => ("Checking your server.".into(), SOFT),
            None => ("This laptop is not connected to a server.".into(), SOFT),
        };
        let server = self.server.as_ref().map(|server| server.address().trim_start_matches("https://").to_owned());
        let password = part("Password for this laptop", "Your phone and browser keep their own.")
            .child(boxed(&self.forms.old, 320.)).child(boxed(&self.forms.new, 320.)).child(boxed(&self.forms.again, 320.))
            .child(div().flex().child(primary("change-password", if self.busy { "Working…" } else { "Change password" }).on_click(cx.listener(|this, _, window, cx| this.change_password(window, cx)))));
        let quick = part("Windows Hello", "").child(
            div().flex().items_center().gap_4().child(div().flex_1().min_w_0().text_color(rgb(SOFT)).child("Open Ember with your face, finger or PIN. Your password is still asked for every 14 days."))
                .child(Switch::new("hello-switch").checked(hello).accessibility_label("Windows Hello").on_change(cx.listener(|this, on: &bool, window, cx| this.switch_hello(*on, window, cx)))),
        );
        let syncing = part("Sync", "")
            .child(div().flex().items_center().gap_4()
                .child(div().flex_1().min_w_0().child(div().text_color(rgb(color)).child(sync)).when_some(server, |side, server| side.child(div().text_size(px(13.)).text_color(rgb(DIM)).child(server))))
                .when(self.live.is_some(), |row| row.child(quiet("sync-now", Some("sync"), "Sync now").on_click(cx.listener(|this, _, _, cx| {
                    this.sync_soon();
                    this.synced = None;
                    cx.notify();
                })))))
            .when(unreadable > 0, |part| part.child(div().text_size(px(13.)).text_color(rgb(GLOW)).child(format!("{unreadable} entries on this laptop could not be opened. They are kept as they are."))));
        let backup = part("Backup", "One sealed file with everything. It opens only with your vault's own key.").child(
            div().flex().gap_2().child(quiet("save-backup", Some("download"), "Save a backup").on_click(cx.listener(|this, _, window, cx| this.save_backup(window, cx))))
                .child(quiet("open-backup", Some("restore"), "Bring back from a backup").on_click(cx.listener(|this, _, window, cx| this.open_backup(window, cx)))),
        );
        let times = part("Morning brief and night review", "The same times on all your devices, in 24 hours.").child(
            div().flex().items_center().gap_3().child("Morning").child(boxed(&self.forms.morning, 92.)).child("Night").child(boxed(&self.forms.night, 92.))
                .child(quiet("save-times", None, "Save times").h(px(38.)).on_click(cx.listener(|this, _, _, cx| this.save_times(cx)))),
        );
        let about = part("About", "").when(!self.demo, |about| about.child(crate::update::line(cx))).child(div().text_color(rgb(SOFT)).child(format!("Ember {} for laptops. Your data is sealed on this laptop before it goes anywhere.", env!("CARGO_PKG_VERSION"))))
            .child(div().text_size(px(13.)).text_color(rgb(DIM)).child("© 2026 Piyush Garg. All rights reserved."));
        self.page("Settings", "", div()).child(
            div().id("settings").flex_1().min_h_0().overflow_y_scroll().child(
                div().max_w(px(620.)).pb_6().child(password).when(self.demo || crate::hello_ready(), |page| page.child(quick)).map(|page| {
                    #[cfg(not(target_os = "macos"))]
                    let page = page.when(!self.demo, |page| page.child(self.here(cx)));
                    page
                }).child(syncing).child(part("Gemma", "The AI that runs on this laptop. Nothing you write leaves it.").child(self.gemma_settings(cx))).child(backup).child(times).child(about),
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn times_are_read_strictly() {
        assert_eq!(["8:05", " 21:30 ", "00:00"].map(typed_time), ["08:05", "21:30", "00:00"].map(|time| Some(time.to_owned())));
        assert_eq!(["9:5", "24:00", "9", "", "ab:cd"].map(typed_time), [const { None }; 5]);
    }
}
