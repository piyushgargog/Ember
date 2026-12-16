//! Ember server: one Cloudflare Worker in the owner's own account, written in Rust.
//!  - serves the Ember web app (static assets in ./public)
//!  - proves to Android that the Ember app may create passkeys for this domain (assetlinks.json)
//!  - stores encrypted sync files in a Durable Object (SQLite). The server never sees keys or plaintext:
//!    every file is sealed on the device before upload.
//!  - live updates: open web pages hold a WebSocket, an open phone app long-polls, and a closed phone
//!    gets a Firebase push from the owner's own Firebase project (optional).
//!  - Google Calendar: the owner's own Google OAuth client; devices get short-lived access tokens.
//!
//! Devices connect once with the setup code (a Cloudflare secret). Each device then gets its own token.
//! Changing the setup code in Cloudflare disconnects every device.

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use futures_channel::oneshot;
use futures_util::{StreamExt, TryStreamExt};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::*;

const API: &str = "/api/v1/";
const CHUNK: usize = 1024 * 1024;
const MAX_FILE: usize = 64 * 1024 * 1024;
const MAX_TOTAL: i64 = 900 * 1024 * 1024;
const MAX_DEVICES: i64 = 50;
const MAX_FAILURES: i64 = 10;
const FAILURE_WINDOW: i64 = 15 * 60 * 1000;
const WAIT_MS: u64 = 25_000;
const WAKE_DELAY_MS: u64 = 1_500;
const MAX_REMINDERS_PER_MINUTE: i64 = 30;
const CALENDAR_SCOPE: &str = "https://www.googleapis.com/auth/calendar";
const PUSH_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
/// Only Ember's own hidden folder in the owner's Drive, never their files.
const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
/// Drive calls per alarm. Cloudflare's free plan allows 50 outgoing requests per invocation.
const DRIVE_BUDGET: usize = 35;
const LIVE_PROTOCOL: &str = "ember-live";

const SECURITY_HEADERS: [(&str, &str); 6] = [
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Opener-Policy", "same-origin-allow-popups"),
    (
        "Permissions-Policy",
        "camera=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), microphone=(self)",
    ),
    ("Strict-Transport-Security", "max-age=31536000"),
];
// Bearer tokens only, no cookies: any origin may call the API, but only with a device token.
const CORS: [(&str, &str); 5] = [
    ("Access-Control-Allow-Origin", "*"),
    (
        "Access-Control-Allow-Methods",
        "GET, PUT, POST, DELETE, OPTIONS",
    ),
    (
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-Ember-Name, If-Match, If-None-Match",
    ),
    (
        "Access-Control-Expose-Headers",
        "ETag, X-Ember-Modified, X-Ember-Rev",
    ),
    ("Access-Control-Max-Age", "86400"),
];

// ---------- small helpers ----------

fn now() -> i64 {
    Date::now().as_millis() as i64
}

fn iso(ms: i64) -> String {
    js_sys::Date::new(&JsValue::from_f64(ms as f64))
        .to_iso_string()
        .as_string()
        .unwrap_or_default()
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn code_hash(code: &str) -> String {
    sha256_hex(&format!("ember-setup-code:{code}"))
}

/// Constant-time comparison of two equal-length texts.
fn same_text(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("random bytes");
    URL_SAFE_NO_PAD.encode(bytes)
}

fn url_safe(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn digits(text: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())
}

fn valid_id(id: &str) -> bool {
    (8..=128).contains(&id.len()) && url_safe(id)
}
fn valid_push_token(token: &str) -> bool {
    (20..=2048).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'-' || b == b'_')
}
fn valid_nonce(text: &str) -> bool {
    text.len() == 16 && url_safe(text)
}
fn valid_ciphertext(text: &str) -> bool {
    (23..=3500).contains(&text.len()) && url_safe(text)
}

fn valid_client_id(text: &str) -> bool {
    let Some(head) = text.strip_suffix(".apps.googleusercontent.com") else {
        return false;
    };
    let Some((number, rest)) = head.split_once('-') else {
        return false;
    };
    digits(number, 6, 30)
        && (10..=64).contains(&rest.len())
        && rest
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}
fn valid_client_secret(text: &str) -> bool {
    (10..=100).contains(&text.len()) && url_safe(text)
}
fn valid_app_id(text: &str) -> bool {
    let parts: Vec<&str> = text.split(':').collect();
    parts.len() == 4
        && parts[0] == "1"
        && digits(parts[1], 6, 20)
        && parts[2] == "android"
        && (6..=40).contains(&parts[3].len())
        && parts[3]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn valid_api_key(text: &str) -> bool {
    text.len() == 39 && text.starts_with("AIza") && url_safe(text)
}
fn valid_project_id(text: &str) -> bool {
    (5..=30).contains(&text.len())
        && text.as_bytes()[0].is_ascii_lowercase()
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn headers_of(pairs: &[(&str, &str)]) -> Result<Headers> {
    let headers = Headers::new();
    for (name, value) in pairs {
        headers.set(name, value)?;
    }
    Ok(headers)
}

fn respond(body: &Value, status: u16, extra: &[(&str, &str)]) -> Result<Response> {
    let headers = headers_of(&[
        ("Content-Type", "application/json"),
        ("Cache-Control", "no-store"),
    ])?;
    for (name, value) in extra {
        headers.set(name, value)?;
    }
    Ok(Response::from_bytes(serde_json::to_vec(body)?)?
        .with_status(status)
        .with_headers(headers))
}

fn fail(status: u16, error: &str) -> Result<Response> {
    respond(&json!({ "error": error }), status, &[])
}

/// Copies a response and adds headers (a fetched response's own headers cannot be changed).
fn with_headers(response: Response, extra: &[(&str, &str)]) -> Result<Response> {
    let headers = Headers::new();
    for (name, value) in response.headers().entries() {
        headers.set(&name, &value)?;
    }
    for (name, value) in extra {
        headers.set(name, value)?;
    }
    Ok(response.with_headers(headers))
}

fn escape_html(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '&' | '<' | '>' | '"' | '\'' => format!("&#{};", c as u32),
            c => c.to_string(),
        })
        .collect()
}

fn page(title: &str, message: &str, status: u16) -> Result<Response> {
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{t}</title>\n<style>body{{font:16px/1.5 system-ui,sans-serif;background:#141210;color:#f2ede6;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}}main{{max-width:28rem}}h1{{font-size:1.4rem;margin:0 0 .5rem}}p{{color:#c9c1b6;margin:0}}</style></head>\n<body><main><h1>{t}</h1><p>{m}</p></main></body></html>",
        t = escape_html(title),
        m = escape_html(message)
    );
    let headers = headers_of(&[
        ("Content-Type", "text/html; charset=utf-8"),
        ("Cache-Control", "no-store"),
        (
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        ),
    ])?;
    Ok(Response::from_bytes(body.into_bytes())?
        .with_status(status)
        .with_headers(headers))
}

fn email_from_id_token(token: Option<&str>) -> Option<String> {
    let payload = token?.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("email")?
        .as_str()
        .map(|email| email.chars().take(200).collect())
}

fn form(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| {
            format!(
                "{}={}",
                js_sys::encode_uri_component(k),
                js_sys::encode_uri_component(v)
            )
        })
        .collect::<Vec<_>>()
        .join("&")
}

/// One outgoing HTTPS call. Returns the status and body text, or None if the network failed.
async fn send(
    method: Method,
    url: &str,
    headers: &[(&str, &str)],
    body: Option<String>,
) -> Option<(u16, String)> {
    let mut init = RequestInit::new();
    init.with_method(method)
        .with_headers(headers_of(headers).ok()?);
    if let Some(body) = body {
        init.with_body(Some(JsValue::from_str(&body)));
    }
    let request = Request::new_with_init(url, &init).ok()?;
    let mut response = Fetch::Request(request).send().await.ok()?;
    let status = response.status_code();
    Some((status, response.text().await.unwrap_or_default()))
}

