#![forbid(unsafe_code)]

use dioxus::prelude::*;
use ember_vault::backup::{BackupRecord, read_backup};
use zeroize::Zeroizing;

fn main() {
    dioxus::launch(App);
}

#[component]
fn App() -> Element {
    let mut backup = use_signal(|| None::<Vec<u8>>);
    let mut filename = use_signal(String::new);
    let mut recovery = use_signal(|| Zeroizing::new(String::new()));
    let mut records = use_signal(|| None::<Vec<BackupRecord>>);
    let mut error = use_signal(String::new);
    let mut reading = use_signal(|| false);

    rsx! {
        document::Title { "Ember" }
        document::Link { rel: "stylesheet", href: asset!("/assets/ember.css") }
        main {
            header {
                p { class: "wordmark", "Ember" }
                h1 { "Open an encrypted backup" }
                p { "View the records on this device using your Recovery Code." }
            }
            if records.read().is_some() {
                button {
                    class: "secondary",
                    onclick: move |_| { records.set(None); backup.set(None); filename.set(String::new()); },
                    "Lock backup"
                }
                section { aria_label: "Backup records",
                    if let Some(items) = records.read().as_ref() {
                        if items.is_empty() { p { "This backup has no active records." } }
                        for item in items {
                            article { key: "{item.id}",
                                p { class: "kind", "{item.kind}" }
                                h2 { if !item.title.is_empty() { "{item.title}" } else if !item.name.is_empty() { "{item.name}" } else { "Untitled" } }
                                if !item.body.is_empty() { p { class: "record-content", "{item.body}" } }
                                if !item.notes.is_empty() { p { class: "record-content", "{item.notes}" } }
                            }
                        }
                    }
                }
            } else {
                form {
                    onsubmit: move |event| {
                        event.prevent_default();
                        let result = backup.read().as_ref().map(|bytes| read_backup(bytes, &recovery.read()));
                        recovery.set(Zeroizing::new(String::new()));
                        match result {
                            Some(Ok(items)) => { error.set(String::new()); records.set(Some(items)); }
                            Some(Err(issue)) => error.set(issue.to_string()),
                            None => error.set("Choose a backup file first.".into()),
                        }
                    },
                    label { r#for: "ember-file", "Backup file" }
                    input {
                        id: "ember-file",
                        r#type: "file",
                        accept: ".json,application/json",
                        onchange: move |event| async move {
                            error.set(String::new());
                            backup.set(None);
                            if let Some(file) = event.files().first().cloned() {
                                filename.set(file.name());
                                reading.set(true);
                                match file.read_bytes().await {
                                    Ok(bytes) => backup.set(Some(bytes.to_vec())),
                                    Err(_) => error.set("Could not read that file.".into()),
                                }
                                reading.set(false);
                            }
                        }
                    }
                    if !filename.read().is_empty() { p { class: "selected-file", "{filename}" } }
                    label { r#for: "ember-recovery", "Recovery Code" }
                    input {
                        id: "ember-recovery",
                        r#type: "password",
                        autocomplete: "off",
                        value: "{recovery.read().as_str()}",
                        oninput: move |event| recovery.set(Zeroizing::new(event.value())),
                    }
                    button {
                        r#type: "submit",
                        disabled: *reading.read() || backup.read().is_none() || recovery.read().is_empty(),
                        if *reading.read() { "Reading…" } else { "Unlock backup" }
                    }
                    if !error.read().is_empty() { p { role: "alert", "{error}" } }
                }
            }
        }
    }
}
