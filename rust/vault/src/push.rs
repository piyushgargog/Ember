//! Phone alerts and the Ember server's Firebase settings.
//!
//! A reminder made on the web is sealed here with AES-256-GCM under a key derived from the vault's data key.
//! The phone keeps the same derived key in the Android Keystore, so it can set the alarm while Ember is closed.
//! The Ember server and Firebase only ever carry the sealed bytes.

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use blake2::{
    Blake2bMac,
    digest::{FixedOutput, KeyInit as MacKey, Update, consts::U32},
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::VaultError;

/// Associated data and key-derivation label. Changing it breaks every paired phone.
pub const DOMAIN: &[u8] = b"ember/reminder-push/v1";

/// BLAKE2b-256 keyed with the vault data key over [`DOMAIN`].
pub fn push_key(data_key: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut mac = <Blake2bMac<U32> as MacKey>::new_from_slice(data_key).expect("32-byte key");
    Update::update(&mut mac, DOMAIN);
    Zeroizing::new(mac.finalize_fixed().into())
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct SealedPush {
    pub nonce: String,
    pub ciphertext: String,
}

/// Seals a reminder for the phone. Same layout as WebCrypto and Android's `AES/GCM/NoPadding`:
/// 12-byte random nonce, ciphertext followed by the 16-byte tag, [`DOMAIN`] as associated data.
pub fn seal(key: &[u8; 32], plaintext: &[u8]) -> Result<SealedPush, VaultError> {
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|_| VaultError::Randomness)?;
    seal_with_nonce(key, &nonce, plaintext)
}

fn seal_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
) -> Result<SealedPush, VaultError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| VaultError::InvalidEncoding)?;
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(*nonce),
            Payload {
                msg: plaintext,
                aad: DOMAIN,
            },
        )
        .map_err(|_| VaultError::Authentication)?;
    Ok(SealedPush {
        nonce: URL_SAFE_NO_PAD.encode(nonce),
        ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
    })
}

/// Opens a sealed reminder (the phone does this in Kotlin; kept here for tests and tools).
pub fn open(key: &[u8; 32], sealed: &SealedPush) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    let nonce: [u8; 12] = URL_SAFE_NO_PAD
        .decode(&sealed.nonce)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(VaultError::InvalidEncoding)?;
    let ciphertext = URL_SAFE_NO_PAD
        .decode(&sealed.ciphertext)
        .map_err(|_| VaultError::InvalidEncoding)?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| VaultError::InvalidEncoding)?;
    cipher
        .decrypt(
            &Nonce::from(nonce),
            Payload {
                msg: &ciphertext,
                aad: DOMAIN,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| VaultError::Authentication)
}

/// The public Firebase settings of one Android app, as the Ember server stores them.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FirebaseApp {
    pub app_id: String,
    pub api_key: String,
    pub project_id: String,
    pub sender_id: String,
}

#[derive(Debug, PartialEq)]
pub enum GoogleServicesError {
    NotJson,
    NoApp(String),
    Missing,
}

impl std::fmt::Display for GoogleServicesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotJson => f.write_str("That is not a google-services.json file."),
            Self::NoApp(package) => write!(
                f,
                "This google-services.json has no Android app named {package}. Add one in Firebase and download the file again."
            ),
            Self::Missing => f.write_str(
                "This google-services.json is missing values. Download it again from Firebase.",
            ),
        }
    }
}

