//! The small keyed-hash helpers the web app uses around the vault (`hash`, `authTag` in `app/src/crypto/rust.ts`).
use base64::{Engine, engine::general_purpose::STANDARD};
use blake2::{
    Blake2b, Blake2bMac,
    digest::{Digest, FixedOutput, KeyInit, Update, consts::U12, consts::U32},
};
use ember_vault::{DataKey, Sealed, VaultError};
use hmac::{Hmac, Mac};
use serde::{Serialize, de::DeserializeOwned};
use sha2::Sha512;
use zeroize::Zeroizing;

use crate::{Result, json};

/// A key for one purpose, derived from the vault key.
pub fn purpose_key(purpose: &str, key: &DataKey) -> DataKey {
    let mut mac = <Blake2bMac<U32> as KeyInit>::new_from_slice(&**key).expect("32 byte key");
    Update::update(&mut mac, purpose.as_bytes());
    Zeroizing::new(mac.finalize_fixed().into())
}

/// A 24 character id made from `bytes`; the same input gives the same id on every device.
pub fn stable_id(bytes: &[u8]) -> String {
    hex(&Blake2b::<U12>::digest(bytes))
}

pub fn stable_id_for(bytes: &[u8], purpose: &str) -> String {
    let mut mac =
        <Blake2bMac<U12> as KeyInit>::new_from_slice(purpose.as_bytes()).expect("short purpose");
    Update::update(&mut mac, bytes);
    hex(&mac.finalize_fixed())
}

/// A 24 character id that only someone with `key` can link back to `bytes`.
pub fn keyed_id(key: &DataKey, bytes: &[u8]) -> String {
    let mut mac = <Blake2bMac<U12> as KeyInit>::new_from_slice(&**key).expect("32 byte key");
    Update::update(&mut mac, bytes);
    hex(&mac.finalize_fixed())
}

fn mac(key: &DataKey, bytes: &[u8]) -> Hmac<Sha512> {
    let mut mac = <Hmac<Sha512> as KeyInit>::new_from_slice(&**key).expect("any key size");
    Mac::update(&mut mac, bytes);
    mac
}

pub fn tag(key: &DataKey, bytes: &[u8]) -> String {
    STANDARD.encode(&mac(key, bytes).finalize().into_bytes()[..32])
}

pub fn tag_matches(key: &DataKey, bytes: &[u8], tag: &str) -> bool {
    let Ok(tag) = STANDARD.decode(tag) else {
        return false;
    };
    tag.len() == 32 && mac(key, bytes).verify_truncated_left(&tag).is_ok()
}

pub fn seal_json(key: &DataKey, value: &impl Serialize, purpose: &str) -> Result<Sealed> {
    let text = Zeroizing::new(json::text(value)?);
    Ok(ember_vault::seal(key, text.as_bytes(), purpose)?)
}

pub fn open_json<T: DeserializeOwned>(key: &DataKey, sealed: &Sealed, purpose: &str) -> Result<T> {
    json::parse(&ember_vault::open(key, sealed, purpose)?)
}

pub fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut bytes = Zeroizing::new([0; N]);
    getrandom::fill(&mut *bytes).map_err(|_| VaultError::Randomness)?;
    Ok(bytes)
}

pub fn random_id<const N: usize>() -> Result<String> {
    Ok(hex(&*random::<N>()?))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn b64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

pub fn unb64(text: &str) -> Result<Vec<u8>> {
    Ok(STANDARD
        .decode(text)
        .map_err(|_| VaultError::InvalidEncoding)?)
}

/// Turns a long system secret, such as a Windows Hello signature, into a key.
pub fn digest(bytes: &[u8]) -> DataKey {
    Zeroizing::new(Blake2b::<U32>::digest(bytes).into())
}
