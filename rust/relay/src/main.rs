#![forbid(unsafe_code)]

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderValue, Method, header},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ember_vault::{DataKey, Sealed, open, seal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs,
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::sync::{OnceCell, Semaphore, watch};
use tower_http::{cors::CorsLayer, set_header::SetResponseHeaderLayer};
use zeroize::{ZeroizeOnDrop, Zeroizing};

const STORAGE_AD: &str = "ember/relay/storage/v1";
const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
const EMAIL_SCOPE: &str = "https://www.googleapis.com/auth/userinfo.email";
const FCM_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
const DRIVE_WAIT: Duration = Duration::from_secs(25);
type ResultValue = Result<Value, &'static str>;

#[derive(Clone, Deserialize, Serialize, ZeroizeOnDrop)]
struct Device {
    route: String,
    sender_hash: String,
    token: String,
    #[serde(default)]
    publisher_hash: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, ZeroizeOnDrop)]
struct Grant {
    account: String,
    refresh: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Stored {
    device: Option<Device>,
    grants: HashMap<String, Grant>,
}

struct Storage {
    path: PathBuf,
    key: DataKey,
    saved: Mutex<Stored>,
}

impl Storage {
    fn load(path: PathBuf, key: DataKey) -> Result<Self, &'static str> {
        let saved = match fs::read(&path) {
            Ok(bytes) => {
                let sealed: Sealed =
                    serde_json::from_slice(&bytes).map_err(|_| "Invalid relay storage")?;
                let clear = open(&key, &sealed, STORAGE_AD)
                    .map_err(|_| "Could not unlock relay storage")?;
                serde_json::from_slice(&clear).map_err(|_| "Invalid relay storage")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Stored::default(),
            Err(_) => return Err("Could not read relay storage"),
        };
        Ok(Self {
            path,
            key,
            saved: Mutex::new(saved),
        })
    }

    fn change(
        &self,
        f: impl FnOnce(&mut Stored) -> Result<(), &'static str>,
    ) -> Result<(), &'static str> {
        let mut current = self.saved.lock().map_err(|_| "relay-error")?;
        let mut next = current.clone();
        f(&mut next)?;
        let bytes = Zeroizing::new(serde_json::to_vec(&next).map_err(|_| "relay-error")?);
        let sealed = seal(&self.key, &bytes, STORAGE_AD).map_err(|_| "relay-error")?;
        let parent = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| "relay-error")?;
        serde_json::to_writer(&mut file, &sealed).map_err(|_| "relay-error")?;
        file.flush()
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| "relay-error")?;
        file.persist(&self.path).map_err(|_| "relay-error")?;
        *current = next;
        Ok(())
    }
}

struct Config {
    firebase: String,
    activation_hash: String,
    client_id: String,
    secret: Zeroizing<String>,
    redirect: String,
    email: String,
}

struct Relay {
    storage: Storage,
    config: Config,
    http: reqwest::Client,
    gcp: OnceCell<Arc<dyn gcp_auth::TokenProvider>>,
    buckets: Mutex<HashMap<String, (Instant, u8)>>,
    access: Mutex<HashMap<String, Access>>,
    drive_signal: watch::Sender<u64>,
    drive_waits: Semaphore,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
enum Request {
    Register {
        activation: String,
        route: String,
        sender: String,
        token: String,
        publisher: Option<String>,
    },
    Send {
        route: String,
        sender: String,
        nonce: String,
        ciphertext: String,
        #[serde(default)]
        wake: bool,
    },
    DriveConfig,
    DriveConnect {
        session: String,
        code: String,
        verifier: String,
    },
    DriveToken {
        session: String,
        #[serde(default)]
        renew: bool,
    },
    DriveDisconnect {
        session: String,
    },
    DriveSignal {
        route: String,
        credential: String,
    },
    DriveWait {
        route: String,
        sender: String,
        after: Option<u64>,
    },
}

#[derive(Deserialize, ZeroizeOnDrop)]
struct GoogleToken {
    access_token: String,
    expires_in: u64,
    scope: Option<String>,
    refresh_token: Option<String>,
}

struct Access {
    token: Zeroizing<String>,
    grant_hash: String,
    expires: u64,
}

fn unix_time() -> Result<u64, &'static str> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|_| "relay-error")
}

