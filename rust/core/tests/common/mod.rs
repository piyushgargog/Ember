#![allow(dead_code)]
use std::{collections::BTreeMap, sync::Mutex};

use ember_core::{
    Error, Record, Result, Vault,
    sqlite::SqliteStore,
    sync::{Remote, RemoteFile},
};
use ember_vault::DataKey;
use serde_json::{Value, json};
use zeroize::Zeroizing;

pub fn object(value: Value) -> Record {
    let Value::Object(record) = value else {
        panic!("not an object")
    };
    record
}

pub fn task(id: &str, title: &str) -> Record {
    object(
        json!({ "id": id, "type": "task", "title": title, "done": false, "remind": false, "repeat": "none",
        "priority": "normal", "createdAt": 1, "updatedAt": 1 }),
    )
}

/// A header made for tests: only the parts sync looks at are real.
pub fn header(name: &str) -> Value {
    json!({ "v": 1, "salt": "salt", "kdf": { "ops": 1, "mem": 1048576 }, "passkeys": [], "recovery": { "n": "", "c": name },
        "createdAt": 1, "fromTheFuture": { "kept": true } })
}

pub fn device(header: &Value, key: &DataKey) -> Vault {
    let mut vault = Vault::new(Box::new(SqliteStore::in_memory().unwrap())).unwrap();
    vault.join(header).unwrap();
    vault.unlock(key.clone()).unwrap();
    vault
}

pub fn key(byte: u8) -> DataKey {
    Zeroizing::new([byte; 32])
}

/// The whole visible content of a vault: live records, without the edit times that differ by a millisecond.
pub fn titles(vault: &Vault) -> BTreeMap<String, String> {
    let records = vault.records().unwrap();
    records
        .iter()
        .map(|(id, record)| {
            (
                id.clone(),
                record["title"].as_str().unwrap_or("").to_owned(),
            )
        })
        .collect()
}

/// A sync place in memory.
#[derive(Default)]
pub struct Place(pub Mutex<PlaceState>);

#[derive(Default)]
pub struct PlaceState {
    pub files: BTreeMap<String, (String, String, u64)>,
    pub rev: u64,
    /// Store the next upload, then lose the reply.
    pub lose_reply: bool,
    pub offline: bool,
}

impl Place {
    pub fn put(&self, id: &str, name: &str, body: &str) {
        let mut state = self.0.lock().unwrap();
        state.rev += 1;
        let rev = state.rev;
        state
            .files
            .insert(id.into(), (name.into(), body.into(), rev));
    }

    pub fn names(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .files
            .values()
            .map(|file| file.0.clone())
            .collect()
    }

    pub fn time(rev: u64) -> String {
        format!("2026-12-23T10:{:02}:{:02}.000Z", rev / 60, rev % 60)
    }
}

impl Remote for Place {
    fn account(&self) -> String {
        "https://ember.test".into()
    }
    fn list(&self) -> Result<Vec<RemoteFile>> {
        let state = self.0.lock().unwrap();
        if state.offline {
            return Err(Error::Network("offline".into()));
        }
        let file = |(id, (name, _, rev)): (&String, &(String, String, u64))| RemoteFile {
            id: id.clone(),
            name: name.clone(),
            modified_time: Self::time(*rev),
            rev: Some(rev.to_string()),
        };
        Ok(state.files.iter().map(file).collect())
    }
    fn download(&self, id: &str) -> Result<String> {
        let state = self.0.lock().unwrap();
        state
            .files
            .get(id)
            .map(|file| file.1.clone())
            .ok_or_else(|| Error::Network("missing".into()))
    }
    fn upload(&self, id: &str, name: &str, body: &str, create: bool) -> Result<()> {
        if create && self.0.lock().unwrap().files.contains_key(id) {
            return Err(Error::Server {
                status: 412,
                message: "exists".into(),
            });
        }
        self.put(id, name, body);
        let mut state = self.0.lock().unwrap();
        if std::mem::take(&mut state.lose_reply) {
            return Err(Error::Network("reply lost".into()));
        }
        Ok(())
    }
    fn remove(&self, id: &str) -> Result<()> {
        self.0.lock().unwrap().files.remove(id);
        Ok(())
    }
}
