//! The user's own Ember server (`app/src/sync/server.ts`). It holds only sealed sync files.
use std::{
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use ember_vault::pq;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use url::Url;
use zeroize::Zeroizing;

use crate::{
    Error, Result, crypto,
    inbox::{ListedKey, Peer},
    json, now_ms,
    sync::{Remote, RemoteFile},
};

/// This computer's place on the server. `token` comes from pairing; after the first signed login the server retires
/// it and only `sign_seed` (hybrid ML-DSA-65 + Ed25519) counts. Keep both in the system's key store.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub url: String,
    pub token: Zeroizing<String>,
    pub device: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_seed: Option<Zeroizing<String>>,
    /// The server has accepted a signed login.
    #[serde(default)]
    pub signed_in: bool,
}

struct Reply {
    status: u16,
    text: String,
    date: Option<i64>,
}

struct Session {
    token: Zeroizing<String>,
    expires: i64,
}

type SaveLink = Box<dyn Fn(&Link) -> Result<()> + Send + Sync>;

pub struct Server {
    http: Http,
    link: Mutex<Link>,
    session: Mutex<Option<Session>>,
    save: SaveLink,
}

#[derive(Clone)]
struct Http(ureq::Agent);

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|broken| broken.into_inner())
}

impl Http {
    fn new() -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0) // a sign-in must never follow a redirect to another address
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_global(Some(Duration::from_secs(150)))
            .user_agent("Ember")
            .build();
        Self(config.into())
    }

    fn send(
        &self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> Result<Reply> {
        let failed = |error: ureq::Error| Error::Network(error.to_string());
        let mut request = ureq::http::Request::builder().method(method).uri(url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let bad = |_| Error::invalid("Invalid request");
        let mut reply = match body {
            Some(body) => self.0.run(request.body(body).map_err(bad)?),
            None => self.0.run(request.body(()).map_err(bad)?),
        }
        .map_err(failed)?;
        let date = reply
            .headers()
            .get("date")
            .and_then(|date| date.to_str().ok())
            .and_then(http_date);
        let status = reply.status().as_u16();
        let text = reply
            .body_mut()
            .with_config()
            .limit(256 * 1024 * 1024)
            .read_to_string()
            .map_err(failed)?;
        Ok(Reply { status, text, date })
    }

    fn post(&self, url: &str, body: &Value) -> Result<Reply> {
        self.send(
            "POST",
            url,
            &[("content-type", "application/json")],
            Some(&json::text(body)?),
        )
    }
}

/// "Wed, 23 Dec 2026 08:12:31 GMT" in milliseconds.
fn http_date(text: &str) -> Option<i64> {
    let mut parts = text.split_ascii_whitespace().skip(1);
    let day: i64 = parts.next()?.parse().ok()?;
    let month = "JanFebMarAprMayJunJulAugSepOctNovDec".find(parts.next()?)? as i64 / 3 + 1;
    let year: i64 = parts.next()?.parse().ok()?;
    let mut clock = parts
        .next()?
        .split(':')
        .map(|part| part.parse::<i64>().ok());
    let (hour, minute, second) = (clock.next()??, clock.next()??, clock.next()??);
    // Days since 1970 (Howard Hinnant's civil calendar formula).
    let (y, m) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days = y.div_euclid(400) * 146_097 + y.rem_euclid(400) * 365 + y.rem_euclid(400) / 4
        - y.rem_euclid(400) / 100
        + (153 * m + 2) / 5
        + day
        - 1
        - 719_468;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000)
}

fn server_error(reply: &Reply) -> Error {
    let said = serde_json::from_str::<Value>(&reply.text).ok();
    let said = said.as_ref().and_then(|reply| reply["error"].as_str());
    let message = said.map_or_else(
        || format!("Ember server error {}", reply.status),
        str::to_owned,
    );
    Error::Server {
        status: reply.status,
        message,
    }
}

