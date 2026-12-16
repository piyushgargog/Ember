use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use blake2::digest::consts::{U12, U16};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Sha256, Sha512};
use subtle::ConstantTimeEq;
use wasm_bindgen::prelude::*;

use super::*;

fn js_error(error: VaultError) -> JsError {
    JsError::new(&error.to_string())
}

fn fixed<const N: usize>(value: &[u8]) -> Result<[u8; N], JsError> {
    value
        .try_into()
        .map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn seal_drive_batch(key: Vec<u8>, payload: Vec<u8>) -> Result<String, JsError> {
    let key = Zeroizing::new(key);
    let payload = Zeroizing::new(payload);
    drive::seal_batch(&Zeroizing::new(fixed(&key)?), &payload).map_err(js_error)
}

#[wasm_bindgen]
pub fn open_drive_batch(key: Vec<u8>, payload: &[u8]) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    drive::open_batch(&Zeroizing::new(fixed(&key)?), payload)
        .map(|bytes| bytes.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn unlock_secure_space(vault: Vec<u8>, passphrase: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let vault = Zeroizing::new(vault);
    let passphrase = Zeroizing::new(passphrase);
    let text =
        std::str::from_utf8(&passphrase).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    space::unlock(&Zeroizing::new(fixed(&vault)?), text)
        .map(|key| key.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn seal_secure_entry(key: Vec<u8>, id: &str, entry: Vec<u8>) -> Result<String, JsError> {
    let key = Zeroizing::new(key);
    let entry = Zeroizing::new(entry);
    let entry =
        serde_json::from_slice(&entry).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    let sealed = space::seal_entry(&Zeroizing::new(fixed(&key)?), id, &entry).map_err(js_error)?;
    serde_json::to_string(&sealed).map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn open_secure_entry(key: Vec<u8>, id: &str, sealed: &str) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    let sealed = serde_json::from_str(sealed).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    let entry = space::open_entry(&Zeroizing::new(fixed(&key)?), id, &sealed).map_err(js_error)?;
    serde_json::to_vec(&entry).map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn passkey_kek(
    password: Vec<u8>,
    secret: Vec<u8>,
    prf: Vec<u8>,
    salt: &[u8],
    ops: u32,
    mem: u32,
) -> Result<Vec<u8>, JsError> {
    let password = Zeroizing::new(password);
    let secret = Zeroizing::new(secret);
    let prf = Zeroizing::new(prf);
    let text = std::str::from_utf8(&password).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    let secret = Zeroizing::new(fixed(&secret)?);
    let prf = Zeroizing::new(fixed(&prf)?);
    derive_kek(text, &secret, &prf, &fixed(salt)?, &Kdf { ops, mem })
        .map(|key| key.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn pin_kek(
    pin: Vec<u8>,
    factor: Vec<u8>,
    salt: &[u8],
    ops: u32,
    mem: u32,
) -> Result<Vec<u8>, JsError> {
    let pin = Zeroizing::new(pin);
    let factor = Zeroizing::new(factor);
    let text = std::str::from_utf8(&pin).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    let factor = Zeroizing::new(fixed(&factor)?);
    derive_pin(text, &factor, &fixed(salt)?, &Kdf { ops, mem })
        .map(|key| key.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn recovery_kek(code: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let code = Zeroizing::new(code);
    let code = Zeroizing::new(fixed::<32>(&code)?);
    Ok(domain_key(b"tracker/recovery/v1", &*code).to_vec())
}

#[wasm_bindgen]
pub fn compare_sync_versions(left: &str, right: &str) -> Result<String, JsError> {
    let parse =
        |value| serde_json::from_str(value).map_err(|_| js_error(VaultError::InvalidEncoding));
    rules::compare_versions(&parse(left)?, &parse(right)?)
        .map(str::to_owned)
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn merge_sync_versions(left: &str, right: &str) -> Result<String, JsError> {
    let parse =
        |value| serde_json::from_str(value).map_err(|_| js_error(VaultError::InvalidEncoding));
    let combined = rules::merge_versions(parse(left)?, parse(right)?).map_err(js_error)?;
    serde_json::to_string(&combined).map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn plan_android_alarms(alerts: &str, protected: Vec<u32>, now: f64) -> Result<String, JsError> {
    let alerts: Vec<rules::AlarmInput> =
        serde_json::from_str(alerts).map_err(|_| js_error(VaultError::InvalidEncoding))?;
    let plan = rules::plan_alarms(&alerts, &protected.into_iter().collect(), now as i64);
    serde_json::to_string(&plan).map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn reminder_id(key: &str) -> u32 {
    rules::alarm_id(key)
}

#[wasm_bindgen]
pub fn parse_model_reply(input: Vec<u8>) -> Option<String> {
    let input = Zeroizing::new(input);
    let start = input.iter().position(|&byte| byte == b'{')?;
    let end = input.iter().rposition(|&byte| byte == b'}')?;
    let value = serde_json::from_slice(input.get(start..end + 1)?).ok()?;
    let reply = rules::model_reply(&value)?;
    serde_json::to_string(&reply).ok()
}

#[wasm_bindgen]
pub fn encrypt_bytes(
    key: Vec<u8>,
    nonce: &[u8],
    bytes: Vec<u8>,
    ad: &[u8],
) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    let bytes = Zeroizing::new(bytes);
    encrypt(&Zeroizing::new(fixed(&key)?), &fixed(nonce)?, &bytes, ad).map_err(js_error)
}

#[wasm_bindgen]
pub fn decrypt_bytes(
    key: Vec<u8>,
    nonce: &[u8],
    bytes: &[u8],
    ad: &[u8],
) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    decrypt(&Zeroizing::new(fixed(&key)?), &fixed(nonce)?, bytes, ad)
        .map(|clear| clear.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn blake2b(length: u8, input: Vec<u8>, key: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    let input = Zeroizing::new(input);
    macro_rules! digest_size {
        ($size:ty) => {{
            if key.is_empty() {
                Ok(Blake2b::<$size>::digest(&*input).to_vec())
            } else {
                let mut mac = <Blake2bMac<$size> as MacKey>::new_from_slice(&key)
                    .map_err(|_| js_error(VaultError::InvalidEncoding))?;
                Update::update(&mut mac, &input);
                Ok(mac.finalize_fixed().to_vec())
            }
        }};
    }
    match length {
        12 => digest_size!(U12),
        16 => digest_size!(U16),
        32 => digest_size!(U32),
        _ => Err(js_error(VaultError::InvalidEncoding)),
    }
}

#[wasm_bindgen]
pub fn auth_tag(key: Vec<u8>, bytes: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let key = Zeroizing::new(key);
    let bytes = Zeroizing::new(bytes);
    let mut mac = <Hmac<Sha512> as KeyInit>::new_from_slice(&fixed::<32>(&key)?)
        .map_err(|_| js_error(VaultError::InvalidEncoding))?;
    Mac::update(&mut mac, &bytes);
    Ok(mac.finalize().into_bytes()[..32].to_vec())
}

#[wasm_bindgen]
pub fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    bool::from(left.ct_eq(right))
}

#[wasm_bindgen]
pub fn encode_base64(bytes: &[u8], url_safe: bool) -> String {
    if url_safe {
        URL_SAFE_NO_PAD.encode(bytes)
    } else {
        STANDARD.encode(bytes)
    }
}

#[wasm_bindgen]
pub fn decode_base64(text: &str, url_safe: bool) -> Result<Vec<u8>, JsError> {
    (if url_safe {
        URL_SAFE_NO_PAD.decode(text)
    } else {
        STANDARD.decode(text)
    })
    .map_err(|_| js_error(VaultError::InvalidEncoding))
}

#[wasm_bindgen]
pub fn random_bytes(len: usize) -> Result<Vec<u8>, JsError> {
    let mut out = vec![0; len];
    getrandom::fill(&mut out).map_err(|_| js_error(VaultError::Randomness))?;
    Ok(out)
}

#[wasm_bindgen]
pub fn random_uniform(limit: u32) -> Result<u32, JsError> {
    if limit < 2 {
        return Ok(0);
    }
    let minimum = limit.wrapping_neg() % limit;
    loop {
        let mut bytes = [0; 4];
        getrandom::fill(&mut bytes).map_err(|_| js_error(VaultError::Randomness))?;
        let value = u32::from_le_bytes(bytes);
        if value >= minimum {
            return Ok(value % limit);
        }
    }
}

#[wasm_bindgen]
pub struct Sha256Stream(Option<Sha256>);

#[wasm_bindgen]
impl Sha256Stream {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Some(Sha256::new()))
    }

    pub fn update(&mut self, data: &[u8]) -> Result<(), JsError> {
        let digest = self
            .0
            .as_mut()
            .ok_or_else(|| JsError::new("Checksum was already finalized"))?;
        Digest::update(digest, data);
        Ok(())
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, JsError> {
        let digest = self
            .0
            .take()
            .ok_or_else(|| JsError::new("Checksum was already finalized"))?;
        Ok(digest.finalize().to_vec())
    }
}

#[wasm_bindgen]
pub fn reminder_push_key(data_key: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let data_key = Zeroizing::new(data_key);
    Ok(push::push_key(&Zeroizing::new(fixed(&data_key)?)).to_vec())
}

/// Seals a reminder for the paired phone. Returns JSON `{ nonce, ciphertext }` (base64url).
#[wasm_bindgen]
pub fn seal_reminder_push(key: Vec<u8>, plaintext: Vec<u8>) -> Result<String, JsError> {
    let key = Zeroizing::new(key);
    let plaintext = Zeroizing::new(plaintext);
    let sealed = push::seal(&Zeroizing::new(fixed(&key)?), &plaintext).map_err(js_error)?;
    serde_json::to_string(&sealed).map_err(|_| js_error(VaultError::InvalidEncoding))
}

/// Reads a Firebase google-services.json and returns JSON `{ appId, apiKey, projectId, senderId }`.
#[wasm_bindgen]
pub fn parse_google_services(text: &str, package: &str) -> Result<String, JsError> {
    let app = push::parse_google_services(text, package)
        .map_err(|error| JsError::new(&error.to_string()))?;
    serde_json::to_string(&app).map_err(|_| js_error(VaultError::InvalidEncoding))
}

// Post-quantum hybrid (see pq.rs). Seeds come in as bytes and are wiped here after use.

#[wasm_bindgen]
pub fn pq_inbox_public(seed: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let seed = Zeroizing::new(fixed::<32>(&Zeroizing::new(seed))?);
    pq::inbox_public(&seed).map_err(js_error)
}

#[wasm_bindgen]
pub fn pq_inbox_seal(public: &[u8], plaintext: Vec<u8>, purpose: &str) -> Result<Vec<u8>, JsError> {
    let plaintext = Zeroizing::new(plaintext);
    pq::inbox_seal(public, &plaintext, purpose).map_err(js_error)
}

#[wasm_bindgen]
pub fn pq_inbox_open(seed: Vec<u8>, wire: &[u8], purpose: &str) -> Result<Vec<u8>, JsError> {
    let seed = Zeroizing::new(fixed::<32>(&Zeroizing::new(seed))?);
    pq::inbox_open(&seed, wire, purpose)
        .map(|clear| clear.to_vec())
        .map_err(js_error)
}

#[wasm_bindgen]
pub fn pq_sign_public(seed: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let seed = Zeroizing::new(fixed::<32>(&Zeroizing::new(seed))?);
    Ok(pq::sign_public(&seed))
}

#[wasm_bindgen]
pub fn pq_sign(seed: Vec<u8>, purpose: &str, message: &[u8]) -> Result<Vec<u8>, JsError> {
    let seed = Zeroizing::new(fixed::<32>(&Zeroizing::new(seed))?);
    pq::hybrid_sign(&seed, purpose, message).map_err(js_error)
}

#[wasm_bindgen]
pub fn pq_verify(public: &[u8], purpose: &str, message: &[u8], signature: &[u8]) -> bool {
    pq::hybrid_verify(public, purpose, message, signature)
}
