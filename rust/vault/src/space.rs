use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::{DataKey, Kdf, Sealed, VaultError, domain_key, open, password_hash, seal};

#[derive(Deserialize, Serialize, Zeroize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Password,
    Variable,
    Secret,
}

#[derive(Deserialize, Serialize, Zeroize)]
#[serde(deny_unknown_fields)]
#[zeroize(drop)]
pub struct Entry {
    pub kind: EntryKind,
    pub name: String,
    pub value: String,
}

pub fn unlock(vault: &DataKey, passphrase: &str) -> Result<DataKey, VaultError> {
    if passphrase.trim().chars().count() < 16 || passphrase.len() > 1024 {
        return Err(VaultError::InvalidEncoding);
    }
    let salt = domain_key(b"ember/secure-space/salt/v1", &**vault);
    let stretched = password_hash(
        passphrase,
        salt[..16].try_into().expect("16-byte salt"),
        &Kdf {
            ops: 3,
            mem: 64 * 1024 * 1024,
        },
    )?;
    let mut factors = Zeroizing::new([0; 64]);
    factors[..32].copy_from_slice(&*stretched);
    factors[32..].copy_from_slice(&**vault);
    Ok(domain_key(b"ember/secure-space/key/v1", &*factors))
}

fn entry_context(id: &str) -> Result<String, VaultError> {
    if id.len() != 24 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(VaultError::InvalidEncoding);
    }
    Ok(format!("ember/secure-space/entry/v1/{id}"))
}

impl Entry {
    fn validate(&self) -> Result<(), VaultError> {
        if self.name.trim().is_empty()
            || self.name.chars().count() > 256
            || self.value.is_empty()
            || self.value.len() > 32768
        {
            return Err(VaultError::InvalidEncoding);
        }
        Ok(())
    }
}

pub fn seal_entry(key: &DataKey, id: &str, entry: &Entry) -> Result<Sealed, VaultError> {
    entry.validate()?;
    let bytes = Zeroizing::new(serde_json::to_vec(entry).map_err(|_| VaultError::InvalidEncoding)?);
    seal(key, &bytes, &entry_context(id)?)
}

pub fn open_entry(key: &DataKey, id: &str, sealed: &Sealed) -> Result<Entry, VaultError> {
    let bytes = open(key, sealed, &entry_context(id)?)?;
    let entry: Entry = serde_json::from_slice(&bytes).map_err(|_| VaultError::InvalidEncoding)?;
    entry.validate()?;
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compartment_key_and_entry_identity_are_required() {
        let vault = Zeroizing::new([1; 32]);
        let key = unlock(&vault, "correct synthetic space phrase").unwrap();
        let wrong = unlock(&vault, "a different synthetic phrase").unwrap();
        let id = "0123456789abcdef01234567";
        let entry = Entry {
            kind: EntryKind::Variable,
            name: "DEMO_KEY".into(),
            value: "first\nsecond".into(),
        };
        let sealed = seal_entry(&key, id, &entry).unwrap();
        assert_eq!(open_entry(&key, id, &sealed).unwrap().value, entry.value);
        assert!(open_entry(&vault, id, &sealed).is_err());
        assert!(open_entry(&wrong, id, &sealed).is_err());
        assert!(open_entry(&key, "0123456789abcdef01234568", &sealed).is_err());
        assert!(unlock(&vault, "short").is_err());
    }
}
