//! Notifications of the operating system.
use crate::bell::{Answer, Bell, Words};

#[cfg(windows)]
mod windows_toast {
    use windows::{
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{ToastActivatedEventArgs, ToastNotification, ToastNotificationManager},
        core::{HSTRING, Interface as _},
    };

    use super::*;

    /// Windows shows notifications only for a name it knows. Each profile has its own.
    pub fn id() -> HSTRING {
        HSTRING::from(crate::system::profile())
    }

    pub fn register() {
        let name = crate::system::profile();
        let done = windows_registry::CURRENT_USER.create(format!("Software\\Classes\\AppUserModelId\\{name}")).and_then(|key| key.set_string("DisplayName", &name));
        if let Err(error) = done {
            eprintln!("notifications: {error}");
        }
    }

    fn escape(text: &str) -> String {
        text.chars().filter(|letter| !letter.is_control()).take(300).collect::<String>().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
    }

    pub fn xml(words: &Words, key: Option<&str>) -> String {
        let button = |word: &str, act: &str| key.map(|key| format!(r#"<action content="{word}" arguments="{act} {}"/>"#, escape(key))).unwrap_or_default();
        let done = words.done.map(|word| button(word, "done")).unwrap_or_default();
        format!(
            r#"<toast launch="open" scenario="reminder"><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual><actions>{done}{}<action content="Open" arguments="open"/></actions><audio src="ms-winsoundevent:Notification.Reminder"/></toast>"#,
            escape(&words.title), escape(&words.body), button("In 15 minutes", "later"),
        )
    }

    pub fn answer(said: &str) -> Answer {
        match said.split_once(' ') {
            Some(("done", key)) => Answer::Done(key.into()),
            Some(("later", key)) => Answer::Later(key.into()),
            _ => Answer::Open,
        }
    }

    pub fn show(words: &Words, key: Option<&str>, bell: &Bell) -> windows::core::Result<()> {
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(xml(words, key)))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        let bell = bell.clone();
        toast.Activated(&TypedEventHandler::new(move |_, args: windows::core::Ref<windows::core::IInspectable>| {
            let said = args.ok()?.cast::<ToastActivatedEventArgs>()?.Arguments()?;
            bell.answer(answer(&said.to_string()));
            Ok(())
        }))?;
        ToastNotificationManager::CreateToastNotifierWithId(&id())?.Show(&toast)
    }

    pub fn clear() -> windows::core::Result<()> {
        ToastNotificationManager::History()?.ClearWithId(&id())
    }
}

/// The notifications of the Linux desktops (org.freedesktop.Notifications).
#[cfg(target_os = "linux")]
mod linux_toast {
    use std::{collections::HashMap, sync::{Mutex, OnceLock}, thread};

    use zbus::{blocking::{Connection, Proxy}, zvariant::Value};

    use super::*;

    /// The notifications on the screen, and the reminder behind each.
    static SHOWN: Mutex<Vec<(u32, Option<String>)>> = Mutex::new(Vec::new());
    static BUS: OnceLock<Connection> = OnceLock::new();

    fn proxy() -> zbus::Result<Proxy<'static>> {
        let bus = match BUS.get() {
            Some(bus) => bus.clone(),
            None => BUS.get_or_init({ let bus = Connection::session()?; move || bus }).clone(),
        };
        Proxy::new_owned(bus, "org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications")
    }

