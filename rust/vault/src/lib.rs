//! Byte-compatible readers and writers for the existing Ember vault format.
#![forbid(unsafe_code)]

pub mod backup;
pub mod drive;
pub mod pq;
pub mod push;
pub mod rules;
pub mod space;
#[cfg(all(feature = "client-wasm", target_arch = "wasm32"))]
mod wasm;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine, engine::general_purpose::STANDARD};
use blake2::{
    Blake2b, Blake2bMac,
    digest::{Digest, FixedOutput, KeyInit as MacKey, Update, consts::U32},
};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub type DataKey = Zeroizing<[u8; 32]>;

#[derive(Debug, PartialEq, Eq)]
pub enum VaultError {
    InvalidEncoding,
    InvalidHeader,
    UnsupportedKdf,
    UnregisteredPasskey,
    Authentication,
    Randomness,
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidEncoding => "Invalid vault encoding",
            Self::InvalidHeader => "Invalid vault header",
            Self::UnsupportedKdf => "Unsupported vault key derivation parameters",
            Self::UnregisteredPasskey => "This passkey is not registered",
            Self::Authentication => "Vault authentication failed",
            Self::Randomness => "Secure randomness is unavailable",
        })
    }
}

impl std::error::Error for VaultError {}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Sealed {
    pub n: String,
    pub c: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Kdf {
    pub ops: u32,
    pub mem: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Passkey {
    pub cred_id: String,
    pub prf_salt: String,
    pub label: String,
    pub wrapped: Sealed,
    pub added_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub v: u8,
    pub salt: String,
    pub kdf: Kdf,
    pub passkeys: Vec<Passkey>,
    pub recovery: Sealed,
    pub created_at: u64,
}

fn decode_fixed<const N: usize>(value: &str) -> Result<[u8; N], VaultError> {
    STANDARD
        .decode(value)
        .map_err(|_| VaultError::InvalidEncoding)?
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)
}

fn domain_key(domain: &[u8], value: &[u8]) -> DataKey {
    let context = Blake2b::<U32>::digest(domain);
    let mut mac =
        <Blake2bMac<U32> as MacKey>::new_from_slice(&context).expect("valid BLAKE2b key size");
    mac.update(value);
    Zeroizing::new(mac.finalize_fixed().into())
}

fn password_hash(password: &str, salt: &[u8; 16], kdf: &Kdf) -> Result<DataKey, VaultError> {
    if !(1..=6).contains(&kdf.ops) || !(1024 * 1024..=256 * 1024 * 1024).contains(&kdf.mem) {
        return Err(VaultError::UnsupportedKdf);
    }
    let params = Params::new(kdf.mem / 1024, kdf.ops, 1, Some(32))
        .map_err(|_| VaultError::UnsupportedKdf)?;
    let mut output = Zeroizing::new([0; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *output)
        .map_err(|_| VaultError::Authentication)?;
    Ok(output)
}

pub fn open(
    key: &DataKey,
    sealed: &Sealed,
    associated_data: &str,
) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    let nonce = decode_fixed::<24>(&sealed.n)?;
    let ciphertext = STANDARD
        .decode(&sealed.c)
        .map_err(|_| VaultError::InvalidEncoding)?;
    decrypt(key, &nonce, &ciphertext, associated_data.as_bytes())
}

pub fn seal(key: &DataKey, plaintext: &[u8], associated_data: &str) -> Result<Sealed, VaultError> {
    let mut nonce = [0; 24];
    getrandom::fill(&mut nonce).map_err(|_| VaultError::Randomness)?;
    let ciphertext = encrypt(key, &nonce, plaintext, associated_data.as_bytes())?;
    Ok(Sealed {
        n: STANDARD.encode(nonce),
        c: STANDARD.encode(ciphertext),
    })
}

fn encrypt(
    key: &DataKey,
    nonce: &[u8; 24],
    bytes: &[u8],
    ad: &[u8],
) -> Result<Vec<u8>, VaultError> {
    XChaCha20Poly1305::new((&**key).into())
        .encrypt(
            &XNonce::from(*nonce),
            Payload {
                msg: bytes,
                aad: ad,
            },
        )
        .map_err(|_| VaultError::Authentication)
}

fn decrypt(
    key: &DataKey,
    nonce: &[u8; 24],
    bytes: &[u8],
    ad: &[u8],
) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    XChaCha20Poly1305::new((&**key).into())
        .decrypt(
            &XNonce::from(*nonce),
            Payload {
                msg: bytes,
                aad: ad,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| VaultError::Authentication)
}

fn open_data_key(
    key: &DataKey,
    sealed: &Sealed,
    associated_data: &str,
) -> Result<DataKey, VaultError> {
    let bytes = open(key, sealed, associated_data)?;
    let value = bytes
        .as_slice()
        .try_into()
        .map_err(|_| VaultError::InvalidHeader)?;
    Ok(Zeroizing::new(value))
}

pub fn unlock(
    header: &Header,
    password: &str,
    secret_key: &[u8; 20],
    credential_id: &str,
    prf: &[u8; 32],
) -> Result<DataKey, VaultError> {
    if header.v != 1 {
        return Err(VaultError::InvalidHeader);
    }
    let entry = header
        .passkeys
        .iter()
        .find(|entry| entry.cred_id == credential_id)
        .ok_or(VaultError::UnregisteredPasskey)?;
    let kek = derive_kek(
        password,
        secret_key,
        prf,
        &decode_fixed(&header.salt)?,
        &header.kdf,
    )?;
    open_data_key(&kek, &entry.wrapped, &format!("dk/{credential_id}"))
}

fn derive_kek(
    password: &str,
    secret_key: &[u8; 20],
    prf: &[u8; 32],
    salt: &[u8; 16],
    params: &Kdf,
) -> Result<DataKey, VaultError> {
    let password = password_hash(password, salt, params)?;
    let mut factors = Zeroizing::new([0; 84]);
    factors[..32].copy_from_slice(&*password);
    factors[32..52].copy_from_slice(secret_key);
    factors[52..].copy_from_slice(prf);
    Ok(domain_key(b"tracker/kek/v1", &*factors))
}

/// Key that wraps the data key for the device-local PIN unlock.
pub fn derive_pin(
    pin: &str,
    factor: &[u8; 32],
    salt: &[u8; 16],
    params: &Kdf,
) -> Result<DataKey, VaultError> {
    let hashed = password_hash(pin, salt, params)?;
    let mut mix = Zeroizing::new([0; 64]);
    mix[..32].copy_from_slice(&*hashed);
    mix[32..].copy_from_slice(factor);
    Ok(domain_key(b"tracker/pin/v1", &*mix))
}

pub fn recover(header: &Header, recovery_code: &[u8; 32]) -> Result<DataKey, VaultError> {
    if header.v != 1 {
        return Err(VaultError::InvalidHeader);
    }
    let kek = domain_key(b"tracker/recovery/v1", recovery_code);
    open_data_key(&kek, &header.recovery, "dk/recovery")
}
