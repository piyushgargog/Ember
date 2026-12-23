//! Where the encrypted rows live. The rows are the ones in `app/src/db/db.ts`.
use std::collections::BTreeMap;

use ember_vault::Sealed;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::Result;

/// Version vector: device id -> number of edits that device made to this record.
pub type Versions = Map<String, Value>;

/// Encrypted record row. Only the id, the time and the version vector are readable.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncRow {
    pub id: String,
    #[serde(rename = "box")]
    pub sealed: Sealed,
    #[serde(deserialize_with = "millis")]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vv: Option<Versions>,
}

impl EncRow {
    /// How many edits `device` made to this record.
    pub fn edits_by(&self, device: &str) -> u64 {
        self.vv
            .as_ref()
            .and_then(|vv| vv.get(device))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }
}

/// Encrypted attachment (photo, PDF, voice note).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncFile {
    pub id: String,
    #[serde(rename = "box")]
    pub sealed: Sealed,
    #[serde(deserialize_with = "millis")]
    pub updated_at: i64,
}

/// JavaScript has one number type, so a whole number may arrive as `5.0`.
fn millis<'de, D: Deserializer<'de>>(input: D) -> std::result::Result<i64, D::Error> {
    let number = serde_json::Number::deserialize(input)?;
    number
        .as_i64()
        .or_else(|| number.as_f64().map(|value| value as i64))
        .ok_or_else(|| serde::de::Error::custom("not a time"))
}

/// Everything one step changes. A store saves all of it or none of it.
#[derive(Default)]
pub struct Changes {
    pub rows: Vec<EncRow>,
    pub files: Vec<EncFile>,
    pub dropped_files: Vec<String>,
    /// `None` deletes the key.
    pub meta: Vec<(String, Option<Value>)>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
            && self.files.is_empty()
            && self.dropped_files.is_empty()
            && self.meta.is_empty()
    }

    pub fn set_meta(&mut self, key: &str, value: Value) {
        self.meta.push((key.into(), Some(value)));
    }

    pub fn delete_meta(&mut self, key: &str) {
        self.meta.push((key.into(), None));
    }
}

pub trait Store: Send {
    fn meta(&self, key: &str) -> Result<Option<Value>>;
    fn row(&self, id: &str) -> Result<Option<EncRow>>;
    fn rows(&self) -> Result<Vec<EncRow>>;
    fn has_file(&self, id: &str) -> Result<bool>;
    fn file(&self, id: &str) -> Result<Option<EncFile>>;
    /// Files saved at or after `since`.
    fn files_since(&self, since: i64) -> Result<Vec<EncFile>>;
    fn apply(&mut self, changes: &Changes) -> Result<()>;
}

/// For tests, and for a platform that keeps its own copy on disk.
#[derive(Default)]
pub struct MemoryStore {
    rows: BTreeMap<String, EncRow>,
    files: BTreeMap<String, EncFile>,
    meta: BTreeMap<String, Value>,
}

impl Store for MemoryStore {
    fn meta(&self, key: &str) -> Result<Option<Value>> {
        Ok(self.meta.get(key).cloned())
    }
    fn row(&self, id: &str) -> Result<Option<EncRow>> {
        Ok(self.rows.get(id).cloned())
    }
    fn rows(&self) -> Result<Vec<EncRow>> {
        Ok(self.rows.values().cloned().collect())
    }
    fn has_file(&self, id: &str) -> Result<bool> {
        Ok(self.files.contains_key(id))
    }
    fn file(&self, id: &str) -> Result<Option<EncFile>> {
        Ok(self.files.get(id).cloned())
    }
    fn files_since(&self, since: i64) -> Result<Vec<EncFile>> {
        Ok(self
            .files
            .values()
            .filter(|file| file.updated_at >= since)
            .cloned()
            .collect())
    }
    fn apply(&mut self, changes: &Changes) -> Result<()> {
        for row in &changes.rows {
            self.rows.insert(row.id.clone(), row.clone());
        }
        for file in &changes.files {
            self.files.insert(file.id.clone(), file.clone());
        }
        for id in &changes.dropped_files {
            self.files.remove(id);
        }
        for (key, value) in &changes.meta {
            match value {
                Some(value) => self.meta.insert(key.clone(), value.clone()),
                None => self.meta.remove(key),
            };
        }
        Ok(())
    }
}
