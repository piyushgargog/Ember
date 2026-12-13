use dioxus::prelude::*;
use ember_vault::{
    DataKey, Header, Sealed,
    backup::{BackupRecord, decode_secret_key, read_records},
    browser_unlock::unlock_browser_device,
    local::{new_record_id, write_note},
    unlock,
};
use js_sys::{Array, Date, Function, Uint8Array};
use serde_json::Value;
use std::{cell::RefCell, rc::Rc};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

#[wasm_bindgen(module = "/js/existing_vault.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = readExistingVault)]
    async fn read_existing_vault(include_secret: bool) -> Result<Array, JsValue>;
    #[wasm_bindgen(catch, js_name = writeExistingNote)]
    async fn write_existing_note(
        recovery: &str,
        expected_device: Option<String>,
        device: &str,
        expected_row: &str,
        row: &str,
    ) -> Result<String, JsValue>;
    #[wasm_bindgen(catch, js_name = requestVaultPasskey)]
    async fn request_vault_passkey(passkeys: &str) -> Result<Array, JsValue>;
    #[wasm_bindgen(js_name = startVaultAutoLock)]
    fn start_vault_auto_lock(lock: &Function) -> Function;
}

#[wasm_bindgen(module = "/js/browser_unlock.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = browserDeviceUnlockAvailable)]
    async fn browser_device_unlock_available() -> Result<bool, JsValue>;
    #[wasm_bindgen(catch, js_name = attemptBrowserDeviceUnlock)]
    async fn attempt_browser_device_unlock(
        salt: &str,
        recovery: &str,
        verify: &Function,
    ) -> Result<i32, JsValue>;
}

struct BrowserSnapshot {
    header: Header,
    rows: Vec<Value>,
    device: Option<String>,
}

impl BrowserSnapshot {
    fn parse(stored: &Array) -> Result<Self, &'static str> {
        let header = serde_json::from_str(&stored.get(0).as_string().unwrap_or_default())
            .map_err(|_| "No Ember vault found in this browser.")?;
        let rows = serde_json::from_str(&stored.get(2).as_string().unwrap_or_default())
            .map_err(|_| "Could not read encrypted records.")?;
        let device = stored.get(3).as_string();
        Ok(Self {
            header,
            rows,
            device,
        })
    }
}

struct OpenVault {
    key: DataKey,
    recovery: Sealed,
    stored_device: Option<String>,
    device: String,
    rows: Vec<Value>,
    records: Vec<BackupRecord>,
}

struct NoteDraft {
    id: Option<String>,
    title: Zeroizing<String>,
    body: Zeroizing<String>,
}

impl NoteDraft {
    fn new(note: Option<&BackupRecord>) -> Self {
        Self {
            id: note.map(|note| note.id.clone()),
            title: Zeroizing::new(note.map(|note| note.title.clone()).unwrap_or_default()),
            body: Zeroizing::new(note.map(|note| note.body.clone()).unwrap_or_default()),
        }
    }
}

async fn open_existing_vault(
    password: &str,
    device_passphrase: Option<&str>,
) -> Result<OpenVault, String> {
    let stored = read_existing_vault(true)
        .await
        .map_err(|_| "Could not read an Ember vault in this browser.")?;
    let BrowserSnapshot {
        header,
        rows,
        device,
    } = BrowserSnapshot::parse(&stored)?;
    let secret = Zeroizing::new(stored.get(1).as_string().unwrap_or_default());
    stored.set(1, JsValue::UNDEFINED);
    let secret_key =
        decode_secret_key(&secret).map_err(|_| "This browser is missing its Ember Secret Key.")?;
    let key = if let Some(passphrase) = device_passphrase {
        open_with_browser_device(&header, password, passphrase, &secret_key).await?
    } else {
        open_with_passkey(&header, password, &secret_key).await?
    };
    let records =
        read_records(&rows, &key).map_err(|_| "Could not authenticate the encrypted records.")?;
    let local_device = device
        .clone()
        .map(Ok)
        .unwrap_or_else(new_record_id)
        .map_err(|_| "Could not generate this browser's device ID.")?;
    Ok(OpenVault {
        key,
        recovery: header.recovery,
        stored_device: device,
        device: local_device,
        rows,
        records,
    })
}

