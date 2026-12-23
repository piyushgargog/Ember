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
    #[cfg(not(windows))]
    {
        let _ = (words, key, bell);
    }
}

/// Names must not stay in the notification list of a locked Ember.
pub fn clear() {
    #[cfg(windows)]
    windows_toast::clear().ok();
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