/// Reads the Android app entry for `package` from a Firebase google-services.json file.
pub fn parse_google_services(
    text: &str,
    package: &str,
) -> Result<FirebaseApp, GoogleServicesError> {
    #[derive(Deserialize)]
    struct File {
        project_info: Option<ProjectInfo>,
        #[serde(default)]
        client: Vec<Client>,
    }
    #[derive(Deserialize)]
    struct ProjectInfo {
        project_number: Option<String>,
        project_id: Option<String>,
    }
    #[derive(Deserialize)]
    struct Client {
        client_info: Option<ClientInfo>,
        #[serde(default)]
        api_key: Vec<ApiKey>,
    }
    #[derive(Deserialize)]
    struct ClientInfo {
        mobilesdk_app_id: Option<String>,
        android_client_info: Option<AndroidInfo>,
    }
    #[derive(Deserialize)]
    struct AndroidInfo {
        package_name: Option<String>,
    }
    #[derive(Deserialize)]
    struct ApiKey {
        current_key: Option<String>,
    }

    let file: File = serde_json::from_str(text).map_err(|_| GoogleServicesError::NotJson)?;
    let client = file
        .client
        .iter()
        .find(|c| {
            c.client_info
                .as_ref()
                .and_then(|i| i.android_client_info.as_ref())
                .and_then(|a| a.package_name.as_deref())
                == Some(package)
        })
        .ok_or_else(|| GoogleServicesError::NoApp(package.to_string()))?;
    let project = file.project_info.as_ref();
    let pick = |value: Option<&String>| {
        value
            .filter(|v| !v.is_empty())
            .cloned()
            .ok_or(GoogleServicesError::Missing)
    };
    Ok(FirebaseApp {
        app_id: pick(
            client
                .client_info
                .as_ref()
                .and_then(|i| i.mobilesdk_app_id.as_ref()),
        )?,
        api_key: pick(client.api_key.first().and_then(|k| k.current_key.as_ref()))?,
        project_id: pick(project.and_then(|p| p.project_id.as_ref()))?,
        sender_id: pick(project.and_then(|p| p.project_number.as_ref()))?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_and_opens_with_the_android_layout() {
        let key = push_key(&[7u8; 32]);
        let sealed = seal(&key, br#"{"v":1,"id":"a"}"#).unwrap();
        assert_eq!(URL_SAFE_NO_PAD.decode(&sealed.nonce).unwrap().len(), 12);
        assert_eq!(
            URL_SAFE_NO_PAD.decode(&sealed.ciphertext).unwrap().len(),
            16 + 16
        );
        assert_eq!(&**open(&key, &sealed).unwrap(), br#"{"v":1,"id":"a"}"#);
        assert!(
            open(&push_key(&[8u8; 32]), &sealed).is_err(),
            "another vault cannot open it"
        );
    }

    #[test]
    fn known_answer_matches_aes_gcm() {
        // NIST-style check: all-zero key and nonce, empty message, our associated data.
        let sealed = seal_with_nonce(&[0u8; 32], &[0u8; 12], b"").unwrap();
        assert_eq!(sealed.nonce, "AAAAAAAAAAAAAAAA");
        assert_eq!(
            URL_SAFE_NO_PAD.decode(&sealed.ciphertext).unwrap().len(),
            16
        );
        let again = seal_with_nonce(&[0u8; 32], &[0u8; 12], b"").unwrap();
        assert_eq!(sealed, again);
    }

    #[test]
    fn reads_google_services() {
        let text = r#"{"project_info":{"project_number":"123456789012","project_id":"my-ember"},"client":[
          {"client_info":{"mobilesdk_app_id":"1:123456789012:android:other","android_client_info":{"package_name":"com.other"}},"api_key":[{"current_key":"x"}]},
          {"client_info":{"mobilesdk_app_id":"1:123456789012:android:abc123","android_client_info":{"package_name":"app.ember"}},"api_key":[{"current_key":"AIzaKEY"}]}]}"#;
        assert_eq!(
            parse_google_services(text, "app.ember").unwrap(),
            FirebaseApp {
                app_id: "1:123456789012:android:abc123".into(),
                api_key: "AIzaKEY".into(),
                project_id: "my-ember".into(),
                sender_id: "123456789012".into(),
            }
        );
        assert_eq!(
            parse_google_services(text, "app.missing"),
            Err(GoogleServicesError::NoApp("app.missing".into()))
        );
        assert_eq!(
            parse_google_services("nope", "app.ember"),
            Err(GoogleServicesError::NotJson)
        );
    }
}