async fn open_with_passkey(
    header: &Header,
    password: &str,
    secret_key: &[u8; 20],
) -> Result<DataKey, &'static str> {
    let passkeys = serde_json::to_string(&header.passkeys).map_err(|_| "Invalid passkey list.")?;
    let proof = request_vault_passkey(&passkeys).await.map_err(
        |_| "Passkey cancelled or unavailable. Choose a registered Ember passkey with PRF support.",
    )?;
    let credential_id = proof.get(0).as_string().unwrap_or_default();
    let bytes = Uint8Array::from(proof.get(1));
    let mut prf = Zeroizing::new([0; 32]);
    bytes.copy_to(&mut *prf);
    bytes.fill(0, 0, 32);
    unlock(header, password, secret_key, &credential_id, &prf)
        .map_err(|_| "Unlock failed. Check your master password and passkey.")
}

async fn open_with_browser_device(
    header: &Header,
    password: &str,
    device_passphrase: &str,
    secret_key: &[u8; 20],
) -> Result<DataKey, String> {
    let unlocked = Rc::new(RefCell::new(None));
    let result = Rc::clone(&unlocked);
    let credentials = (
        header.clone(),
        Zeroizing::new(password.to_owned()),
        Zeroizing::new(device_passphrase.to_owned()),
        Zeroizing::new(*secret_key),
    );
    let verify = Closure::<dyn FnMut(Uint8Array) -> bool>::new(move |input: Uint8Array| {
        let clear = Zeroizing::new(input.to_vec());
        let (header, password, device_passphrase, secret_key) = &credentials;
        let mut key = result.borrow_mut();
        *key = unlock_browser_device(header, password, device_passphrase, secret_key, &clear).ok();
        key.is_some()
    });
    let outcome = attempt_browser_device_unlock(
        &header.salt,
        &header.recovery.c,
        verify.as_ref().unchecked_ref(),
    )
    .await
    .map_err(|_| "The browser could not verify this local unlock.")?;
    match outcome {
        0 => unlocked
            .borrow_mut()
            .take()
            .ok_or_else(|| "The browser could not verify this local unlock.".into()),
        -2 => Err(
            "Local unlock was removed after 5 failed attempts. Use your passkey to unlock.".into(),
        ),
        1..=4 => Err(format!("Local unlock failed. {outcome} attempts left.")),
        _ => Err("Local unlock is unavailable. Use your passkey to unlock.".into()),
    }
}