/// "ember.alice.workers.dev" -> "https://ember.alice.workers.dev". Plain http only for this computer.
pub fn origin(input: &str) -> Result<String> {
    let text = input.trim();
    if text.is_empty() {
        return Err(Error::invalid("Type your Ember server address."));
    }
    let text = if text.contains("://") {
        text.to_owned()
    } else {
        format!("https://{text}")
    };
    let url = Url::parse(&text).map_err(|_| Error::invalid("That is not a web address."))?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if url.scheme() != "https" && !(local && url.scheme() == "http") {
        return Err(Error::invalid(
            "Your Ember server address must start with https://",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Error::invalid(
            "Remove the user name from the server address.",
        ));
    }
    Ok(url.origin().ascii_serialization())
}

/// Connects this computer with the setup code.
pub fn pair(address: &str, code: &str, name: &str) -> Result<Link> {
    let http = Http::new();
    let url = origin(address)?;
    let info = http.send("GET", &format!("{url}/.well-known/ember.json"), &[], None)?;
    let about: Value = serde_json::from_str(&info.text).unwrap_or_default();
    if info.status != 200 || about["app"] != "ember" || about["api"] != 1 {
        return Err(Error::invalid("That address is not an Ember server."));
    }
    let reply = http.post(
        &format!("{url}/api/v1/pair"),
        &json!({ "code": code.trim(), "name": name }),
    )?;
    if reply.status != 200 {
        return Err(server_error(&reply));
    }
    #[derive(Deserialize)]
    struct Paired {
        token: String,
        device: String,
    }
    let paired: Paired = parse(&reply)?;
    let token = paired.token.into();
    Ok(Link {
        url,
        token,
        device: paired.device,
        name: name.into(),
        sign_seed: None,
        signed_in: false,
    })
}

fn parse<T: DeserializeOwned>(reply: &Reply) -> Result<T> {
    serde_json::from_str(&reply.text)
        .map_err(|_| Error::invalid("The Ember server sent an unexpected reply."))
}

impl Server {
    /// `save` is called when the link gets its signing key, and again after the first signed login.
    pub fn new(link: Link, save: impl Fn(&Link) -> Result<()> + Send + Sync + 'static) -> Self {
        Self {
            http: Http::new(),
            link: Mutex::new(link),
            session: Mutex::new(None),
            save: Box::new(save),
        }
    }

    pub fn device(&self) -> String {
        lock(&self.link).device.clone()
    }

    /// Where this computer syncs, for showing in Settings.
    pub fn address(&self) -> String {
        lock(&self.link).url.clone()
    }

    fn update(&self, link: Link) -> Result<()> {
        (self.save)(&link)?;
        *lock(&self.link) = link;
        Ok(())
    }

    /// The bearer for a request: a session from a signed login once this device has its key, else the pairing token.
    fn bearer(&self, fresh: bool) -> Result<Zeroizing<String>> {
        let link = lock(&self.link).clone();
        let Some(seed) = &link.sign_seed else {
            return Ok(link.token);
        };
        // Held while signing in, so many requests at once wait for one login.
        let mut session = lock(&self.session);
        if let Some(have) = session
            .as_ref()
            .filter(|have| !fresh && have.expires - 60_000 > now_ms())
        {
            return Ok(have.token.clone());
        }
        let mut reply = self.login(&link, seed, now_ms())?;
        // The server refuses a login whose time is minutes off. If this computer's clock is wrong, use the server's.
        if let Some(date) = reply
            .date
            .filter(|date| reply.status != 200 && (date - now_ms()).abs() > 60_000)
        {
            reply = self.login(&link, seed, date)?;
        }
        if reply.status != 200 {
            // Until the first signed login works the server still accepts the token, so sync is never cut off.
            return if link.signed_in {
                Err(server_error(&reply))
            } else {
                Ok(link.token)
            };
        }
        #[derive(Deserialize)]
        struct Login {
            token: Zeroizing<String>,
            expires: i64,
        }
        let login: Login = parse(&reply)?;
        *session = Some(Session {
            token: login.token.clone(),
            expires: login.expires,
        });
        drop(session);
        if !link.signed_in {
            self.update(Link {
                signed_in: true,
                ..link
            })?;
        }
        Ok(login.token)
    }

    fn login(&self, link: &Link, seed: &str, at: i64) -> Result<Reply> {
        let message = format!("ember-login/v1\n{}\n{at}", link.device);
        let signature = pq::hybrid_sign(&*unseal_seed(seed)?, "device-login", message.as_bytes())?;
        let body = json!({ "device": link.device, "t": at, "sig": crypto::b64(&signature) });
        self.http.post(&format!("{}/api/v1/login", link.url), &body)
    }

    fn api(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> Result<Reply> {
        let (url, signs) = {
            let link = lock(&self.link);
            (
                format!("{}/api/v1/{path}", link.url),
                link.sign_seed.is_some(),
            )
        };
        let send = |fresh| {
            let bearer = Zeroizing::new(format!("Bearer {}", *self.bearer(fresh)?));
            self.http.send(
                method,
                &url,
                &[&[("authorization", bearer.as_str())], headers].concat(),
                body,
            )
        };
        let mut reply = send(false)?;
        if reply.status == 401 && signs {
            reply = send(true)?; // the session ran out: sign in again once
        }
        if (200..300).contains(&reply.status) {
            Ok(reply)
        } else {
            Err(server_error(&reply))
        }
    }

    fn api_json(&self, method: &str, path: &str, body: &Value) -> Result<Reply> {
        self.api(
            method,
            path,
            &[("content-type", "application/json")],
            Some(&json::text(body)?),
        )
    }

    /// Moves this device from its pairing token to signed logins. The key is saved before the server hears of it, and
    /// the server retires the token only after a signed login worked, so a failure in between never locks us out.
    pub fn upgrade_login(&self) -> Result<()> {
        let mut link = lock(&self.link).clone();
        if link.signed_in {
            return Ok(());
        }
        let seed = match &link.sign_seed {
            Some(seed) => unseal_seed(seed)?,
            None => pq::new_seed()?,
        };
        let body = json!({ "pk": crypto::b64(&pq::sign_public(&seed)) });
        let bearer = Zeroizing::new(format!("Bearer {}", *link.token));
        let headers = [
            ("authorization", bearer.as_str()),
            ("content-type", "application/json"),
        ];
        if link.sign_seed.is_none() {
            link.sign_seed = Some(Zeroizing::new(crypto::b64(&*seed)));
            (self.save)(&link)?;
        }
        let reply = self.http.send(
            "PUT",
            &format!("{}/api/v1/device/keys", link.url),
            &headers,
            Some(&json::text(&body)?),
        )?;
        if reply.status != 200 {
            return Err(server_error(&reply));
        }
        *lock(&self.link) = link;
        self.bearer(true).map(drop)
    }

    /// Waits until another device changes something, or about a minute. `after` is the last revision seen.
    pub fn wait(&self, after: Option<i64>) -> Result<(i64, bool)> {
        #[derive(Deserialize)]
        struct Change {
            rev: i64,
            from: Option<String>,
        }
        let change: Change = parse(&self.api(
            "GET",
            &format!("wait?after={}", after.unwrap_or(-1)),
            &[],
            None,
        )?)?;
        let others =
            after.is_some_and(|after| after != change.rev) && change.from != Some(self.device());
        Ok((change.rev, others))
    }

    pub fn publish_inbox_key(&self, pk: &str, tag: &str) -> Result<()> {
        self.api_json("PUT", "inbox/key", &json!({ "pk": pk, "tag": tag }))
            .map(drop)
    }

    pub fn inbox_keys(&self) -> Result<Vec<ListedKey>> {
        #[derive(Deserialize)]
        struct Keys {
            keys: Vec<ListedKey>,
        }
        Ok(parse::<Keys>(&self.api("GET", "inbox/keys", &[], None)?)?.keys)
    }

    /// Leaves an already sealed note for another device.
    pub fn send_drop(&self, to: &Peer, wire: &str) -> Result<()> {
        self.api_json(
            "POST",
            "inbox/drops",
            &json!({ "to": to.device, "w": wire }),
        )
        .map(drop)
    }

    /// Sealed notes waiting for this device: id, sealed bytes, time.
    pub fn waiting_drops(&self) -> Result<Vec<(String, String, i64)>> {
        #[derive(Deserialize)]
        struct Waiting {
            id: String,
            w: String,
            at: i64,
        }
        #[derive(Deserialize)]
        struct Drops {
            drops: Vec<Waiting>,
        }
        let list: Drops = parse(&self.api("GET", "inbox/drops", &[], None)?)?;
        Ok(list
            .drops
            .into_iter()
            .map(|drop| (drop.id, drop.w, drop.at))
            .collect())
    }

    pub fn remove_drop(&self, id: &str) -> Result<()> {
        self.api(
            "DELETE",
            &format!("inbox/drops/{}", path_part(id)),
            &[],
            None,
        )
        .map(drop)
    }

    /// Disconnects this computer from the server.
    pub fn leave(&self) -> Result<()> {
        self.api(
            "DELETE",
            &format!("devices/{}", path_part(&self.device())),
            &[],
            None,
        )
        .map(drop)
    }
}

fn unseal_seed(seed: &str) -> Result<Zeroizing<[u8; 32]>> {
    let seed = Zeroizing::new(crypto::unb64(seed)?);
    Ok(Zeroizing::new(seed.as_slice().try_into().map_err(
        |_| Error::Storage("The sign-in key is damaged".into()),
    )?))
}

/// Like `encodeURIComponent`.
fn path_part(text: &str) -> String {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte);
    text.bytes()
        .map(|byte| {
            if plain(byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

impl Remote for Server {
    fn account(&self) -> String {
        lock(&self.link).url.clone()
    }

    fn list(&self) -> Result<Vec<RemoteFile>> {
        #[derive(Deserialize)]
        struct Files {
            files: Vec<RemoteFile>,
        }
        Ok(parse::<Files>(&self.api("GET", "files", &[], None)?)?.files)
    }

    fn download(&self, id: &str) -> Result<String> {
        Ok(self
            .api("GET", &format!("files/{}", path_part(id)), &[], None)?
            .text)
    }

    fn upload(&self, id: &str, name: &str, body: &str, create: bool) -> Result<()> {
        let name = path_part(name);
        let mut headers = vec![
            ("content-type", "text/plain; charset=utf-8"),
            ("x-ember-name", name.as_str()),
        ];
        if create {
            headers.push(("if-none-match", "*"));
        }
        self.api(
            "PUT",
            &format!("files/{}", path_part(id)),
            &headers,
            Some(body),
        )
        .map(drop)
    }

    fn remove(&self, id: &str) -> Result<()> {
        self.api("DELETE", &format!("files/{}", path_part(id)), &[], None)
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_addresses() {
        assert_eq!(
            origin(" ember.alice.workers.dev/x ").unwrap(),
            "https://ember.alice.workers.dev"
        );
        assert_eq!(
            origin("http://localhost:8787/").unwrap(),
            "http://localhost:8787"
        );
        for bad in [
            "",
            "http://ember.example.com",
            "https://me:pw@ember.example.com",
            "ftp://localhost",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
        assert_eq!(path_part("a b/ü"), "a%20b%2F%C3%BC");
    }

    #[test]
    fn server_clock() {
        assert_eq!(http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            http_date("Wed, 23 Dec 2026 08:12:31 GMT"),
            Some(1_798_013_551_000)
        );
        assert_eq!(
            http_date("Tue, 29 Feb 2028 23:59:59 GMT"),
            Some(1_835_481_599_000)
        );
        assert_eq!(http_date("soon"), None);
    }
}
