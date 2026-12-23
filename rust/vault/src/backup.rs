use blake2::Blake2bMac;
use blake2::digest::{FixedOutput, KeyInit, Update, consts::U32};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha512;
use zeroize::{Zeroize, Zeroizing};

use crate::{DataKey, Header, Sealed, VaultError, decode_fixed, open, recover};

#[derive(Deserialize, Zeroize)]
#[zeroize(drop)]
pub struct BackupRecord {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default, rename = "deletedAt")]
    deleted_at: Option<u64>,
    #[serde(default)]
    purged: bool,
}

#[derive(Deserialize)]
struct Row {
    id: String,
    #[serde(rename = "box")]
    box_: Sealed,
}

pub fn decode_secret_key(code: &str) -> Result<Zeroizing<[u8; 20]>, VaultError> {
    decode_code(code, "SK")
}

pub fn decode_recovery_code(code: &str) -> Result<Zeroizing<[u8; 32]>, VaultError> {
    decode_code(code, "RC")
}

fn decode_code<const N: usize>(code: &str, prefix: &str) -> Result<Zeroizing<[u8; N]>, VaultError> {
    const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let upper = Zeroizing::new(code.trim().to_ascii_uppercase());
    let clean = upper.strip_prefix(prefix).unwrap_or(&upper);
    let mut bytes = Zeroizing::new([0; N]);
    let mut bits = 0;
    let mut acc = 0u16;
    let mut index = 0;
    let mut count = 0;
    for ch in clean
        .bytes()
        .filter(|ch| !ch.is_ascii_whitespace() && *ch != b'-')
    {
        let ch = match ch {
            b'O' => b'0',
            b'I' | b'L' => b'1',
            _ => ch,
        };
        let value = ALPHABET
            .iter()
            .position(|letter| *letter == ch)
            .ok_or(VaultError::InvalidEncoding)?;
        count += 1;
        acc = (acc << 5) | value as u16;
        bits += 5;
        if bits >= 8 {
            if index == bytes.len() {
                return Err(VaultError::InvalidEncoding);
            }
            bits -= 8;
            bytes[index] = (acc >> bits) as u8;
            index += 1;
        }
    }
    if index != bytes.len() || count != (N * 8).div_ceil(5) || acc & ((1 << bits) - 1) != 0 {
        return Err(VaultError::InvalidEncoding);
    }
    Ok(bytes)
}

fn authenticate(data: &Value, key: &DataKey) -> Result<(), VaultError> {
    let mut signed = json!({
        "exportedAt": data["exportedAt"],
        "header": data["header"],
    });
    if let Some(settings) = data.get("settings") {
        signed["settings"] = settings.clone();
    }
    signed["records"] = data["records"].clone();
    signed["files"] = data["files"].clone();
    let mut derive = <Blake2bMac<U32> as KeyInit>::new_from_slice(&**key)
        .map_err(|_| VaultError::Authentication)?;
    Update::update(&mut derive, b"ember/backup/v2");
    let subkey = Zeroizing::new(<[u8; 32]>::from(derive.finalize_fixed()));
    let bytes = serde_json::to_vec(&signed).map_err(|_| VaultError::InvalidEncoding)?;
    let mut mac = <Hmac<Sha512> as KeyInit>::new_from_slice(&*subkey)
        .map_err(|_| VaultError::Authentication)?;
    Mac::update(&mut mac, &bytes);
    let tag: [u8; 32] = decode_fixed(data["auth"].as_str().ok_or(VaultError::InvalidHeader)?)?;
    mac.verify_truncated_left(&tag)
        .map_err(|_| VaultError::Authentication)
}

/// Open the visible records from a backup locally. This read-only path never merges legacy metadata.
pub fn read_backup(bytes: &[u8], recovery_code: &str) -> Result<Vec<BackupRecord>, VaultError> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| VaultError::InvalidEncoding)?;
    let header: Header =
        serde_json::from_value(data["header"].clone()).map_err(|_| VaultError::InvalidHeader)?;
    let code = decode_code(recovery_code, "RC")?;
    let key = recover(&header, &code)?;
    match data["format"].as_str() {
        Some("ember-backup-v2") => authenticate(&data, &key)?,
        Some("tracker-backup-v1") => {}
        _ => return Err(VaultError::InvalidHeader),
    }
    let rows = data["records"]
        .as_array()
        .ok_or(VaultError::InvalidHeader)?;
    read_records(rows, &key)
}

/// Read existing encrypted records using an already authenticated vault key.
pub fn read_records(rows: &[Value], key: &DataKey) -> Result<Vec<BackupRecord>, VaultError> {
    let mut records = Vec::with_capacity(rows.len());
    for value in rows {
        let row = Row::deserialize(value).map_err(|_| VaultError::InvalidHeader)?;
        let clear = open(key, &row.box_, &format!("rec/{}", row.id))?;
        let record: BackupRecord =
            serde_json::from_slice(&clear).map_err(|_| VaultError::InvalidEncoding)?;
        if record.id != row.id {
            return Err(VaultError::Authentication);
        }
        if !record.purged && record.deleted_at.is_none() {
            records.push(record);
        }
    }
    Ok(records)
}