#[component]
pub(crate) fn ExistingVault() -> Element {
    let mut password = use_signal(|| Zeroizing::new(String::new()));
    let mut device_passphrase = use_signal(|| Zeroizing::new(String::new()));
    let mut vault = use_signal(|| None::<OpenVault>);
    let mut error = use_signal(|| None::<String>);
    let mut pending = use_signal(|| false);
    let mut local_available = use_signal(|| None::<bool>);
    let mut use_local = use_signal(|| false);
    use_future(move || async move {
        let available = browser_device_unlock_available().await.unwrap_or(false);
        local_available.set(Some(available));
        use_local.set(available);
    });

    rsx! {
        header {
            h1 { "Browser vault" }
            p { "Open the vault already stored in this browser." }
        }
        if vault.read().is_some() {
            OpenRecords { vault }
        } else if local_available.read().is_none() {
            p { role: "status", "Checking this browser's unlock options…" }
        } else {
            form {
                onsubmit: move |event| async move {
                    event.prevent_default();
                    let local_unlock = *use_local.peek();
                    if *pending.peek() || password.peek().is_empty()
                        || (local_unlock && device_passphrase.peek().is_empty()) { return; }
                    pending.set(true);
                    error.set(None);
                    let entered = password.replace(Zeroizing::new(String::new()));
                    let device = device_passphrase.replace(Zeroizing::new(String::new()));
                    match open_existing_vault(&entered, local_unlock.then_some(device.as_str())).await {
                        Ok(open) => vault.set(Some(open)),
                        Err(message) => {
                            error.set(Some(message));
                            if local_unlock && !browser_device_unlock_available().await.unwrap_or(false) {
                                use_local.set(false);
                                local_available.set(Some(false));
                            }
                        },
                    }
                    pending.set(false);
                },
                label { r#for: "vault-password", "Master password" }
                input {
                    id: "vault-password",
                    r#type: "password",
                    autocomplete: "current-password",
                    value: "{password.read().as_str()}",
                    oninput: move |event| password.set(Zeroizing::new(event.value())),
                    disabled: *pending.read(),
                }
                if *use_local.read() {
                    label { r#for: "vault-device-passphrase", "Ember device passphrase" }
                    input {
                        id: "vault-device-passphrase",
                        r#type: "password",
                        autocomplete: "off",
                        value: "{device_passphrase.read().as_str()}",
                        oninput: move |event| device_passphrase.set(Zeroizing::new(event.value())),
                        disabled: *pending.read(),
                    }
                }
                button {
                    r#type: "submit",
                    disabled: *pending.read() || password.read().is_empty()
                        || (*use_local.read() && device_passphrase.read().is_empty()),
                    if *pending.read() { "Unlocking…" }
                    else if *use_local.read() { "Unlock in this browser" }
                    else { "Unlock with passkey" }
                }
                if local_available.read().unwrap_or(false) {
                    button {
                        r#type: "button",
                        class: "secondary",
                        disabled: *pending.read(),
                        onclick: move |_| {
                            use_local.toggle();
                            password.set(Zeroizing::new(String::new()));
                            device_passphrase.set(Zeroizing::new(String::new()));
                            error.set(None);
                        },
                        if *use_local.read() { "Use password + passkey" } else { "Use this browser's device passphrase" }
                    }
                }
                if let Some(message) = error.read().as_ref() { p { role: "alert", "{message}" } }
            }
        }
    }
}

struct AutoLock {
    stop: Function,
    _lock: Closure<dyn FnMut()>,
}

impl Drop for AutoLock {
    fn drop(&mut self) {
        let _ = self.stop.call0(&JsValue::UNDEFINED);
    }
}

#[component]
fn OpenRecords(mut vault: Signal<Option<OpenVault>>) -> Element {
    let mut draft = use_signal(|| None::<NoteDraft>);
    let mut busy = use_signal(|| false);
    let mut status = use_signal(|| None::<&'static str>);
    let mut error = use_signal(|| None::<&'static str>);
    use_hook(move || {
        let lock = Closure::new(move || vault.set(None));
        let stop = start_vault_auto_lock(lock.as_ref().unchecked_ref());
        Rc::new(AutoLock { stop, _lock: lock })
    });
    rsx! {
        div { class: "actions",
            button { class: "secondary", onclick: move |_| vault.set(None), "Lock vault" }
            if draft.read().is_none() {
                button {
                    disabled: *busy.read(),
                    onclick: move |_| { draft.set(Some(NoteDraft::new(None))); status.set(None); error.set(None); },
                    "New note"
                }
                button {
                    class: "secondary",
                    disabled: *busy.read(),
                    onclick: move |_| async move {
                        if *busy.peek() { return; }
                        busy.set(true);
                        status.set(None);
                        error.set(None);
                        match reload_records(vault).await {
                            Ok(()) => status.set(Some("Vault records refreshed.")),
                            Err(message) => error.set(Some(message)),
                        }
                        if vault.peek().is_some() { busy.set(false); }
                    },
                    "Refresh records"
                }
            }
        }
        if let Some(message) = *status.read() { p { role: "status", "{message}" } }
        if let Some(message) = *error.read() { p { role: "alert", "{message}" } }
        if let Some(note) = draft.read().as_ref() {
            form {
                class: "note-editor",
                aria_label: "Note editor",
                onsubmit: move |event| async move {
                    event.prevent_default();
                    if *busy.peek() { return; }
                    let prepared = {
                        let session = vault.read();
                        let note = draft.read();
                        match (session.as_ref(), note.as_ref()) {
                            (Some(open), Some(note)) => PreparedNote::new(open, note),
                            _ => return,
                        }
                    };
                    let prepared = match prepared {
                        Ok(prepared) => prepared,
                        Err(message) => { error.set(Some(message)); return; }
                    };
                    busy.set(true);
                    status.set(None);
                    error.set(None);
                    match prepared.commit(vault).await {
                        Ok(()) => { draft.set(None); status.set(Some("Note saved on this device.")); }
                        Err(message) => error.set(Some(message)),
                    }
                    if vault.peek().is_some() { busy.set(false); }
                },
                h2 { if note.id.is_some() { "Edit note" } else { "New note" } }
                label { r#for: "note-title", "Title" }
                input {
                    id: "note-title",
                    value: "{note.title.as_str()}",
                    disabled: *busy.read(),
                    autocomplete: "off",
                    oninput: move |event| if let Some(note) = draft.write().as_mut() { note.title = Zeroizing::new(event.value()); },
                }
                label { r#for: "note-body", "Note" }
                textarea {
                    id: "note-body",
                    rows: 5,
                    value: "{note.body.as_str()}",
                    disabled: *busy.read(),
                    oninput: move |event| if let Some(note) = draft.write().as_mut() { note.body = Zeroizing::new(event.value()); },
                }
                div { class: "actions",
                    button {
                        r#type: "submit",
                        disabled: *busy.read() || note.title.trim().is_empty(),
                        if *busy.read() { "Saving…" } else { "Save note" }
                    }
                    button {
                        class: "secondary",
                        r#type: "button",
                        disabled: *busy.read(),
                        onclick: move |_| { draft.set(None); error.set(None); },
                        "Cancel"
                    }
                }
            }
        }
        section { aria_label: "Browser vault records",
            if let Some(open) = vault.read().as_ref() {
                if open.records.is_empty() { p { "There are no active records." } }
                for item in &open.records {
                    article { key: "{item.id}",
                        p { class: "kind", "{item.kind}" }
                        h2 { if !item.title.is_empty() { "{item.title}" } else if !item.name.is_empty() { "{item.name}" } else { "Untitled" } }
                        if !item.body.is_empty() { p { class: "record-content", "{item.body}" } }
                        if !item.notes.is_empty() { p { class: "record-content", "{item.notes}" } }
                        if item.kind == "note" {
                            button {
                                class: "secondary",
                                disabled: draft.read().is_some() || *busy.read(),
                                onclick: {
                                    let id = item.id.clone();
                                    move |_| {
                                        if let Some(open) = vault.read().as_ref()
                                            && let Some(note) = open.records.iter().find(|record| record.id == id)
                                        {
                                            draft.set(Some(NoteDraft::new(Some(note))));
                                            error.set(None);
                                            status.set(None);
                                        }
                                    }
                                },
                                "Edit note"
                            }
                        }
                    }
                }
            }
        }
    }
}

struct PreparedNote {
    recovery: String,
    expected_device: Option<String>,
    device: String,
    expected_row: String,
    serialized_row: String,
    row: Value,
    display: BackupRecord,
}

impl PreparedNote {
    fn new(open: &OpenVault, note: &NoteDraft) -> Result<Self, &'static str> {
        let expected = note
            .id
            .as_ref()
            .map(|id| {
                open.rows
                    .iter()
                    .find(|row| row["id"].as_str() == Some(id))
                    .ok_or("This note is no longer in the vault.")
            })
            .transpose()?;
        let row = write_note(
            &open.key,
            expected,
            &open.device,
            &note.title,
            &note.body,
            Date::now() as u64,
        )
        .map_err(|_| "Could not encrypt this note.")?;
        let display = read_records(std::slice::from_ref(&row), &open.key)
            .map_err(|_| "Could not verify this note.")?
            .pop()
            .ok_or("Could not verify this note.")?;
        let recovery =
            serde_json::to_string(&open.recovery).map_err(|_| "Could not verify this vault.")?;
        let expected_row =
            serde_json::to_string(&expected).map_err(|_| "Could not read this note.")?;
        let serialized_row =
            serde_json::to_string(&row).map_err(|_| "Could not prepare this note.")?;
        Ok(Self {
            recovery,
            expected_device: open.stored_device.clone(),
            device: open.device.clone(),
            expected_row,
            serialized_row,
            row,
            display,
        })
    }

    async fn commit(self, mut vault: Signal<Option<OpenVault>>) -> Result<(), &'static str> {
        let result = write_existing_note(
            &self.recovery,
            self.expected_device,
            &self.device,
            &self.expected_row,
            &self.serialized_row,
        )
        .await
        .map_err(|_| "The browser could not save this note. Your draft is still open.")?;
        match result.as_str() {
            "vault-changed" => {
                vault.set(None);
                Err("This browser's vault changed. Unlock the current vault.")
            }
            "saved" => {
                if let Some(open) = vault.write().as_mut() {
                    open.stored_device = Some(self.device);
                    if let Some(index) =
                        open.rows.iter().position(|row| row["id"] == self.row["id"])
                    {
                        open.rows[index] = self.row;
                    } else {
                        open.rows.push(self.row);
                    }
                    if let Some(index) = open
                        .records
                        .iter()
                        .position(|record| record.id == self.display.id)
                    {
                        open.records[index] = self.display;
                    } else {
                        open.records.push(self.display);
                    }
                }
                Ok(())
            }
            _ => Err(
                "This note or browser session changed in another window. Your draft is still open.",
            ),
        }
    }
}

async fn reload_records(mut vault: Signal<Option<OpenVault>>) -> Result<(), &'static str> {
    let stored = read_existing_vault(false)
        .await
        .map_err(|_| "Could not reload the browser vault.")?;
    let BrowserSnapshot {
        header,
        rows,
        device,
    } = BrowserSnapshot::parse(&stored)?;
    let mut session = vault.write();
    let open = session.as_mut().ok_or("The vault is locked.")?;
    if open.recovery.c != header.recovery.c || open.recovery.n != header.recovery.n {
        *session = None;
        return Err("This browser's vault changed. Unlock the current vault.");
    }
    let records = read_records(&rows, &open.key)
        .map_err(|_| "Could not authenticate the encrypted records.")?;
    if let Some(device) = &device {
        open.device.clone_from(device);
    }
    open.stored_device = device;
    open.rows = rows;
    open.records = records;
    Ok(())
}
