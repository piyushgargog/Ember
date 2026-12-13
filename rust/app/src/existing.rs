use dioxus::prelude::*;
use ember_vault::{
    Header,
    backup::{BackupRecord, decode_secret_key, read_records},
    unlock,
};
use js_sys::{Array, Function, Uint8Array};
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

use crate::RecordList;

#[wasm_bindgen(module = "/js/existing_vault.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = readExistingVault)]
    async fn read_existing_vault() -> Result<Array, JsValue>;
    #[wasm_bindgen(catch, js_name = requestVaultPasskey)]
    async fn request_vault_passkey(passkeys: &str) -> Result<Array, JsValue>;
    #[wasm_bindgen(js_name = startVaultAutoLock)]
    fn start_vault_auto_lock(lock: &Function) -> Function;
}

async fn open_existing_vault(password: &str) -> Result<Vec<BackupRecord>, &'static str> {
    let stored = read_existing_vault()
        .await
        .map_err(|_| "Could not read an Ember vault in this browser.")?;
    let header: Header = serde_json::from_str(&stored.get(0).as_string().unwrap_or_default())
        .map_err(|_| "No Ember vault found in this browser.")?;
    let secret = Zeroizing::new(stored.get(1).as_string().unwrap_or_default());
    stored.set(1, JsValue::UNDEFINED);
    let secret_key =
        decode_secret_key(&secret).map_err(|_| "This browser is missing its Ember Secret Key.")?;
    let passkeys = serde_json::to_string(&header.passkeys).map_err(|_| "Invalid passkey list.")?;
    let proof = request_vault_passkey(&passkeys).await.map_err(
        |_| "Passkey cancelled or unavailable. Choose a registered Ember passkey with PRF support.",
    )?;
    let credential_id = proof.get(0).as_string().unwrap_or_default();
    let bytes = Uint8Array::from(proof.get(1));
    let mut prf = Zeroizing::new([0; 32]);
    bytes.copy_to(&mut *prf);
    bytes.fill(0, 0, 32);
    let key = unlock(&header, password, &secret_key, &credential_id, &prf)
        .map_err(|_| "Unlock failed. Check your master password and passkey.")?;
    let rows = serde_json::from_str::<Vec<serde_json::Value>>(
        &stored.get(2).as_string().unwrap_or_default(),
    )
    .map_err(|_| "Could not read encrypted records.")?;
    read_records(&rows, &key).map_err(|_| "Could not authenticate the encrypted records.")
}

#[component]
pub(crate) fn ExistingVault() -> Element {
    let mut password = use_signal(|| Zeroizing::new(String::new()));
    let mut records = use_signal(|| None::<Vec<BackupRecord>>);
    let mut error = use_signal(|| None::<&'static str>);
    let mut pending = use_signal(|| false);

    rsx! {
        header {
            h1 { "Browser vault" }
            p { "Open the vault already stored in this browser." }
        }
        if records.read().is_some() {
            OpenRecords { records }
        } else {
            form {
                onsubmit: move |event| async move {
                    event.prevent_default();
                    if *pending.peek() || password.peek().is_empty() { return; }
                    pending.set(true);
                    error.set(None);
                    let entered = password.replace(Zeroizing::new(String::new()));
                    match open_existing_vault(&entered).await {
                        Ok(items) => records.set(Some(items)),
                        Err(message) => error.set(Some(message)),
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
                button {
                    r#type: "submit",
                    disabled: *pending.read() || password.read().is_empty(),
                    if *pending.read() { "Unlocking…" } else { "Unlock with passkey" }
                }
                if let Some(message) = *error.read() { p { role: "alert", "{message}" } }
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
fn OpenRecords(mut records: Signal<Option<Vec<BackupRecord>>>) -> Element {
    use_hook(move || {
        let lock = Closure::new(move || records.set(None));
        let stop = start_vault_auto_lock(lock.as_ref().unchecked_ref());
        Rc::new(AutoLock { stop, _lock: lock })
    });
    rsx! {
        button { onclick: move |_| records.set(None), "Lock vault" }
        section { aria_label: "Browser vault records", RecordList { records } }
    }
}