impl Access {
    fn response(&self, account: &str) -> Value {
        json!({"ok":true,"accessToken":self.token.as_str(),"expiresAt":self.expires * 1000,"account":account})
    }
}

fn safe_chars(value: &str) -> bool {
    value
        .bytes()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
}

fn capability(value: &str) -> bool {
    value.len() == 43 && safe_chars(value)
}
fn digest(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}
fn secret_matches(value: &str, hash: &str) -> bool {
    capability(value) && bool::from(digest(value).as_bytes().ct_eq(hash.as_bytes()))
}
fn route_matches(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase())
}

impl Relay {
    fn check_signal_access(
        saved: &Stored,
        route: &str,
        secret: &str,
        allow_publisher: bool,
    ) -> Result<(), &'static str> {
        let device = saved.device.as_ref().ok_or("unauthorized")?;
        if device.route != route
            || !(secret_matches(secret, &device.sender_hash)
                || allow_publisher
                    && device
                        .publisher_hash
                        .as_ref()
                        .is_some_and(|hash| secret_matches(secret, hash)))
        {
            return Err("unauthorized");
        }
        Ok(())
    }

    async fn wait_drive_signal(
        &self,
        route: &str,
        sender: &str,
        after: Option<u64>,
        timeout: Duration,
    ) -> ResultValue {
        {
            let saved = self.storage.saved.lock().map_err(|_| "relay-error")?;
            Self::check_signal_access(&saved, route, sender, false)?;
        }
        let _permit = self.drive_waits.try_acquire().map_err(|_| "rate-limited")?;
        self.admit("drive-wait".into(), 90, Duration::from_secs(60))?;
        let mut signal = self.drive_signal.subscribe();
        if after == Some(*signal.borrow_and_update()) {
            let _ = tokio::time::timeout(timeout, signal.changed()).await;
        }

        let saved = self.storage.saved.lock().map_err(|_| "relay-error")?;
        Self::check_signal_access(&saved, route, sender, false)?;
        Ok(json!({"ok":true, "revision": *signal.borrow()}))
    }

    fn admit(&self, name: String, max: u8, window: Duration) -> Result<(), &'static str> {
        let mut buckets = self.buckets.lock().map_err(|_| "relay-error")?;
        let now = Instant::now();
        buckets.retain(|_, (end, _)| *end > now);
        let entry = buckets.entry(name).or_insert((now + window, 0));
        if entry.1 >= max {
            return Err("rate-limited");
        }
        entry.1 += 1;
        Ok(())
    }

    async fn exchange(
        &self,
        fields: &[(&str, &str)],
        require_scope: bool,
    ) -> Result<GoogleToken, &'static str> {
        let mut form = vec![
            ("client_id", self.config.client_id.as_str()),
            ("client_secret", self.config.secret.as_str()),
        ];
        form.extend_from_slice(fields);
        let response = self
            .http
            .post("https://oauth2.googleapis.com/token")
            .form(&form)
            .send()
            .await
            .map_err(|_| "drive-token-unavailable")?;
        if !response.status().is_success() {
            let body: Value = response.json().await.unwrap_or_default();
            return Err(if body["error"] == "invalid_grant" {
                "drive-consent-needed"
            } else {
                "drive-token-unavailable"
            });
        }
        let token: GoogleToken = response
            .json()
            .await
            .map_err(|_| "drive-token-unavailable")?;
        if token.access_token.is_empty() || !(60..=7200).contains(&token.expires_in) {
            return Err("drive-token-unavailable");
        }
        match token.scope.as_deref() {
            Some(scopes)
                if scopes.split_ascii_whitespace().any(|s| s == DRIVE_SCOPE)
                    && scopes
                        .split_ascii_whitespace()
                        .all(|s| matches!(s, DRIVE_SCOPE | EMAIL_SCOPE | "openid")) => {}
            None if !require_scope => {}
            _ => return Err("drive-token-unavailable"),
        }
        Ok(token)
    }

    async fn handle(&self, input: Request) -> ResultValue {
        match input {
            Request::Register {
                activation,
                route,
                sender,
                token,
                publisher,
            } => {
                if !secret_matches(&activation, &self.config.activation_hash) {
                    return Err("unauthorized");
                }
                if !route_matches(&route)
                    || !capability(&sender)
                    || publisher
                        .as_ref()
                        .is_some_and(|value| !capability(value) || value == &sender)
                    || !(23..=2048).contains(&token.len())
                    || !token.bytes().all(|ch| {
                        ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-' | b':' | b'.')
                    })
                {
                    return Err("invalid-device");
                }
                self.admit("register".into(), 6, Duration::from_secs(60))?;
                self.storage.change(|saved| {
                    saved.device = Some(Device {
                        route,
                        sender_hash: digest(&sender),
                        token,
                        publisher_hash: publisher.as_deref().map(digest),
                    });
                    Ok(())
                })?;
                self.drive_signal.send_modify(|revision| *revision += 1);
                Ok(json!({ "ok": true }))
            }
            Request::DriveSignal { route, credential } => {
                let saved = self.storage.saved.lock().map_err(|_| "relay-error")?;
                Self::check_signal_access(&saved, &route, &credential, true)?;
                self.admit("drive-signal".into(), 60, Duration::from_secs(60))?;
                self.drive_signal.send_modify(|revision| *revision += 1);
                Ok(json!({"ok":true}))
            }
            Request::DriveWait {
                route,
                sender,
                after,
            } => {
                self.wait_drive_signal(&route, &sender, after, DRIVE_WAIT)
                    .await
            }
            Request::Send {
                route,
                sender,
                nonce,
                ciphertext,
                wake,
            } => {
                let device = self
                    .storage
                    .saved
                    .lock()
                    .map_err(|_| "relay-error")?
                    .device
                    .clone()
                    .ok_or("unauthorized")?;
                if device.route != route || !secret_matches(&sender, &device.sender_hash) {
                    return Err("unauthorized");
                }
                if nonce.len() != 16
                    || !safe_chars(&nonce)
                    || !(22..=3500).contains(&ciphertext.len())
                    || !safe_chars(&ciphertext)
                {
                    return Err("invalid-message");
                }
                self.admit("send".into(), 30, Duration::from_secs(60))?;
                let provider = self
                    .gcp
                    .get_or_try_init(gcp_auth::provider)
                    .await
                    .map_err(|_| "relay-not-configured")?;
                let auth = provider
                    .token(&[FCM_SCOPE])
                    .await
                    .map_err(|_| "relay-not-configured")?;
                let android = if wake {
                    json!({"priority":"NORMAL","ttl":"600s","collapse_key":"drive-sync"})
                } else {
                    json!({"priority":"HIGH","ttl":"600s"})
                };
                let response = self.http.post(format!("https://fcm.googleapis.com/v1/projects/{}/messages:send", self.config.firebase))
                    .bearer_auth(auth.as_str()).json(&json!({"message":{"token":device.token,"android":android,"data":{"nonce":nonce,"ciphertext":ciphertext}}}))
                    .send().await.map_err(|_| "delivery-rejected")?;
                if response.status().is_success() {
                    Ok(json!({"ok": true}))
                } else {
                    Err("delivery-rejected")
                }
            }
            Request::DriveConfig => Ok(
                json!({"ok":true,"clientId":self.config.client_id,"redirectUri":self.config.redirect}),
            ),
            Request::DriveConnect {
                session,
                code,
                verifier,
            } => {
                if !capability(&session) {
                    return Err("invalid-session");
                }
                if !capability(&verifier) || !(5..=2048).contains(&code.len()) {
                    return Err("invalid-code");
                }
                self.admit("drive-connect".into(), 12, Duration::from_secs(60))?;
                let token = self
                    .exchange(
                        &[
                            ("grant_type", "authorization_code"),
                            ("code", &code),
                            ("code_verifier", &verifier),
                            ("redirect_uri", &self.config.redirect),
                        ],
                        true,
                    )
                    .await?;
                let profile: Value = self
                    .http
                    .get("https://www.googleapis.com/oauth2/v2/userinfo")
                    .bearer_auth(&token.access_token)
                    .send()
                    .await
                    .map_err(|_| "drive-account-unverified")?
                    .error_for_status()
                    .map_err(|_| "drive-account-unverified")?
                    .json()
                    .await
                    .map_err(|_| "drive-account-unverified")?;
                if profile["verified_email"] != true
                    || !profile["email"]
                        .as_str()
                        .is_some_and(|email| email.eq_ignore_ascii_case(&self.config.email))
                {
                    return Err("drive-account-unverified");
                }
                let refresh = token
                    .refresh_token
                    .clone()
                    .filter(|value| !value.is_empty())
                    .ok_or("drive-consent-needed")?;
                let id = digest(&session);
                self.storage.change(|saved| {
                    if saved.grants.len() >= 12 && !saved.grants.contains_key(&id) {
                        return Err("drive-session-limit");
                    }
                    saved.grants.insert(
                        id,
                        Grant {
                            account: self.config.email.clone(),
                            refresh,
                        },
                    );
                    Ok(())
                })?;
                Ok(json!({"ok":true}))
            }
            Request::DriveToken { session, renew } => {
                if !capability(&session) {
                    return Err("invalid-session");
                }
                let id = digest(&session);
                let grant = self
                    .storage
                    .saved
                    .lock()
                    .map_err(|_| "relay-error")?
                    .grants
                    .get(&id)
                    .filter(|grant| grant.account == self.config.email)
                    .cloned()
                    .ok_or("drive-consent-needed")?;
                let now = unix_time()?;
                let grant_hash = digest(&grant.refresh);
                {
                    let mut cache = self.access.lock().map_err(|_| "relay-error")?;
                    cache.retain(|_, value| value.expires > now);
                    if !renew
                        && let Some(access) = cache.get(&id)
                        && access.grant_hash == grant_hash
                        && access.expires > now + 90
                    {
                        return Ok(access.response(&grant.account));
                    }
                }
                self.admit(id.clone(), 1, Duration::from_secs(10))?;
                let token = self
                    .exchange(
                        &[
                            ("grant_type", "refresh_token"),
                            ("refresh_token", &grant.refresh),
                        ],
                        false,
                    )
                    .await;
                if matches!(token.as_ref(), Err(&"drive-consent-needed")) {
                    self.storage.change(|saved| {
                        if saved
                            .grants
                            .get(&id)
                            .is_some_and(|stored| stored.refresh == grant.refresh)
                        {
                            saved.grants.remove(&id);
                        }
                        Ok(())
                    })?;
                }
                let token = token?;
                if let Some(refresh) = token.refresh_token.clone() {
                    self.storage.change(|saved| {
                        let current = saved
                            .grants
                            .get_mut(&id)
                            .filter(|current| current.refresh == grant.refresh)
                            .ok_or("drive-consent-needed")?;
                        current.refresh = refresh;
                        Ok(())
                    })?;
                } else if !self
                    .storage
                    .saved
                    .lock()
                    .map_err(|_| "relay-error")?
                    .grants
                    .get(&id)
                    .is_some_and(|current| current.refresh == grant.refresh)
                {
                    return Err("drive-consent-needed");
                }
                let access = Access {
                    token: Zeroizing::new(token.access_token.clone()),
                    grant_hash: token
                        .refresh_token
                        .as_ref()
                        .map_or(grant_hash, |refresh| digest(refresh)),
                    expires: unix_time()? + token.expires_in,
                };
                let response = access.response(&grant.account);
                self.access
                    .lock()
                    .map_err(|_| "relay-error")?
                    .insert(id, access);
                Ok(response)
            }
            Request::DriveDisconnect { session } => {
                if !capability(&session) {
                    return Err("invalid-session");
                }
                let id = digest(&session);
                self.storage.change(|saved| {
                    saved.grants.remove(&id);
                    Ok(())
                })?;
                self.access.lock().map_err(|_| "relay-error")?.remove(&id);
                Ok(json!({"ok":true}))
            }
        }
    }
}