    fn shown() -> std::sync::MutexGuard<'static, Vec<(u32, Option<String>)>> {
        SHOWN.lock().unwrap_or_else(|broken| broken.into_inner())
    }

    pub fn answer(act: &str, key: Option<String>) -> Answer {
        match (act, key) {
            ("done", Some(key)) => Answer::Done(key),
            ("later", Some(key)) => Answer::Later(key),
            _ => Answer::Open,
        }
    }

    /// Many desktops read the text as markup.
    pub fn plain(text: &str) -> String {
        text.chars().filter(|letter| !letter.is_control()).take(300).collect::<String>().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }

    /// Hears the buttons. One listener for as long as Ember runs.
    fn hear(bell: &Bell) -> zbus::Result<()> {
        static HEARS: OnceLock<()> = OnceLock::new();
        if HEARS.get().is_some() {
            return Ok(());
        }
        let mut signals = proxy()?.receive_all_signals()?;
        if HEARS.set(()).is_err() {
            return Ok(());
        }
        let bell = bell.clone();
        thread::spawn(move || {
            for signal in &mut signals {
                let name = signal.header().member().map(|name| name.to_string()).unwrap_or_default();
                let take = |id: u32| {
                    let mut shown = shown();
                    shown.iter().position(|(have, _)| *have == id).map(|at| shown.swap_remove(at).1)
                };
                if name == "ActionInvoked" && let Ok((id, act)) = signal.body().deserialize::<(u32, String)>() {
                    // Other programs' notifications are told about here too.
                    if let Some(key) = take(id) {
                        bell.answer(answer(&act, key));
                    }
                } else if name == "NotificationClosed" && let Ok((id, _)) = signal.body().deserialize::<(u32, u32)>() {
                    take(id);
                }
            }
        });
        Ok(())
    }

    pub fn show(words: &Words, key: Option<&str>, bell: &Bell) -> zbus::Result<()> {
        hear(bell)?;
        let mut acts = vec!["default", "Open"];
        if key.is_some() {
            acts.extend(words.done.iter().flat_map(|word| ["done", *word]));
            acts.extend(["later", "In 15 minutes"]);
        }
        // Critical: a reminder stays until it is answered, as on Windows.
        let hints = HashMap::from([("urgency", Value::U8(2)), ("category", Value::from("im.received")), ("desktop-entry", Value::from("ember"))]);
        let title: String = words.title.chars().filter(|letter| !letter.is_control()).take(300).collect();
        // Held until the number is known, so that a very fast answer still finds it.
        let mut shown = shown();
        let id: u32 = proxy()?.call("Notify", &(crate::system::profile(), 0u32, "ember", title, plain(&words.body), acts, hints, 0i32))?;
        shown.push((id, key.map(str::to_owned)));
        Ok(())
    }

    pub fn clear() -> zbus::Result<()> {
        let ids: Vec<u32> = std::mem::take(&mut *shown()).into_iter().map(|(id, _)| id).collect();
        if ids.is_empty() {
            return Ok(());
        }
        let proxy = proxy()?;
        for id in ids {
            proxy.call::<_, _, ()>("CloseNotification", &(id,)).ok();
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn text_is_no_markup_and_answers_come_back() {
            assert_eq!(plain("R&D <b>\n"), "R&amp;D &lt;b&gt;");
            assert_eq!(answer("done", Some("k1".into())), Answer::Done("k1".into()));
            assert_eq!(answer("later", Some("k1".into())), Answer::Later("k1".into()));
            assert_eq!(answer("default", Some("k1".into())), Answer::Open);
            assert_eq!(answer("done", None), Answer::Open);
        }
    }
}

/// Tells the system who is speaking. Once, at the start.
pub fn register() {
    #[cfg(windows)]
    windows_toast::register();
}

pub fn show(words: &Words, key: Option<&str>, bell: &Bell) {
    #[cfg(windows)]
    if let Err(error) = windows_toast::show(words, key, bell) {
        eprintln!("notification: {error}");
    }
    #[cfg(target_os = "linux")]
    if let Err(error) = linux_toast::show(words, key, bell) {
        eprintln!("notification: {error}");
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (words, key, bell);
    }
}

/// Names must not stay in the notification list of a locked Ember.
pub fn clear() {
    #[cfg(windows)]
    windows_toast::clear().ok();
    #[cfg(target_os = "linux")]
    linux_toast::clear().ok();
}

#[cfg(all(test, windows))]
mod tests {
    use super::{windows_toast::{answer, xml}, *};

    #[test]
    fn titles_cannot_add_buttons_and_answers_come_back() {
        let words = Words { title: "a\"/><action content=\"x\"/>".into(), body: "R&D <b>".into(), done: Some("Done") };
        let xml = xml(&words, Some("k1"));
        assert_eq!(xml.matches("<action ").count(), 3);
        assert!(xml.contains("R&amp;D &lt;b&gt;"));
        assert_eq!(answer("done k1"), Answer::Done("k1".into()));
        assert_eq!(answer("later k1"), Answer::Later("k1".into()));
        assert_eq!(answer("open"), Answer::Open);
    }
}