async fn send_bytes(
    method: Method,
    url: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Option<(u16, String)> {
    let mut init = RequestInit::new();
    init.with_method(method)
        .with_headers(headers_of(headers).ok()?)
        .with_body(Some(js_sys::Uint8Array::from(body).into()));
    let request = Request::new_with_init(url, &init).ok()?;
    let mut response = Fetch::Request(request).send().await.ok()?;
    let status = response.status_code();
    Some((status, response.text().await.unwrap_or_default()))
}

async fn post_form(url: &str, pairs: &[(&str, &str)]) -> Option<(u16, Value)> {
    let (status, text) = send(
        Method::Post,
        url,
        &[("Content-Type", "application/x-www-form-urlencoded")],
        Some(form(pairs)),
    )
    .await?;
    Some((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

fn env_text(env: &Env, name: &str) -> String {
    env.secret(name)
        .map(|s| s.to_string())
        .or_else(|_| env.var(name).map(|v| v.to_string()))
        .unwrap_or_default()
}

// ---------- stored shapes ----------

#[derive(Deserialize)]
struct Count {
    n: Option<f64>,
}

#[derive(Deserialize, Clone)]
struct Device {
    id: String,
    name: String,
    code_hash: String,
    seen: f64,
    push: Option<String>,
}

#[derive(Deserialize)]
struct FileRow {
    id: String,
    name: String,
    modified: f64,
    rev: f64,
    size: f64,
}

#[derive(Deserialize)]
struct Mirrored {
    id: String,
    drive_id: String,
}

#[derive(Deserialize)]
struct Target {
    id: String,
    push: String,
}

#[derive(serde::Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Firebase {
    app_id: String,
    api_key: String,
    project_id: String,
    sender_id: String,
}

/// The owner's own Google project. The client secret never leaves the server.
#[derive(serde::Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct GoogleConfig {
    client_id: String,
    client_secret: String,
    firebase: Option<Firebase>,
}

#[derive(serde::Serialize, Deserialize, Clone)]
struct GoogleGrant {
    refresh: String,
    email: Option<String>,
    scopes: Vec<String>,
    at: i64,
}

#[derive(serde::Serialize, Deserialize, Clone)]
struct Access {
    token: String,
    exp: i64,
}

// ---------- the vault store ----------

#[durable_object]
pub struct VaultStore {
    state: State,
    env: Env,
    waiters: RefCell<Vec<oneshot::Sender<()>>>,
}

impl DurableObject for VaultStore {
    fn new(state: State, env: Env) -> Self {
        let sql = state.storage().sql();
        for statement in [
            "CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT NOT NULL, modified INTEGER NOT NULL, rev INTEGER NOT NULL, size INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, n))",
            "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, code_hash TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS sends (at INTEGER NOT NULL)",
            // Which server file is which file in the owner's Drive, and the revision copied there.
            "CREATE TABLE IF NOT EXISTS drive (id TEXT PRIMARY KEY, drive_id TEXT NOT NULL, rev INTEGER NOT NULL)",
        ] {
            sql.exec(statement, None).expect("create table");
        }
        let _ = sql.exec("ALTER TABLE devices ADD COLUMN push TEXT", None); // fails once it exists
        // Post-quantum device login: the device's hybrid ML-DSA-65 + Ed25519 key, active after its first login.
        let _ = sql.exec("ALTER TABLE devices ADD COLUMN pq_pk TEXT", None);
        let _ = sql.exec("ALTER TABLE devices ADD COLUMN pq_active INTEGER", None);
        // Locked inbox: the device's X-Wing public key and the tag its vault made for it (checked by devices).
        let _ = sql.exec("ALTER TABLE devices ADD COLUMN inbox_pk TEXT", None);
        let _ = sql.exec("ALTER TABLE devices ADD COLUMN inbox_tag TEXT", None);
        for statement in [
            "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, device TEXT NOT NULL, expires INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS used_sigs (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
            "CREATE TABLE IF NOT EXISTS drops (id TEXT PRIMARY KEY, device TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)",
        ] {
            sql.exec(statement, None).expect("create table");
        }
        // Keeps idle sockets alive without waking this object up.
        if let Ok(pair) = worker::worker_sys::WebSocketRequestResponsePair::new("ping", "pong") {
            state.set_websocket_auto_response(&pair);
        }
        Self {
            state,
            env,
            waiters: RefCell::new(Vec::new()),
        }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        self.route(req).await
    }

    async fn alarm(&self) -> Result<Response> {
        let from: Vec<String> = self.meta("wakeFrom").unwrap_or_default();
        self.set_meta("wakeFrom", None)?;
        // The device that made the change already has it.
        let skip = if from.len() == 1 {
            from[0].clone()
        } else {
            String::new()
        };
        let targets: Vec<Target> = self
            .sql()
            .exec(
                "SELECT id, push FROM devices WHERE push IS NOT NULL AND id <> ?",
                vec![skip.into()],
            )?
            .to_array()?;
        if !from.is_empty() {
            let rev = self.rev().to_string();
            self.send_push(&targets, json!({ "data": { "type": "sync", "rev": rev }, "android": { "priority": "NORMAL", "ttl": "600s", "collapse_key": "ember-sync" } })).await?;
        }
        // A failed Drive copy is retried by the next alarm; it never holds up the phone alerts above.
        let _ = self.mirror_drive().await;
        Response::ok("")
    }

    async fn websocket_message(
        &self,
        _ws: WebSocket,
        _message: WebSocketIncomingMessage,
    ) -> Result<()> {
        Ok(())
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        code: usize,
        _reason: String,
        _clean: bool,
    ) -> Result<()> {
        let code = if code == 1000 || (3000..5000).contains(&code) {
            code as u16
        } else {
            1000
        };
        let _ = ws.close(Some(code), Some("closed"));
        Ok(())
    }

    async fn websocket_error(&self, _ws: WebSocket, _error: Error) -> Result<()> {
        Ok(())
    }
}

impl VaultStore {
    fn sql(&self) -> SqlStorage {
        self.state.storage().sql()
    }

    fn count(&self, query: &str, bindings: Vec<SqlStorageValue>) -> Result<i64> {
        Ok(self
            .sql()
            .exec(query, bindings)?
            .one::<Count>()?
            .n
            .unwrap_or(0.0) as i64)
    }

    fn meta<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        #[derive(Deserialize)]
        struct Row {
            value: String,
        }
        let rows: Vec<Row> = self
            .sql()
            .exec("SELECT value FROM meta WHERE key = ?", vec![key.into()])
            .ok()?
            .to_array()
            .ok()?;
        serde_json::from_str(&rows.first()?.value).ok()
    }

    fn set_meta(&self, key: &str, value: Option<Value>) -> Result<()> {
        match value {
            None => self
                .sql()
                .exec("DELETE FROM meta WHERE key = ?", vec![key.into()])?,
            Some(value) => self.sql().exec(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                vec![key.into(), value.to_string().into()],
            )?,
        };
        Ok(())
    }

    fn rev(&self) -> i64 {
        self.meta::<i64>("rev").unwrap_or(0)
    }

    /// Something changed: tell open pages and apps now, and closed phones shortly after.
    /// Right after Google allows Drive (and whenever a device asks for the config while no copy exists
    /// yet), the first Drive copy starts at once instead of waiting for the next change.
    async fn start_drive_copy(&self) -> Result<()> {
        if !self.drive_ready() || self.meta::<Value>("driveMirror").is_some() {
            return Ok(());
        }
        if self.state.storage().get_alarm().await?.is_none() {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(WAKE_DELAY_MS))
                .await?;
        }
        Ok(())
    }

    async fn changed(&self, from: &str) -> Result<()> {
        let rev = self.rev() + 1;
        self.set_meta("rev", Some(json!(rev)))?;
        self.set_meta("lastFrom", Some(json!(from)))?;
        let message = json!({ "rev": rev, "from": from }).to_string();
        for socket in self.state.get_websockets() {
            let _ = socket.send_with_str(&message);
        }
        for waiter in self.waiters.borrow_mut().drain(..) {
            let _ = waiter.send(());
        }
        let wake = self.push_ready()
            && self.count(
                "SELECT COUNT(*) AS n FROM devices WHERE push IS NOT NULL AND id <> ?",
                vec![from.into()],
            )? > 0;
        if !wake && !self.drive_ready() {
            return Ok(());
        }
        if wake {
            let mut pending: Vec<String> = self.meta("wakeFrom").unwrap_or_default();
            if !pending.iter().any(|id| id == from) {
                pending.push(from.to_string());
            }
            self.set_meta("wakeFrom", Some(json!(pending)))?;
        }
        if self.state.storage().get_alarm().await?.is_none() {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(WAKE_DELAY_MS))
                .await?;
        }
        Ok(())
    }

    async fn route(&self, mut req: Request) -> Result<Response> {
        let url = req.url()?;
        let path: Vec<String> = url.path()[API.len()..]
            .split('/')
            .map(|part| {
                js_sys::decode_uri_component(part)
                    .map(String::from)
                    .unwrap_or_else(|_| "\u{0}".into())
            })
            .collect();
        let parts: Vec<&str> = path.iter().map(String::as_str).collect();
        let method = req.method();

        if parts == ["pair"] && method == Method::Post {
            return self.pair(&mut req).await;
        }
        if parts == ["login"] && method == Method::Post {
            return self.login(&mut req).await;
        }
        if parts == ["google", "callback"] && method == Method::Get {
            return self.google_callback(&url).await;
        }

        let Some(device) = self.device(&req)? else {
            return fail(
                401,
                "This device is not connected to this Ember server. Connect it again with the setup code.",
            );
        };

        match (method, parts.as_slice()) {
            (Method::Get, ["me"]) => respond(
                &json!({ "device": device.id, "name": device.name }),
                200,
                &[],
            ),
            (Method::Get, ["devices"]) => {
                #[derive(Deserialize)]
                struct Row {
                    id: String,
                    name: String,
                    created: f64,
                    seen: f64,
                }
                let rows: Vec<Row> = self
                    .sql()
                    .exec(
                        "SELECT id, name, created, seen FROM devices ORDER BY created",
                        None,
                    )?
                    .to_array()?;
                let devices: Vec<Value> = rows.iter().map(|r| json!({ "id": r.id, "name": r.name, "created": r.created as i64, "seen": r.seen as i64, "current": r.id == device.id })).collect();
                respond(&json!({ "devices": devices }), 200, &[])
            }
            (Method::Delete, ["devices", id]) => {
                self.sql()
                    .exec("DELETE FROM devices WHERE id = ?", vec![(*id).into()])?;
                self.sql()
                    .exec("DELETE FROM sessions WHERE device = ?", vec![(*id).into()])?;
                self.sql()
                    .exec("DELETE FROM drops WHERE device = ?", vec![(*id).into()])?;
                for socket in self.state.get_websockets_with_tag(id) {
                    let _ = socket.close(Some(4001), Some("removed"));
                }
                respond(&json!({ "ok": true }), 200, &[])
            }
            (Method::Put, ["device", "keys"]) => self.register_keys(&mut req, &device).await,
            (Method::Put, ["inbox", "key"]) => self.inbox_key(&mut req, &device).await,
            (Method::Get, ["inbox", "keys"]) => self.inbox_keys(),
            (Method::Post, ["inbox", "drops"]) => self.inbox_drop(&mut req).await,
            (Method::Get, ["inbox", "drops"]) => self.inbox_drops(&device),
            (Method::Delete, ["inbox", "drops", id]) => {
                self.sql().exec(
                    "DELETE FROM drops WHERE id = ? AND device = ?",
                    vec![(*id).into(), device.id.as_str().into()],
                )?;
                respond(&json!({ "ok": true }), 200, &[])
            }
            (Method::Get, ["files"]) => {
                let rows: Vec<FileRow> = self
                    .sql()
                    .exec("SELECT id, name, modified, rev, size FROM files", None)?
                    .to_array()?;
                let files: Vec<Value> = rows.iter().map(|r| json!({ "id": r.id, "name": r.name, "modifiedTime": iso(r.modified as i64), "rev": (r.rev as i64).to_string(), "size": r.size as i64 })).collect();
                respond(
                    &json!({ "files": files }),
                    200,
                    &[("X-Ember-Rev", &self.rev().to_string())],
                )
            }
            (_, ["files", id]) if !valid_id(id) => fail(400, "Invalid file id."),
            (Method::Get, ["files", id]) => self.read(id),
            (Method::Put, ["files", id]) => self.write(id, &mut req, &device.id).await,
            (Method::Delete, ["files", id]) => {
                let existed = self.count(
                    "SELECT COUNT(*) AS n FROM files WHERE id = ?",
                    vec![(*id).into()],
                )? > 0;
                self.sql()
                    .exec("DELETE FROM chunks WHERE id = ?", vec![(*id).into()])?;
                self.sql()
                    .exec("DELETE FROM files WHERE id = ?", vec![(*id).into()])?;
                if existed {
                    self.changed(&device.id).await?;
                }
                respond(&json!({ "ok": true }), 200, &[])
            }
            (Method::Get, ["live"]) => {
                if req
                    .headers()
                    .get("Upgrade")?
                    .map(|v| v.to_ascii_lowercase())
                    != Some("websocket".into())
                {
                    return fail(426, "Open this address as a WebSocket.");
                }
                let pair = WebSocketPair::new()?;
                self.state
                    .accept_websocket_with_tags(&pair.server, &[&device.id]);
                pair.server
                    .send_with_str(json!({ "rev": self.rev() }).to_string())?;
                Ok(Response::from_websocket(pair.client)?
                    .with_headers(headers_of(&[("Sec-WebSocket-Protocol", LIVE_PROTOCOL)])?))
            }
            (Method::Get, ["wait"]) => {
                let after = url
                    .query_pairs()
                    .find(|(k, _)| k == "after")
                    .and_then(|(_, v)| v.parse::<i64>().ok());
                if after == Some(self.rev()) {
                    let (sender, receiver) = oneshot::channel();
                    self.waiters.borrow_mut().push(sender);
                    let timeout = Delay::from(Duration::from_millis(WAIT_MS));
                    futures_util::future::select(Box::pin(receiver), Box::pin(timeout)).await;
                }
                respond(
                    &json!({ "rev": self.rev(), "from": self.meta::<String>("lastFrom") }),
                    200,
                    &[],
                )
            }
            (Method::Get, ["config"]) => {
                self.start_drive_copy().await?;
                self.config(&url, &device)
            }
            (Method::Put, ["push"]) => {
                let body: Value = req.json().await.unwrap_or(Value::Null);
                let Some(token) = body
                    .get("token")
                    .and_then(Value::as_str)
                    .filter(|t| valid_push_token(t))
                else {
                    return fail(400, "Invalid push token.");
                };
                self.sql().exec(
                    "UPDATE devices SET push = NULL WHERE push = ? AND id <> ?",
                    vec![token.into(), device.id.as_str().into()],
                )?;
                self.sql().exec(
                    "UPDATE devices SET push = ? WHERE id = ?",
                    vec![token.into(), device.id.as_str().into()],
                )?;
                respond(&json!({ "ok": true }), 200, &[])
            }
            (Method::Delete, ["push"]) => {
                self.sql().exec(
                    "UPDATE devices SET push = NULL WHERE id = ?",
                    vec![device.id.as_str().into()],
                )?;
                respond(&json!({ "ok": true }), 200, &[])
            }
            (Method::Post, ["push", "reminder"]) => self.reminder(&mut req, &device).await,
            (Method::Put, ["google", "config"]) => self.save_google_config(&mut req).await,
            (Method::Delete, ["google", "config"]) => self.remove_google_config(&mut req).await,
            (Method::Post, ["google", "start"]) => self.google_start(&url),
            (Method::Get, ["google", "token"]) => {
                let grant: Option<GoogleGrant> = self.meta("googleGrant");
                let Some(grant) = grant.filter(|g| g.scopes.iter().any(|s| s == CALENDAR_SCOPE))
                else {
                    return fail(
                        409,
                        "Google Calendar is not connected to this Ember server. Connect Google in Settings.",
                    );
                };
                let Some(access) = self.access().await? else {
                    return fail(
                        409,
                        "Google stopped accepting this Ember server. Connect Google again in Settings.",
                    );
                };
                respond(
                    &json!({ "accessToken": access.token, "expiresAt": access.exp, "email": grant.email }),
                    200,
                    &[],
                )
            }
            (Method::Delete, ["google"]) => {
                self.revoke().await;
                for key in ["googleGrant", "googleAccess", "pushError", "driveMirror"] {
                    self.set_meta(key, None)?;
                }
                self.sql().exec("DELETE FROM drive", None)?;
                respond(&json!({ "ok": true }), 200, &[])
            }
            _ => fail(404, "Not found."),
        }
    }

    /// Checks the setup code with the same lockout as pairing. Returns an error response, or None when it is right.
    fn check_code(&self, code: Option<&str>) -> Result<Option<Response>> {
        let setup = env_text(&self.env, "EMBER_SETUP_CODE");
        if setup.len() < 12 {
            return Ok(Some(fail(
                503,
                "This server has no setup code yet. In Cloudflare, add a secret named EMBER_SETUP_CODE (12 or more characters) to this Worker.",
            )?));
        }
        let now = now();
        self.sql().exec(
            "DELETE FROM failures WHERE at < ?",
            vec![(now - FAILURE_WINDOW).into()],
        )?;
        if self.count("SELECT COUNT(*) AS n FROM failures", vec![])? >= MAX_FAILURES {
            return Ok(Some(respond(
                &json!({ "error": "Too many wrong setup codes. Try again in 15 minutes." }),
                429,
                &[("Retry-After", "900")],
            )?));
        }
        if !same_text(&code_hash(code.unwrap_or("")), &code_hash(&setup)) {
            self.sql()
                .exec("INSERT INTO failures (at) VALUES (?)", vec![now.into()])?;
            return Ok(Some(fail(403, "That setup code is not right.")?));
        }
        Ok(None)
    }

    /// Stores this device's hybrid public key. It takes over only after a signed login succeeds, so a
    /// device whose upgrade fails keeps working with its token.
    async fn register_keys(&self, req: &mut Request, device: &Device) -> Result<Response> {
        let Ok(body) = req.json::<Value>().await else {
            return fail(400, "Send the key as JSON.");
        };
        let pk = body.get("pk").and_then(Value::as_str).unwrap_or_default();
        if STANDARD.decode(pk).map(|b| b.len()) != Ok(ember_vault::pq::SIGN_PUBLIC_LEN) {
            return fail(400, "Invalid device key.");
        }
        if self.count(
            "SELECT COUNT(*) AS n FROM devices WHERE id = ? AND pq_active = 1",
            vec![device.id.as_str().into()],
        )? > 0
        {
            return fail(409, "This device already signs in with its key.");
        }
        self.sql().exec(
            "UPDATE devices SET pq_pk = ? WHERE id = ?",
            vec![pk.into(), device.id.as_str().into()],
        )?;
        respond(&json!({ "ok": true }), 200, &[])
    }

    /// Signed login: {device, t, sig} where sig is ML-DSA-65 + Ed25519 over "ember-login/v1\n<device>\n<t>".
    /// The first success activates the key and retires the device's old token for good.
    async fn login(&self, req: &mut Request) -> Result<Response> {
        let Ok(body) = req.json::<Value>().await else {
            return fail(400, "Send the login as JSON.");
        };
        let now = now();
        self.sql().exec(
            "DELETE FROM failures WHERE at < ?",
            vec![(now - FAILURE_WINDOW).into()],
        )?;
        if self.count("SELECT COUNT(*) AS n FROM failures", vec![])? >= MAX_FAILURES {
            return respond(
                &json!({ "error": "Too many failed sign-ins. Try again in 15 minutes." }),
                429,
                &[("Retry-After", "900")],
            );
        }
        let refuse = |this: &Self| -> Result<Response> {
            this.sql()
                .exec("INSERT INTO failures (at) VALUES (?)", vec![now.into()])?;
            fail(401, "Sign-in refused.")
        };
        let id = body
            .get("device")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let t = body.get("t").and_then(Value::as_i64).unwrap_or(0);
        let Ok(sig) = STANDARD.decode(body.get("sig").and_then(Value::as_str).unwrap_or_default())
        else {
            return refuse(self);
        };
        if (now - t).abs() > 120_000 || sig.len() != ember_vault::pq::SIGNATURE_LEN {
            return refuse(self);
        }
        #[derive(Deserialize)]
        struct Row {
            code_hash: String,
            pq_pk: Option<String>,
            pq_active: Option<f64>,
        }
        let rows: Vec<Row> = self
            .sql()
            .exec(
                "SELECT code_hash, pq_pk, pq_active FROM devices WHERE id = ?",
                vec![id.into()],
            )?
            .to_array()?;
        let setup = env_text(&self.env, "EMBER_SETUP_CODE");
        let Some(row) = rows
            .into_iter()
            .next()
            .filter(|r| setup.len() >= 12 && same_text(&r.code_hash, &code_hash(&setup)))
        else {
            return refuse(self);
        };
        let Some(pk) = row.pq_pk.as_deref().and_then(|p| STANDARD.decode(p).ok()) else {
            return refuse(self);
        };
        let message = format!("ember-login/v1\n{id}\n{t}");
        if !ember_vault::pq::hybrid_verify(&pk, "device-login", message.as_bytes(), &sig) {
            return refuse(self);
        }
        // Each signature works once.
        self.sql()
            .exec("DELETE FROM used_sigs WHERE expires < ?", vec![now.into()])?;
        let sig_hash = sha256_hex(&STANDARD.encode(&sig));
        if self.count(
            "SELECT COUNT(*) AS n FROM used_sigs WHERE hash = ?",
            vec![sig_hash.as_str().into()],
        )? > 0
        {
            return refuse(self);
        }
        self.sql().exec(
            "INSERT INTO used_sigs (hash, expires) VALUES (?, ?)",
            vec![sig_hash.into(), (now + 300_000).into()],
        )?;
        if row.pq_active.unwrap_or(0.0) < 1.0 {
            // The old long-lived token stops working from now on.
            self.sql().exec(
                "UPDATE devices SET pq_active = 1, token_hash = ? WHERE id = ?",
                vec![format!("retired:{id}").into(), id.into()],
            )?;
        }
        self.sql()
            .exec("DELETE FROM sessions WHERE expires < ?", vec![now.into()])?;
        let token = random_token();
        let expires = now + 3_600_000;
        self.sql().exec(
            "INSERT INTO sessions (token_hash, device, expires) VALUES (?, ?, ?)",
            vec![sha256_hex(&token).into(), id.into(), expires.into()],
        )?;
        respond(&json!({ "token": token, "expires": expires }), 200, &[])
    }

    async fn inbox_key(&self, req: &mut Request, device: &Device) -> Result<Response> {
        let Ok(body) = req.json::<Value>().await else {
            return fail(400, "Send the key as JSON.");
        };
        let pk = body.get("pk").and_then(Value::as_str).unwrap_or_default();
        let tag = body.get("tag").and_then(Value::as_str).unwrap_or_default();
        if STANDARD.decode(pk).map(|b| b.len()) != Ok(ember_vault::pq::INBOX_PUBLIC_LEN)
            || STANDARD.decode(tag).map(|b| b.len()) != Ok(32)
        {
            return fail(400, "Invalid inbox key.");
        }
        self.sql().exec(
            "UPDATE devices SET inbox_pk = ?, inbox_tag = ? WHERE id = ?",
            vec![pk.into(), tag.into(), device.id.as_str().into()],
        )?;
        respond(&json!({ "ok": true }), 200, &[])
    }

    fn inbox_keys(&self) -> Result<Response> {
        #[derive(Deserialize)]
        struct Row {
            id: String,
            name: String,
            inbox_pk: String,
            inbox_tag: String,
        }
        let rows: Vec<Row> = self
            .sql()
            .exec(
                "SELECT id, name, inbox_pk, inbox_tag FROM devices WHERE inbox_pk IS NOT NULL",
                None,
            )?
            .to_array()?;
        let keys: Vec<Value> = rows
            .iter()
            .map(
                |r| json!({ "device": r.id, "name": r.name, "pk": r.inbox_pk, "tag": r.inbox_tag }),
            )
            .collect();
        respond(&json!({ "keys": keys }), 200, &[])
    }

    /// A sealed drop for another device. The server only stores the sealed bytes.
    async fn inbox_drop(&self, req: &mut Request) -> Result<Response> {
        let Ok(body) = req.json::<Value>().await else {
            return fail(400, "Send the drop as JSON.");
        };
        let to = body.get("to").and_then(Value::as_str).unwrap_or_default();
        let wire = body.get("w").and_then(Value::as_str).unwrap_or_default();
        if wire.len() > 24 * 1024
            || STANDARD
                .decode(wire)
                .map(|b| b.len() < 1 + 1120 + 24 + 16)
                .unwrap_or(true)
        {
            return fail(400, "Invalid drop.");
        }
        if self.count(
            "SELECT COUNT(*) AS n FROM devices WHERE id = ? AND inbox_pk IS NOT NULL",
            vec![to.into()],
        )? == 0
        {
            return fail(404, "That device has no locked inbox.");
        }
        if self.count(
            "SELECT COUNT(*) AS n FROM drops WHERE device = ?",
            vec![to.into()],
        )? >= 100
        {
            return fail(429, "That device's inbox is full until it is unlocked.");
        }
        let id = random_token();
        self.sql().exec(
            "INSERT INTO drops (id, device, data, at) VALUES (?, ?, ?, ?)",
            vec![id.as_str().into(), to.into(), wire.into(), now().into()],
        )?;
        respond(&json!({ "id": id }), 200, &[])
    }

    fn inbox_drops(&self, device: &Device) -> Result<Response> {
        #[derive(Deserialize)]
        struct Row {
            id: String,
            data: String,
            at: f64,
        }
        let rows: Vec<Row> = self
            .sql()
            .exec(
                "SELECT id, data, at FROM drops WHERE device = ? ORDER BY at",
                vec![device.id.as_str().into()],
            )?
            .to_array()?;
        let drops: Vec<Value> = rows
            .iter()
            .map(|r| json!({ "id": r.id, "w": r.data, "at": r.at as i64 }))
            .collect();
        respond(&json!({ "drops": drops }), 200, &[])
    }

    async fn pair(&self, req: &mut Request) -> Result<Response> {
        let Ok(body) = req.json::<Value>().await else {
            return fail(400, "Send the setup code as JSON.");
        };
        if let Some(wrong) = self.check_code(body.get("code").and_then(Value::as_str))? {
            return Ok(wrong);
        }
        let setup = env_text(&self.env, "EMBER_SETUP_CODE");
        let name: String = body
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Device")
            .chars()
            .filter(|c| !c.is_control())
            .collect::<String>()
            .trim()
            .chars()
            .take(60)
            .collect();
        let name = if name.is_empty() {
            "Device".to_string()
        } else {
            name
        };
        if self.count("SELECT COUNT(*) AS n FROM devices", vec![])? >= MAX_DEVICES {
            return fail(
                409,
                "This server already has 50 devices. Remove one in Settings first.",
            );
        }
        let token = random_token();
        let id = sha256_hex(&format!("ember-device:{token}"))[..16].to_string();
        let now = now();
        self.sql().exec("INSERT INTO devices (id, token_hash, code_hash, name, created, seen) VALUES (?, ?, ?, ?, ?, ?)",
            vec![id.as_str().into(), sha256_hex(&token).into(), code_hash(&setup).into(), name.into(), now.into(), now.into()])?;
        respond(&json!({ "token": token, "device": id }), 200, &[])
    }

    fn device(&self, req: &Request) -> Result<Option<Device>> {
        let auth = req.headers().get("Authorization")?.unwrap_or_default();
        // Browsers cannot set headers on a WebSocket, so the live channel sends the token as its second protocol.
        let protocols: Vec<String> = req
            .headers()
            .get("Sec-WebSocket-Protocol")?
            .unwrap_or_default()
            .split(',')
            .map(|p| p.trim().to_string())
            .collect();
        let token = if let Some(rest) = auth.strip_prefix("Bearer ") {
            rest.trim().to_string()
        } else if protocols.len() == 2 && protocols[0] == LIVE_PROTOCOL {
            protocols[1].clone()
        } else {
            String::new()
        };
        if token.is_empty() || token.len() > 200 {
            return Ok(None);
        }
        let setup = env_text(&self.env, "EMBER_SETUP_CODE");
        if setup.len() < 12 {
            return Ok(None);
        }
        // A 1-hour session from a signed login, or (until the device has logged in once with its
        // post-quantum key) its original device token.
        let hashed = sha256_hex(&token);
        let mut rows: Vec<Device> = self
            .sql()
            .exec(
                "SELECT d.id, d.name, d.code_hash, d.seen, d.push FROM sessions s JOIN devices d ON d.id = s.device WHERE s.token_hash = ? AND s.expires > ?",
                vec![hashed.as_str().into(), now().into()],
            )?
            .to_array()?;
        if rows.is_empty() {
            rows = self
                .sql()
                .exec(
                    "SELECT id, name, code_hash, seen, push FROM devices WHERE token_hash = ?",
                    vec![hashed.as_str().into()],
                )?
                .to_array()?;
        }
        // A token made under an older setup code stops working once the code changes.
        let Some(row) = rows
            .into_iter()
            .next()
            .filter(|row| same_text(&row.code_hash, &code_hash(&setup)))
        else {
            return Ok(None);
        };
        let now = now();
        if now - row.seen as i64 > 3_600_000 {
            self.sql().exec(
                "UPDATE devices SET seen = ? WHERE id = ?",
                vec![now.into(), row.id.as_str().into()],
            )?;
        }
        Ok(Some(row))
    }

    fn read(&self, id: &str) -> Result<Response> {
        let files: Vec<FileRow> = self
            .sql()
            .exec(
                "SELECT id, name, modified, rev, size FROM files WHERE id = ?",
                vec![id.into()],
            )?
            .to_array()?;
        let Some(file) = files.first() else {
            return fail(404, "No such file.");
        };
        let mut out = Vec::with_capacity(file.size as usize);
        for row in self
            .sql()
            .exec(
                "SELECT data FROM chunks WHERE id = ? ORDER BY n",
                vec![id.into()],
            )?
            .raw()
        {
            if let Some(SqlStorageValue::Blob(bytes)) = row?.into_iter().next() {
                out.extend_from_slice(&bytes);
            }
        }
        let headers = headers_of(&[
            ("Content-Type", "application/octet-stream"),
            ("Cache-Control", "no-store"),
            ("ETag", &format!("\"{}\"", file.rev as i64)),
            ("X-Ember-Modified", &iso(file.modified as i64)),
        ])?;
        Ok(Response::from_bytes(out)?.with_headers(headers))
    }

    async fn write(&self, id: &str, req: &mut Request, from: &str) -> Result<Response> {
        let name =
            js_sys::decode_uri_component(&req.headers().get("X-Ember-Name")?.unwrap_or_default())
                .map(String::from)
                .unwrap_or_default();
        if name.is_empty()
            || name.chars().count() > 200
            || name
                .chars()
                .any(|c| c.is_control() || c == '/' || c == '\\')
        {
            return fail(400, "Invalid file name.");
        }
        let length: usize = req
            .headers()
            .get("Content-Length")?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if length > MAX_FILE {
            return fail(413, "File is too large for this server.");
        }
        let body = req.bytes().await?;
        if body.len() > MAX_FILE {
            return fail(413, "File is too large for this server.");
        }
        let existing: Option<FileRow> = self
            .sql()
            .exec(
                "SELECT id, name, modified, rev, size FROM files WHERE id = ?",
                vec![id.into()],
            )?
            .to_array()?
            .into_iter()
            .next();
        if req.headers().get("If-None-Match")?.as_deref() == Some("*") && existing.is_some() {
            return fail(412, "This file already exists.");
        }
        if let Some(if_match) = req.headers().get("If-Match")? {
            if existing.as_ref().map(|e| (e.rev as i64).to_string())
                != Some(if_match.replace('"', ""))
            {
                return fail(412, "This file changed on the server. Sync again.");
            }
        }
        let used = self.count("SELECT SUM(size) AS n FROM files", vec![])?;
        if used - existing.as_ref().map_or(0, |e| e.size as i64) + body.len() as i64 > MAX_TOTAL {
            return fail(
                507,
                "Your Ember server is full. Delete old attachments or remove a device’s old data.",
            );
        }
        // Every write gets a later time than the one before, so devices always notice a change.
        let modified = now().max(existing.as_ref().map_or(0, |e| e.modified as i64) + 1);
        let rev = existing.as_ref().map_or(0, |e| e.rev as i64) + 1;
        // No await between these statements: the Durable Object commits them together.
        self.sql()
            .exec("DELETE FROM chunks WHERE id = ?", vec![id.into()])?;
        let mut n = 0i64;
        let mut offset = 0;
        loop {
            let end = (offset + CHUNK).min(body.len());
            self.sql().exec(
                "INSERT INTO chunks (id, n, data) VALUES (?, ?, ?)",
                vec![id.into(), n.into(), body[offset..end].to_vec().into()],
            )?;
            n += 1;
            offset = end;
            if offset >= body.len() {
                break;
            }
        }
        self.sql().exec(
            "INSERT OR REPLACE INTO files (id, name, modified, rev, size) VALUES (?, ?, ?, ?, ?)",
            vec![
                id.into(),
                name.into(),
                modified.into(),
                rev.into(),
                (body.len() as i64).into(),
            ],
        )?;
        self.changed(from).await?;
        respond(
            &json!({ "id": id, "rev": rev.to_string(), "modifiedTime": iso(modified) }),
            200,
            &[],
        )
    }

    fn push_ready(&self) -> bool {
        let config: Option<GoogleConfig> = self.meta("googleConfig");
        let grant: Option<GoogleGrant> = self.meta("googleGrant");
        config.is_some_and(|c| c.firebase.is_some())
            && grant.is_some_and(|g| g.scopes.iter().any(|s| s == PUSH_SCOPE))
    }

    fn config(&self, url: &Url, device: &Device) -> Result<Response> {
        let config: Option<GoogleConfig> = self.meta("googleConfig");
        let grant: Option<GoogleGrant> = self.meta("googleGrant");
        let has = |scope: &str| {
            grant
                .as_ref()
                .is_some_and(|g| g.scopes.iter().any(|s| s == scope))
        };
        respond(
            &json!({
                "push": config.as_ref().and_then(|c| c.firebase.clone()),
                "pushReady": self.push_ready(),
                "pushDevices": self.count("SELECT COUNT(*) AS n FROM devices WHERE push IS NOT NULL", vec![])?,
                "thisDevicePush": device.push.is_some(),
                "pushError": self.meta::<String>("pushError"),
                "google": {
                    "configured": config.is_some(), "clientId": config.as_ref().map(|c| c.client_id.clone()),
                    "connected": grant.is_some(), "email": grant.as_ref().and_then(|g| g.email.clone()),
                    "calendar": has(CALENDAR_SCOPE), "push": has(PUSH_SCOPE), "drive": has(DRIVE_SCOPE),
                },
                "drive": self.meta::<Value>("driveMirror"),
                "redirect": format!("{}{API}google/callback", url.origin().ascii_serialization()),
            }),
            200,
            &[],
        )
    }

    async fn save_google_config(&self, req: &mut Request) -> Result<Response> {
        let body: Value = req.json().await.unwrap_or(Value::Null);
        if let Some(wrong) = self.check_code(body.get("code").and_then(Value::as_str))? {
            return Ok(wrong);
        }
        let old: Option<GoogleConfig> = self.meta("googleConfig");
        let text = |key: &str| {
            body.get(key)
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let client_id = text("clientId");
        let given_secret = text("clientSecret");
        let client_secret = if !given_secret.is_empty() {
            given_secret
        } else {
            old.as_ref()
                .filter(|o| o.client_id == client_id)
                .map(|o| o.client_secret.clone())
                .unwrap_or_default()
        };
        if !valid_client_id(&client_id) {
            return fail(
                400,
                "That OAuth client ID does not look right. It ends with .apps.googleusercontent.com.",
            );
        }
        if !valid_client_secret(&client_secret) {
            return fail(
                400,
                "Enter the OAuth client secret from the same Google Cloud client.",
            );
        }
        let firebase = match body.get("firebase").filter(|f| !f.is_null()) {
            None => None,
            Some(f) => {
                let pick = |key: &str| {
                    f.get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string()
                };
                let firebase = Firebase {
                    app_id: pick("appId"),
                    api_key: pick("apiKey"),
                    project_id: pick("projectId"),
                    sender_id: pick("senderId"),
                };
                for (key, ok) in [
                    ("appId", valid_app_id(&firebase.app_id)),
                    ("apiKey", valid_api_key(&firebase.api_key)),
                    ("projectId", valid_project_id(&firebase.project_id)),
                    ("senderId", digits(&firebase.sender_id, 6, 20)),
                ] {
                    if !ok {
                        return fail(
                            400,
                            &format!(
                                "The Firebase {key} does not look right. Use the google-services.json of an Android app named app.ember."
                            ),
                        );
                    }
                }
                if firebase.app_id.split(':').nth(1) != Some(firebase.sender_id.as_str()) {
                    return fail(
                        400,
                        "The Firebase app ID and sender ID belong to different projects.",
                    );
                }
                Some(firebase)
            }
        };
        if old
            .as_ref()
            .and_then(|o| o.firebase.as_ref())
            .map(|f| &f.project_id)
            != firebase.as_ref().map(|f| &f.project_id)
        {
            self.sql().exec("UPDATE devices SET push = NULL", None)?;
        }
        if old.as_ref().map(|o| &o.client_id) != Some(&client_id) {
            self.set_meta("googleGrant", None)?;
            self.set_meta("googleAccess", None)?;
        }
        self.set_meta(
            "googleConfig",
            Some(serde_json::to_value(GoogleConfig {
                client_id,
                client_secret,
                firebase,
            })?),
        )?;
        self.set_meta("pushError", None)?;
        respond(&json!({ "ok": true }), 200, &[])
    }

    async fn remove_google_config(&self, req: &mut Request) -> Result<Response> {
        let body: Value = req.json().await.unwrap_or(Value::Null);
        if let Some(wrong) = self.check_code(body.get("code").and_then(Value::as_str))? {
            return Ok(wrong);
        }
        self.revoke().await;
        for key in [
            "googleConfig",
            "googleGrant",
            "googleAccess",
            "pushError",
            "driveMirror",
        ] {
            self.set_meta(key, None)?;
        }
        self.sql().exec("DELETE FROM drive", None)?;
        self.sql().exec("UPDATE devices SET push = NULL", None)?;
        respond(&json!({ "ok": true }), 200, &[])
    }

    async fn revoke(&self) {
        if let Some(grant) = self.meta::<GoogleGrant>("googleGrant") {
            let _ = post_form(&self.google_url("revoke"), &[("token", &grant.refresh)]).await;
        }
    }

    fn google_start(&self, url: &Url) -> Result<Response> {
        let Some(config) = self.meta::<GoogleConfig>("googleConfig") else {
            return fail(409, "Add your Google project to this Ember server first.");
        };
        let state = random_token();
        let now = now();
        let mut states: serde_json::Map<String, Value> =
            self.meta("oauthStates").unwrap_or_default();
        states.retain(|_, exp| exp.as_i64().unwrap_or(0) >= now);
        states.insert(
            sha256_hex(&format!("ember-oauth:{state}")),
            json!(now + 10 * 60_000),
        );
        self.set_meta("oauthStates", Some(Value::Object(states)))?;
        let mut scopes = vec!["openid", "email", CALENDAR_SCOPE, DRIVE_SCOPE];
        if config.firebase.is_some() {
            scopes.push(PUSH_SCOPE);
        }
        let redirect = format!("{}{API}google/callback", url.origin().ascii_serialization());
        let target = format!(
            "https://accounts.google.com/o/oauth2/v2/auth?{}",
            form(&[
                ("client_id", &config.client_id),
                ("redirect_uri", &redirect),
                ("response_type", "code"),
                ("scope", &scopes.join(" ")),
                ("access_type", "offline"),
                ("prompt", "consent"),
                ("include_granted_scopes", "true"),
                ("state", &state),
            ])
        );
        respond(&json!({ "url": target }), 200, &[])
    }

    async fn google_callback(&self, url: &Url) -> Result<Response> {
        let param = |name: &str| {
            url.query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.into_owned())
        };
        let key = sha256_hex(&format!(
            "ember-oauth:{}",
            param("state").unwrap_or_default()
        ));
        let mut states: serde_json::Map<String, Value> =
            self.meta("oauthStates").unwrap_or_default();
        let valid = states
            .remove(&key)
            .and_then(|exp| exp.as_i64())
            .is_some_and(|exp| exp > now());
        self.set_meta("oauthStates", Some(Value::Object(states)))?;
        if !valid {
            return page(
                "This link has expired",
                "Go back to Ember and press Connect Google again.",
                400,
            );
        }
        if param("error").is_some() {
            return page(
                "Google was not connected",
                "Google did not give permission. Go back to Ember and try again.",
                400,
            );
        }
        let (Some(config), Some(code)) = (self.meta::<GoogleConfig>("googleConfig"), param("code"))
        else {
            return page(
                "Google was not connected",
                "Go back to Ember and try again.",
                400,
            );
        };
        let redirect = format!("{}{API}google/callback", url.origin().ascii_serialization());
        let result = post_form(
            &self.google_url("token"),
            &[
                ("code", &code),
                ("client_id", &config.client_id),
                ("client_secret", &config.client_secret),
                ("redirect_uri", &redirect),
                ("grant_type", "authorization_code"),
            ],
        )
        .await;
        let Some((200, result)) = result else {
            return page(
                "Google was not connected",
                "Google refused the sign-in. Check the client ID, client secret and redirect address in Settings, then try again.",
                400,
            );
        };
        let (Some(refresh), Some(access)) = (
            result.get("refresh_token").and_then(Value::as_str),
            result.get("access_token").and_then(Value::as_str),
        ) else {
            return page(
                "Google was not connected",
                "Google refused the sign-in. Check the client ID, client secret and redirect address in Settings, then try again.",
                400,
            );
        };
        let scopes: Vec<String> = result
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split(' ')
            .map(String::from)
            .collect();
        let expires = result
            .get("expires_in")
            .and_then(Value::as_i64)
            .unwrap_or(3000);
        let grant = GoogleGrant {
            refresh: refresh.into(),
            email: email_from_id_token(result.get("id_token").and_then(Value::as_str)),
            scopes: scopes.clone(),
            at: now(),
        };
        self.set_meta("googleGrant", Some(serde_json::to_value(grant)?))?;
        self.set_meta(
            "googleAccess",
            Some(serde_json::to_value(Access {
                token: access.into(),
                exp: now() + expires * 1000,
            })?),
        )?;
        self.set_meta("pushError", None)?;
        self.start_drive_copy().await?;
        let mut missing = vec![];
        if !scopes.iter().any(|s| s == CALENDAR_SCOPE) {
            missing.push("Google Calendar");
        }
        if config.firebase.is_some() && !scopes.iter().any(|s| s == PUSH_SCOPE) {
            missing.push("phone alerts");
        }
        if !scopes.iter().any(|s| s == DRIVE_SCOPE) {
            missing.push("the Google Drive copy");
        }
        if !missing.is_empty() {
            return page(
                "Google is partly connected",
                &format!(
                    "You did not allow {}. Press Connect Google again in Ember and tick every box.",
                    missing.join(" and ")
                ),
                200,
            );
        }
        page(
            "Google is connected",
            "Your Ember server can now use Google Calendar and send alerts to your phone. You can close this tab and go back to Ember.",
            200,
        )
    }

    /// Google's address; tests point it at a local stand-in (only on this machine).
    fn google_url(&self, what: &str) -> String {
        let base = env_text(&self.env, "EMBER_GOOGLE_TEST_BASE");
        let local = base.starts_with("http://127.0.0.1:") || base.starts_with("http://localhost:");
        match (what, local) {
            ("token", true) => format!("{base}/token"),
            ("token", false) => "https://oauth2.googleapis.com/token".into(),
            ("revoke", true) => format!("{base}/revoke"),
            ("revoke", false) => "https://oauth2.googleapis.com/revoke".into(),
            (_, true) => base,
            (_, false) => "https://www.googleapis.com".into(),
        }
    }

    fn drive_ready(&self) -> bool {
        self.meta::<GoogleGrant>("googleGrant")
            .is_some_and(|g| g.scopes.iter().any(|s| s == DRIVE_SCOPE))
    }

    fn file_bytes(&self, id: &str) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        for row in self
            .sql()
            .exec(
                "SELECT data FROM chunks WHERE id = ? ORDER BY n",
                vec![id.into()],
            )?
            .raw()
        {
            if let Some(SqlStorageValue::Blob(bytes)) = row?.into_iter().next() {
                out.extend_from_slice(&bytes);
            }
        }
        Ok(out)
    }

    /// Names and ids of what is already in Ember's hidden Drive folder (from Drive sync before the server).
    async fn drive_names(&self, auth: &str, budget: &mut usize) -> Option<HashMap<String, String>> {
        let mut names = HashMap::new();
        let mut page = String::new();
        loop {
            if *budget == 0 {
                return None;
            }
            *budget -= 1;
            let url = format!(
                "{}/drive/v3/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name)&q={}{}",
                self.google_url("api"),
                js_sys::encode_uri_component("trashed = false"),
                if page.is_empty() {
                    String::new()
                } else {
                    format!("&pageToken={}", js_sys::encode_uri_component(&page))
                },
            );
            let (status, text) = send(Method::Get, &url, &[("Authorization", auth)], None).await?;
            if status != 200 {
                return None;
            }
            let value: Value = serde_json::from_str(&text).ok()?;
            for file in value["files"].as_array().into_iter().flatten() {
                if let (Some(name), Some(id)) = (file["name"].as_str(), file["id"].as_str()) {
                    names
                        .entry(name.to_string())
                        .or_insert_with(|| id.to_string());
                }
            }
            match value["nextPageToken"].as_str() {
                Some(next) if !next.is_empty() => page = next.to_string(),
                _ => return Some(names),
            }
        }
    }

    /// Keeps the owner's Drive (Ember's hidden folder) the same as this server: the same sealed files,
    /// in the layout Drive sync uses, so any device can restore from Drive. Google sees only sealed bytes.
    async fn mirror_drive(&self) -> Result<()> {
        if !self.drive_ready() {
            return Ok(());
        }
        let fail_with = |this: &Self, message: &str| -> Result<()> {
            this.set_meta("driveMirror", Some(json!({ "at": this.meta::<Value>("driveMirror").and_then(|m| m.get("at").cloned()), "error": message })))
        };
        let Some(access) = self.access().await? else {
            return fail_with(self, "Google is not connected.");
        };
        let auth = format!("Bearer {}", access.token);
        let api = self.google_url("api");
        let mut budget = DRIVE_BUDGET;

        // Files removed from the server leave Drive too.
        let mirrored: Vec<Mirrored> = self
            .sql()
            .exec(
                "SELECT id, drive_id FROM drive WHERE id NOT IN (SELECT id FROM files)",
                None,
            )?
            .to_array()?;
        for gone in mirrored {
            if budget == 0 {
                break;
            }
            budget -= 1;
            let reply = send(
                Method::Delete,
                &format!("{api}/drive/v3/files/{}", gone.drive_id),
                &[("Authorization", &auth)],
                None,
            )
            .await;
            match reply {
                Some((status, _)) if (200..300).contains(&status) || status == 404 => {
                    self.sql()
                        .exec("DELETE FROM drive WHERE id = ?", vec![gone.id.into()])?;
                }
                Some((401 | 403, _)) => {
                    self.set_meta("googleAccess", None)?;
                    return fail_with(
                        self,
                        "Google Drive refused the copy. Connect Google again in Settings.",
                    );
                }
                _ => {
                    return self
                        .retry_drive("Google Drive could not be reached. Ember tries again soon.")
                        .await;
                }
            }
        }

        // New and changed files go up.
        let todo: Vec<FileRow> = self
            .sql()
            .exec("SELECT f.id, f.name, f.modified, f.rev, f.size FROM files f LEFT JOIN drive d ON d.id = f.id WHERE d.rev IS NULL OR d.rev <> f.rev ORDER BY f.modified", None)?
            .to_array()?;
        let mut existing: Option<HashMap<String, String>> = None;
        let mut done = 0;
        for file in &todo {
            if budget < 2 {
                break;
            }
            let known: Option<String> = self
                .sql()
                .exec(
                    "SELECT id, drive_id FROM drive WHERE id = ?",
                    vec![file.id.as_str().into()],
                )?
                .to_array::<Mirrored>()?
                .into_iter()
                .next()
                .map(|m| m.drive_id);
            let mut target = known;
            if target.is_none() {
                if existing.is_none() {
                    existing = self.drive_names(&auth, &mut budget).await;
                    if existing.is_none() {
                        return self
                            .retry_drive(
                                "Google Drive could not be listed. Ember tries again soon.",
                            )
                            .await;
                    }
                }
                target = existing
                    .as_ref()
                    .and_then(|names| names.get(&file.name).cloned());
            }
            // Read the bytes and the revision together, with no await in between.
            let rev = file.rev as i64;
            let current: Option<f64> = self
                .sql()
                .exec(
                    "SELECT id, name, modified, rev, size FROM files WHERE id = ?",
                    vec![file.id.as_str().into()],
                )?
                .to_array::<FileRow>()?
                .into_iter()
                .next()
                .map(|f| f.rev);
            if current.map(|r| r as i64) != Some(rev) {
                continue; // changed again or removed: the next alarm handles it
            }
            let bytes = self.file_bytes(&file.id)?;
            budget -= 1;
            let mut reply = match &target {
                Some(drive_id) => {
                    send_bytes(
                        Method::Patch,
                        &format!(
                            "{api}/upload/drive/v3/files/{drive_id}?uploadType=media&fields=id"
                        ),
                        &[
                            ("Authorization", &auth),
                            ("Content-Type", "application/octet-stream"),
                        ],
                        &bytes,
                    )
                    .await
                }
                None => None,
            };
            if target.is_none() || matches!(reply, Some((404, _))) {
                if target.is_some() {
                    budget = budget.saturating_sub(1);
                }
                let boundary = format!("ember{}", random_token());
                let meta = json!({ "name": file.name, "parents": ["appDataFolder"] }).to_string();
                let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
                body.extend_from_slice(&bytes);
                body.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());
                let content_type = format!("multipart/related; boundary={boundary}");
                reply = send_bytes(
                    Method::Post,
                    &format!("{api}/upload/drive/v3/files?uploadType=multipart&fields=id"),
                    &[("Authorization", &auth), ("Content-Type", &content_type)],
                    &body,
                )
                .await;
            }
            match reply {
                Some((status, text)) if (200..300).contains(&status) => {
                    let id = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|v| v["id"].as_str().map(String::from))
                        .or(target.clone());
                    let Some(drive_id) = id else {
                        return self
                            .retry_drive(
                                "Google Drive gave an unexpected answer. Ember tries again soon.",
                            )
                            .await;
                    };
                    self.sql().exec(
                        "INSERT OR REPLACE INTO drive (id, drive_id, rev) VALUES (?, ?, ?)",
                        vec![file.id.as_str().into(), drive_id.into(), rev.into()],
                    )?;
                    done += 1;
                }
                Some((401 | 403, _)) => {
                    self.set_meta("googleAccess", None)?;
                    return fail_with(
                        self,
                        "Google Drive refused the copy. Connect Google again in Settings.",
                    );
                }
                _ => {
                    return self
                        .retry_drive("Google Drive could not be reached. Ember tries again soon.")
                        .await;
                }
            }
        }
        let left = todo.len().saturating_sub(done) as i64
            + self.count(
                "SELECT COUNT(*) AS n FROM drive WHERE id NOT IN (SELECT id FROM files)",
                vec![],
            )?;
        self.set_meta("driveMirror", Some(json!({ "at": now(), "pending": left })))?;
        if left > 0 && self.state.storage().get_alarm().await?.is_none() {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(1_000))
                .await?;
        }
        Ok(())
    }

    async fn retry_drive(&self, message: &str) -> Result<()> {
        let at = self
            .meta::<Value>("driveMirror")
            .and_then(|m| m.get("at").cloned());
        self.set_meta("driveMirror", Some(json!({ "at": at, "error": message })))?;
        if self.state.storage().get_alarm().await?.is_none() {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(5 * 60_000))
                .await?;
        }
        Ok(())
    }

    /// A short-lived Google access token, refreshed with the stored grant.
    async fn access(&self) -> Result<Option<Access>> {
        if let Some(cached) = self
            .meta::<Access>("googleAccess")
            .filter(|a| a.exp > now() + 120_000)
        {
            return Ok(Some(cached));
        }
        let (Some(config), Some(grant)) = (
            self.meta::<GoogleConfig>("googleConfig"),
            self.meta::<GoogleGrant>("googleGrant"),
        ) else {
            return Ok(None);
        };
        let result = post_form(
            &self.google_url("token"),
            &[
                ("client_id", &config.client_id),
                ("client_secret", &config.client_secret),
                ("refresh_token", &grant.refresh),
                ("grant_type", "refresh_token"),
            ],
        )
        .await;
        match result {
            Some((200, value)) if value.get("access_token").and_then(Value::as_str).is_some() => {
                let access = Access {
                    token: value["access_token"].as_str().unwrap_or_default().into(),
                    exp: now()
                        + value
                            .get("expires_in")
                            .and_then(Value::as_i64)
                            .unwrap_or(3000)
                            * 1000,
                };
                self.set_meta("googleAccess", Some(serde_json::to_value(&access)?))?;
                Ok(Some(access))
            }
            Some((_, value))
                if value.get("error").and_then(Value::as_str) == Some("invalid_grant") =>
            {
                self.set_meta("googleGrant", None)?;
                self.set_meta("googleAccess", None)?;
                self.set_meta(
                    "pushError",
                    Some(json!(
                        "Google disconnected this Ember server. Connect Google again in Settings."
                    )),
                )?;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// Sends one Firebase message per device. Returns how many Firebase accepted.
    async fn send_push(&self, targets: &[Target], message: Value) -> Result<i64> {
        let Some(firebase) = self
            .meta::<GoogleConfig>("googleConfig")
            .and_then(|c| c.firebase)
        else {
            return Ok(0);
        };
        if targets.is_empty() || !self.push_ready() {
            return Ok(0);
        }
        let Some(access) = self.access().await? else {
            return Ok(0);
        };
        let endpoint = format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            firebase.project_id
        );
        let authorization = format!("Bearer {}", access.token);
        let mut delivered = 0;
        for target in targets {
            let mut body = message.clone();
            body["token"] = json!(target.push);
            let reply = send(
                Method::Post,
                &endpoint,
                &[
                    ("Authorization", &authorization),
                    ("Content-Type", "application/json"),
                    ("x-goog-user-project", &firebase.project_id),
                ],
                Some(json!({ "message": body }).to_string()),
            )
            .await;
            let Some((status, text)) = reply else {
                continue;
            };
            if (200..300).contains(&status) {
                delivered += 1;
                continue;
            }
            if status == 404
                || text.contains("UNREGISTERED")
                || text.contains("registration-token-not-registered")
            {
                self.sql().exec(
                    "UPDATE devices SET push = NULL WHERE id = ? AND push = ?",
                    vec![target.id.as_str().into(), target.push.as_str().into()],
                )?;
            } else if status == 401 || status == 403 {
                self.set_meta("googleAccess", None)?;
                self.set_meta("pushError", Some(json!(format!("Firebase refused to send ({status}). The Google account you connected must own the Firebase project {}, and the Firebase Cloud Messaging API must be turned on.", firebase.project_id))))?;
                break;
            }
        }
        if delivered > 0 {
            self.set_meta("pushError", None)?;
        }
        Ok(delivered)
    }

    async fn reminder(&self, req: &mut Request, device: &Device) -> Result<Response> {
        let body: Value = req.json().await.unwrap_or(Value::Null);
        let nonce = body.get("nonce").and_then(Value::as_str).unwrap_or("");
        let ciphertext = body.get("ciphertext").and_then(Value::as_str).unwrap_or("");
        if !valid_nonce(nonce) || !valid_ciphertext(ciphertext) {
            return fail(400, "Invalid encrypted reminder.");
        }
        let now = now();
        self.sql().exec(
            "DELETE FROM sends WHERE at < ?",
            vec![(now - 60_000).into()],
        )?;
        if self.count("SELECT COUNT(*) AS n FROM sends", vec![])? >= MAX_REMINDERS_PER_MINUTE {
            return respond(
                &json!({ "error": "Too many reminders in one minute." }),
                429,
                &[("Retry-After", "60")],
            );
        }
        self.sql()
            .exec("INSERT INTO sends (at) VALUES (?)", vec![now.into()])?;
        let targets: Vec<Target> = self
            .sql()
            .exec(
                "SELECT id, push FROM devices WHERE push IS NOT NULL AND id <> ?",
                vec![device.id.as_str().into()],
            )?
            .to_array()?;
        if !self.push_ready() || targets.is_empty() {
            return respond(
                &json!({ "ready": self.push_ready(), "delivered": 0 }),
                200,
                &[],
            );
        }
        let delivered = self.send_push(&targets, json!({ "data": { "nonce": nonce, "ciphertext": ciphertext }, "android": { "priority": "HIGH", "ttl": "600s" } })).await?;
        respond(&json!({ "ready": true, "delivered": delivered }), 200, &[])
    }
}

// ---------- the worker ----------

fn asset_links(env: &Env) -> Result<Response> {
    let apps: Vec<Value> = env_text(env, "ANDROID_APPS").split(';').filter_map(|entry| {
        let (package, cert) = entry.trim().split_once('=')?;
        let (package, cert) = (package.trim(), cert.trim());
        let package_ok = package.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && package.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.');
        let cert_ok = cert.len() == 95 && cert.split(':').count() == 32 && cert.split(':').all(|p| p.len() == 2 && p.bytes().all(|b| b.is_ascii_hexdigit()));
        (package_ok && cert_ok).then(|| json!({
            "relation": ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
            "target": { "namespace": "android_app", "package_name": package, "sha256_cert_fingerprints": [cert.to_ascii_uppercase()] },
        }))
    }).collect();
    respond(
        &json!(apps),
        200,
        &[("Cache-Control", "public, max-age=300")],
    )
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "wasm" => "application/wasm",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

async fn asset(req: &Request, env: &Env) -> Result<Response> {
    let assets = env.assets("ASSETS")?;
    let response = assets.fetch_request(req.clone()?).await?;
    if response.status_code() != 404 || req.method() != Method::Get {
        return Ok(response);
    }
    // A file above Cloudflare's 25 MiB asset limit is stored in parts (see scripts/fetch-web.mjs).
    let url = req.url()?;
    let origin = url.origin().ascii_serialization();
    let path = url.path().to_string();
    let mut manifest = assets
        .fetch(format!("{origin}{path}.parts.json"), None)
        .await?;
    if manifest.status_code() != 200 {
        return Ok(response);
    }
    #[derive(Deserialize)]
    struct Parts {
        parts: u32,
        size: u64,
    }
    let Ok(Parts { parts, size }) = manifest.json::<Parts>().await else {
        return Ok(response);
    };
    if !(1..=16).contains(&parts) {
        return Ok(response);
    }
    let stream = futures_util::stream::iter(0..parts)
        .then(move |n| {
            let assets = assets.clone();
            let part = format!("{origin}{path}.part{n}");
            async move {
                let mut piece = assets.fetch(part, None).await?;
                if piece.status_code() != 200 {
                    return Err(Error::RustError("missing part".into()));
                }
                piece.stream()
            }
        })
        .try_flatten();
    let headers = headers_of(&[
        ("Content-Type", content_type(url.path())),
        (
            "Cache-Control",
            if url.path().starts_with("/assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "public, max-age=3600"
            },
        ),
    ])?;
    Ok(Response::from_stream(FixedLengthStream::wrap(stream, size))?.with_headers(headers))
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let url = req.url()?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    // Behind a proxy or tunnel the request may arrive as http although the visitor used https.
    let via_https = req.headers().get("X-Forwarded-Proto")?.as_deref() == Some("https");
    if url.scheme() == "http" && !local && !via_https {
        let mut target = url.clone();
        let _ = target.set_scheme("https");
        return Response::redirect_with_status(target, 301);
    }

    let path = url.path();
    if path.starts_with(API) {
        if req.method() == Method::Options {
            return Ok(Response::empty()?
                .with_status(204)
                .with_headers(headers_of(&CORS)?));
        }
        let stub = env
            .durable_object("VAULT")?
            .id_from_name("vault")?
            .get_stub()?;
        let response = stub.fetch_with_request(req).await?;
        // A WebSocket upgrade must be returned as it is.
        if response.status_code() == 101 {
            return Ok(response);
        }
        let mut extra: Vec<(&str, &str)> = CORS.to_vec();
        extra.extend(SECURITY_HEADERS);
        return with_headers(response, &extra);
    }
    if path == "/.well-known/ember.json" {
        let mut extra: Vec<(&str, &str)> = CORS.to_vec();
        extra.push(("Cache-Control", "no-store"));
        return respond(&json!({ "app": "ember", "api": 1 }), 200, &extra);
    }
    if path == "/.well-known/assetlinks.json" {
        return asset_links(&env);
    }

    let response = asset(&req, &env).await?;
    let ok = response.status_code() == 200;
    let mut extra: Vec<(&str, &str)> = SECURITY_HEADERS.to_vec();
    extra.push(("Content-Security-Policy", "frame-ancestors 'none'"));
    if path == "/" || path.ends_with(".html") {
        extra.push(("Cache-Control", "no-cache"));
    } else if path.starts_with("/assets/") && ok {
        extra.push(("Cache-Control", "public, max-age=31536000, immutable"));
    }
    with_headers(response, &extra)
}