async fn post(State(relay): State<Arc<Relay>>, bytes: Bytes) -> Json<Value> {
    let result = match serde_json::from_slice::<Request>(&bytes) {
        Ok(request) => relay.handle(request).await,
        Err(_) => Err("invalid-request"),
    };
    Json(result.unwrap_or_else(|error| json!({"ok":false,"error":error})))
}

fn router(relay: Arc<Relay>, origins: Vec<HeaderValue>) -> Router {
    Router::new()
        .route("/", get(|| async { Json(json!({"ok":true})) }).post(post))
        .layer(DefaultBodyLimit::max(5000))
        .layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([header::CONTENT_TYPE]),
        )
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .with_state(relay)
}

fn required(name: &'static str) -> Result<String, Box<dyn std::error::Error>> {
    Ok(env::var(name).map_err(|_| format!("{name} is required"))?)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let redirect = required("EMBER_DRIVE_REDIRECT_URI")?;
    let parsed = reqwest::Url::parse(&redirect)?;
    if parsed.scheme() != "https"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Invalid HTTPS redirect URI".into());
    }
    let origin = HeaderValue::from_str(&parsed.origin().ascii_serialization())?;
    let mut origins = vec![origin];
    if let Ok(native) = env::var("EMBER_RELAY_ANDROID_ORIGIN") {
        if native != "https://localhost" {
            return Err(
                "Android relay origin must be https://localhost for the installed client".into(),
            );
        }
        origins.push(HeaderValue::from_static("https://localhost"));
    }
    let firebase = required("EMBER_FIREBASE_PROJECT")?;
    let activation_hash = required("EMBER_ACTIVATION_SHA256")?;
    if !(5..=30).contains(&firebase.len())
        || !firebase
            .bytes()
            .next()
            .is_some_and(|ch| ch.is_ascii_lowercase())
        || !firebase
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
        || !capability(&activation_hash)
    {
        return Err("Invalid Firebase project or activation hash".into());
    }
    let key = Zeroizing::new(required("EMBER_RELAY_STORAGE_KEY")?);
    let key = Zeroizing::new(URL_SAFE_NO_PAD.decode(key.as_bytes())?);
    let key = Zeroizing::new(
        key.as_slice()
            .try_into()
            .map_err(|_| "Invalid relay storage key length")?,
    );
    let config = Config {
        firebase,
        activation_hash,
        redirect,
        client_id: required("EMBER_DRIVE_CLIENT_ID")?,
        secret: Zeroizing::new(required("EMBER_DRIVE_CLIENT_SECRET")?),
        email: required("EMBER_DRIVE_ALLOWED_EMAIL")?
            .trim()
            .to_ascii_lowercase(),
    };
    let relay = Arc::new(Relay {
        storage: Storage::load(required("EMBER_RELAY_STATE")?.into(), key)?,
        config,
        http: reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()?,
        gcp: OnceCell::new(),
        buckets: Mutex::new(HashMap::new()),
        access: Mutex::new(HashMap::new()),
        drive_signal: watch::channel(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)?
                .as_millis()
                .try_into()?,
        )
        .0,
        drive_waits: Semaphore::new(24),
    });
    let app = router(relay, origins);
    let addr = env::var("EMBER_RELAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:8090".into());
    axum::serve(tokio::net::TcpListener::bind(addr).await?, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_state_survives_a_restart_and_rejects_a_different_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let storage = Storage::load(path.clone(), Zeroizing::new([7; 32])).unwrap();
        storage
            .change(|state| {
                state.grants.insert(
                    "browser".into(),
                    Grant {
                        account: "qa@example.invalid".into(),
                        refresh: "synthetic-refresh-token".into(),
                    },
                );
                Ok(())
            })
            .unwrap();
        let disk = fs::read_to_string(&path).unwrap();
        assert!(!disk.contains("synthetic-refresh-token"));
        assert!(!disk.contains("qa@example.invalid"));
        let restored = Storage::load(path.clone(), Zeroizing::new([7; 32])).unwrap();
        assert_eq!(
            restored.saved.lock().unwrap().grants["browser"].refresh,
            "synthetic-refresh-token"
        );
        assert!(Storage::load(path, Zeroizing::new([9; 32])).is_err());
    }

    #[test]
    fn capabilities_match_the_existing_relay_digest_format() {
        let token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        assert!(secret_matches(token, &digest(token)));
        assert!(!secret_matches(
            "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            &digest(token)
        ));
        assert!(!secret_matches("short", &digest("short")));
    }

    #[tokio::test]
    async fn live_sync_transmits_no_content_and_publisher_cannot_subscribe() {
        let activation = "A".repeat(43);
        let sender = "B".repeat(43);
        let publisher = "C".repeat(43);
        let first_route = "a".repeat(32);
        let second_route = "b".repeat(32);
        let dir = tempfile::tempdir().unwrap();
        let relay = Arc::new(Relay {
            storage: Storage::load(dir.path().join("state.json"), Zeroizing::new([7; 32])).unwrap(),
            config: Config {
                firebase: "test-project".into(),
                activation_hash: digest(&activation),
                client_id: "test-client".into(),
                secret: Zeroizing::new("test-secret".into()),
                redirect: "https://ember.example.invalid".into(),
                email: "qa@example.invalid".into(),
            },
            http: reqwest::Client::new(),
            gcp: OnceCell::new(),
            buckets: Mutex::new(HashMap::new()),
            access: Mutex::new(HashMap::new()),
            drive_signal: watch::channel(10).0,
            drive_waits: Semaphore::new(2),
        });
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let app = router(
            relay.clone(),
            vec![HeaderValue::from_static("https://ember.example.invalid")],
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();

        let post = async |body: Value| -> Value {
            let response = client
                .post(&url)
                .header(header::ORIGIN, "https://ember.example.invalid")
                .header(header::CONTENT_TYPE, "text/plain;charset=UTF-8")
                .body(body.to_string())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
                "https://ember.example.invalid"
            );
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            response.json().await.unwrap()
        };
        let register = |route: &str| {
            json!({"action":"register", "activation":activation, "route":route,
            "sender":sender, "publisher":publisher, "token":"synthetic-firebase-token-placeholder"})
        };
        let until_waiting = async || {
            tokio::time::timeout(Duration::from_secs(1), async {
                while relay.drive_waits.available_permits() == 2 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
        };

        assert_eq!(post(register(&first_route)).await, json!({"ok":true}));
        let denied = json!({"ok":false,"error":"unauthorized"});
        assert_eq!(
            post(json!({"action":"drive-wait","route":first_route,"sender":publisher})).await,
            denied
        );
        assert_eq!(
            post(json!({"action":"drive-signal","route":second_route,"credential":publisher}))
                .await,
            denied
        );
        let initial =
            post(json!({"action":"drive-wait","route":first_route,"sender":sender})).await;
        assert_eq!(initial, json!({"ok":true,"revision":11}));
        assert_eq!(
            relay
                .wait_drive_signal(&first_route, &sender, Some(11), Duration::from_millis(5))
                .await
                .unwrap(),
            initial
        );

        let (update, publish) = tokio::join!(
            post(json!({"action":"drive-wait","route":first_route,"sender":sender,"after":11})),
            async {
                until_waiting().await;
                post(json!({"action":"drive-signal","route":first_route,"credential":publisher}))
                    .await
            },
        );
        assert_eq!(publish, json!({"ok":true}));
        assert_eq!(update, json!({"ok":true,"revision":12}));
        assert_eq!(relay.drive_waits.available_permits(), 2);

        let (rejected, rotated) = tokio::join!(
            post(json!({"action":"drive-wait","route":first_route,"sender":sender,"after":12})),
            async {
                until_waiting().await;
                post(register(&second_route)).await
            },
        );
        assert_eq!(rotated, json!({"ok":true}));
        assert_eq!(rejected, denied);
        assert_eq!(
            post(json!({"action":"drive-signal","route":first_route,"credential":publisher})).await,
            denied
        );
        assert_eq!(
            post(json!({"action":"drive-wait","route":second_route,"sender":sender})).await,
            json!({"ok":true,"revision":13})
        );
        server.abort();
    }
}
