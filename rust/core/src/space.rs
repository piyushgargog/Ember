//! Secure Space: secrets behind a second passphrase (`app/src/lib/secureSpace.ts`). The passphrase can't be recovered.
use ember_vault::{DataKey, Sealed, space};
use serde_json::{Value, json};

pub use ember_vault::space::{Entry, EntryKind};

use crate::{Error, Record, Result, Vault, crypto, now_ms, today::text};

pub fn is_entry(record: &Record) -> bool {
    text(record, "type") == "vault"
        && record
            .get("secureSpace")
            .is_some_and(|space| space["v"] == 1)
}

/// Stretches the passphrase. Slow on purpose: call it away from the screen's thread.
pub fn key(vault: &DataKey, passphrase: &str) -> Result<DataKey> {
    space::unlock(vault, passphrase).map_err(|_| Error::invalid("Use at least 16 characters."))
}

pub fn read(key: &DataKey, record: &Record) -> Result<Entry> {
    let space = record.get("secureSpace").unwrap_or(&Value::Null);
    let damaged = || Error::invalid("This entry is damaged");
    let sealed: Sealed = serde_json::from_value(space["box"].clone()).map_err(|_| damaged())?;
    Ok(space::open_entry(
        key,
        space["entryId"].as_str().ok_or_else(damaged)?,
        &sealed,
    )?)
}

impl Vault {
    /// Whether Secure Space was ever used, counting entries in the trash.
    pub fn has_space(&self) -> Result<bool> {
        Ok(self.records()?.values().any(|record| is_entry(record)))
    }

    /// Refuses a key that opens none of the entries. With no entries yet, any key starts a new space.
    pub fn check_space(&self, key: &DataKey) -> Result<()> {
        let mut entries = self
            .records()?
            .values()
            .filter(|record| is_entry(record))
            .peekable();
        if entries.peek().is_none() || entries.any(|record| read(key, record).is_ok()) {
            return Ok(());
        }
        Err(Error::invalid(
            "Secure Space did not unlock. Check your passphrase.",
        ))
    }

    /// Saves an entry, or a new version of `previous`. The readable part of the record says nothing about it.
    pub fn save_space_entry(
        &mut self,
        key: &DataKey,
        entry: &Entry,
        previous: Option<&Record>,
    ) -> Result<()> {
        let new = crypto::random_id::<12>()?;
        let id = previous.map_or(new.as_str(), |previous| text(previous, "id"));
        let entry_id = previous
            .and_then(|previous| previous["secureSpace"]["entryId"].as_str())
            .unwrap_or(id);
        let sealed = space::seal_entry(key, entry_id, entry)
            .map_err(|_| Error::invalid("Add a name and a value (32 KB at most)."))?;
        let now = now_ms();
        let time = |field: &str| {
            previous
                .and_then(|previous| previous.get(field))
                .cloned()
                .unwrap_or_else(|| now.into())
        };
        let Value::Object(record) = json!({
            "id": id, "type": "vault", "kind": "other", "title": "Secure Space entry", "attachments": [], "secret": true,
            "createdAt": time("createdAt"), "updatedAt": time("updatedAt"),
            "secureSpace": { "v": 1, "entryId": entry_id, "box": sealed },
        }) else {
            unreachable!()
        };
        let expected = previous.and_then(|previous| previous["updatedAt"].as_i64());
        self.save_expecting(record, expected).map(drop)
    }
}
