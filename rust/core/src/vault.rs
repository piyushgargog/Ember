//! The open vault: records in memory, every change sealed before it is saved (`app/src/store/vault.ts`).
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use ember_vault::DataKey;
use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

use crate::{
    Changes, EncFile, EncRow, Error, Result, Store, crypto, header, json,
    merge::{self, row_purpose},
    now_ms,
    store::Versions,
};

/// A record as JSON (`app/src/types.ts`). Unknown fields are kept and written back.
pub type Record = Map<String, Value>;
/// The vault as the screens, the sync and the reminders share it.
pub type SharedVault = Arc<Mutex<Vault>>;

const TRASH_DAYS: i64 = 30;
const DAY: i64 = 86_400_000;

pub struct Vault {
    store: Box<dyn Store>,
    device: String,
    open: Option<Open>,
}

struct Open {
    key: DataKey,
    records: BTreeMap<String, Arc<Record>>,
    settings: Record,
    unreadable: usize,
}

/// What a merge brought in.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Merged {
    pub changed: usize,
    pub conflicts: usize,
    /// Records this device did not have before.
    pub new_records: Vec<String>,
}

/// Puts back every record one action touched.
#[derive(Clone)]
pub struct Undo(Vec<(String, Option<Arc<Record>>, i64)>);

fn time(record: &Record, field: &str) -> Option<i64> {
    let value = record.get(field)?;
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|value| value as i64))
}

fn updated_at(record: &Record) -> i64 {
    time(record, "updatedAt").unwrap_or(0)
}

fn attachments(record: &Record) -> Vec<String> {
    let list = record.get("attachments").and_then(Value::as_array);
    list.into_iter()
        .flatten()
        .filter_map(|file| file["id"].as_str().map(str::to_owned))
        .collect()
}

impl Vault {
    pub fn new(mut store: Box<dyn Store>) -> Result<Self> {
        let device = match store.meta("deviceId")? {
            Some(Value::String(id)) => id,
            _ => {
                let id = crypto::random_id::<12>()?;
                let mut changes = Changes::default();
                changes.set_meta("deviceId", id.clone().into());
                store.apply(&changes)?;
                id
            }
        };
        Ok(Self {
            store,
            device,
            open: None,
        })
    }

    pub fn shared(self) -> SharedVault {
        Arc::new(Mutex::new(self))
    }

    /// This install's id in version vectors.
    pub fn device(&self) -> &str {
        &self.device
    }

    pub fn store(&self) -> &dyn Store {
        &*self.store
    }

    pub(crate) fn apply(&mut self, changes: &Changes) -> Result<()> {
        self.store.apply(changes)
    }

    pub fn header(&self) -> Result<Option<Value>> {
        self.store.meta("header")
    }

    /// Joins an existing vault on a fresh computer. `header` must be the one `key` was opened from.
    pub fn join(&mut self, header: &Value) -> Result<()> {
        match self.header()? {
            Some(have) if header::vault_id(&have) != header::vault_id(header) => {
                Err(Error::OtherVault)
            }
            Some(_) => Ok(()),
            None if !header::is_header(header) => Err(Error::invalid("Invalid vault header")),
            None => {
                let mut changes = Changes::default();
                changes.set_meta("header", header.clone());
                self.store.apply(&changes)
            }
        }
    }

    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }

    fn opened(&self) -> Result<&Open> {
        self.open.as_ref().ok_or(Error::Locked)
    }

    /// A copy of the vault key, wiped when it is dropped. Keep it only for one step.
    pub fn key(&self) -> Result<DataKey> {
        Ok(self.opened()?.key.clone())
    }

    pub fn unlock(&mut self, key: DataKey) -> Result<()> {
        self.open = None;
        let mut records = BTreeMap::new();
        let mut unreadable = 0;
        let mut expired = Vec::new();
        let now = now_ms();
        for row in self.store.rows()? {
            let Ok(record) = crypto::open_json::<Record>(&key, &row.sealed, &row_purpose(&row.id))
            else {
                unreadable += 1;
                continue;
            };
            if record.get("purged") == Some(&Value::Bool(true)) {
                continue;
            }
            if time(&record, "deletedAt")
                .is_some_and(|deleted| deleted > 0 && now - deleted > TRASH_DAYS * DAY)
            {
                expired.push((row.id, attachments(&record)));
                continue;
            }
            records.insert(row.id, Arc::new(record));
        }
        // Damaged settings must never lock the user out of their records.
        let settings = self
            .store
            .meta("settings")?
            .and_then(|sealed| serde_json::from_value(sealed).ok())
            .and_then(|sealed| crypto::open_json(&key, &sealed, "settings").ok())
            .unwrap_or_default();
        self.open = Some(Open {
            key,
            records,
            settings,
            unreadable,
        });
        for (id, files) in expired {
            self.write_tombstone(&id, files)?;
        }
        Ok(())
    }

    /// Forgets the key and every record.
    pub fn lock(&mut self) {
        self.open = None;
    }

    pub fn records(&self) -> Result<&BTreeMap<String, Arc<Record>>> {
        Ok(&self.opened()?.records)
    }

    /// Records of one type that are not in the trash.
    pub fn live<'a>(&'a self, kind: &'a str) -> Result<impl Iterator<Item = &'a Arc<Record>>> {
        Ok(self.records()?.values().filter(move |record| {
            record.get("type").and_then(Value::as_str) == Some(kind)
                && time(record, "deletedAt").unwrap_or(0) == 0
        }))
    }

    /// Rows on this computer that the key could not open.
    pub fn unreadable(&self) -> Result<usize> {
        Ok(self.opened()?.unreadable)
    }

    pub fn settings(&self) -> Result<&Record> {
        Ok(&self.opened()?.settings)
    }

    /// Changes settings; a `null` removes one.
    pub fn update_settings(&mut self, patch: Record) -> Result<()> {
        let open = self.opened()?;
        let mut settings = open.settings.clone();
        for (name, value) in patch {
            if value.is_null() {
                settings.shift_remove(&name);
            } else {
                settings.insert(name, value);
            }
        }
        let mut changes = Changes::default();
        changes.set_meta(
            "settings",
            json::value(&crypto::seal_json(&open.key, &settings, "settings")?)?,
        );
        self.store.apply(&changes)?;
        self.open.as_mut().ok_or(Error::Locked)?.settings = settings;
        Ok(())
    }

    /// Every write on this device adds one to its own counter in the record's version vector.
    fn write(
        &mut self,
        id: &str,
        record: &Record,
        dropped_files: Vec<String>,
        expected: Option<i64>,
    ) -> Result<()> {
        let key = &self.opened()?.key;
        let current = self.store.row(id)?;
        if expected
            .is_some_and(|expected| current.as_ref().map(|row| row.updated_at) != Some(expected))
        {
            return Err(Error::Changed);
        }
        let edits = current.as_ref().map_or(0, |row| row.edits_by(&self.device));
        let mut vv: Versions = current.and_then(|row| row.vv).unwrap_or_default();
        vv.insert(self.device.clone(), Value::from(edits + 1));
        let sealed = crypto::seal_json(key, record, &row_purpose(id))?;
        let row = EncRow {
            id: id.into(),
            sealed,
            updated_at: updated_at(record),
            vv: Some(vv),
        };
        self.store.apply(&Changes {
            rows: vec![row],
            dropped_files,
            ..Changes::default()
        })
    }

    /// Saves a new or edited record and returns it as saved.
    pub fn save(&mut self, record: Record) -> Result<Arc<Record>> {
        self.save_expecting(record, None)
    }

    /// Like `save`, but refuses if the record is no longer the one the caller read at `expected`.
    pub fn save_expecting(
        &mut self,
        mut record: Record,
        expected: Option<i64>,
    ) -> Result<Arc<Record>> {
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        let id = id
            .ok_or_else(|| Error::invalid("A record needs an id"))?
            .to_owned();
        let at = now_ms().max(updated_at(&record) + 1);
        record.insert("updatedAt".into(), at.into());
        self.write(&id, &record, Vec::new(), expected)?;
        let record = Arc::new(record);
        self.open
            .as_mut()
            .ok_or(Error::Locked)?
            .records
            .insert(id, record.clone());
        Ok(record)
    }

    fn edit(&mut self, id: &str, change: impl FnOnce(&mut Record)) -> Result<()> {
        let Some(record) = self.records()?.get(id) else {
            return Ok(());
        };
        let mut record = (**record).clone();
        change(&mut record);
        self.save(record).map(drop)
    }

    pub fn trash(&mut self, id: &str) -> Result<()> {
        self.edit(id, |record| {
            record.insert("deletedAt".into(), now_ms().into());
        })
    }

    pub fn restore(&mut self, id: &str) -> Result<()> {
        self.edit(id, |record| {
            record.shift_remove("deletedAt");
        })
    }

    /// Deletes for good. A sealed marker stays, so other devices delete it too instead of bringing it back.
    pub fn purge(&mut self, id: &str) -> Result<()> {
        let files = self
            .records()?
            .get(id)
            .map(|record| attachments(record))
            .unwrap_or_default();
        self.write_tombstone(id, files)?;
        self.open.as_mut().ok_or(Error::Locked)?.records.remove(id);
        Ok(())
    }

    fn write_tombstone(&mut self, id: &str, files: Vec<String>) -> Result<()> {
        let marker = json!({ "id": id, "purged": true, "updatedAt": now_ms() });
        let Value::Object(marker) = marker else {
            unreachable!()
        };
        self.write(id, &marker, files, None)
    }

    /// Merges rows and files from another device or a backup, with `meta` saved in the same step.
    pub fn merge(
        &mut self,
        rows: Vec<EncRow>,
        files: Vec<EncFile>,
        meta: Vec<(String, Option<Value>)>,
    ) -> Result<Merged> {
        let open = self.opened()?;
        let mut merge = merge::merge(&*self.store, &open.key, &self.device, rows, files)?;
        merge.changes.meta = meta;
        self.store.apply(&merge.changes)?;
        let open = self.open.as_mut().ok_or(Error::Locked)?;
        let mut new_records = Vec::new();
        for row in &merge.changes.rows {
            match crypto::open_json::<Record>(&open.key, &row.sealed, &row_purpose(&row.id)) {
                Ok(record) if record.get("purged") != Some(&Value::Bool(true)) => {
                    if open
                        .records
                        .insert(row.id.clone(), Arc::new(record))
                        .is_none()
                    {
                        new_records.push(row.id.clone());
                    }
                }
                Ok(_) => drop(open.records.remove(&row.id)),
                Err(_) => {
                    open.records.remove(&row.id);
                    open.unreadable += 1;
                }
            }
        }
        Ok(Merged {
            changed: merge.changed,
            conflicts: merge.conflicts,
            new_records,
        })
    }

    /// Runs one action and returns how to undo it. If the action fails halfway, what it did is undone at once.
    pub fn with_undo(&mut self, action: impl FnOnce(&mut Self) -> Result<()>) -> Result<Undo> {
        let before = self.records()?.clone();
        let done = action(self);
        let after = self.records()?;
        let touched = after
            .iter()
            .filter(|(id, record)| !before.get(*id).is_some_and(|old| Arc::ptr_eq(old, record)))
            .map(|(id, record)| (id.clone(), before.get(id).cloned(), updated_at(record)))
            .collect();
        let undo = Undo(touched);
        match done {
            Ok(()) => Ok(undo),
            Err(error) => {
                self.undo(undo)?;
                Err(error)
            }
        }
    }

    /// Refuses, with nothing touched, when one of the records was changed again since: a newer edit is never lost.
    pub fn undo(&mut self, undo: Undo) -> Result<()> {
        let records = self.records()?;
        if undo
            .0
            .iter()
            .any(|(id, _, at)| records.get(id).map(|record| updated_at(record)) != Some(*at))
        {
            return Err(Error::Changed);
        }
        for (id, old, at) in undo.0 {
            match old {
                Some(old) => {
                    let mut old = (*old).clone();
                    old.insert("updatedAt".into(), at.into()); // later than the edit it replaces
                    self.save(old)?;
                }
                None => self.trash(&id)?,
            }
        }
        Ok(())
    }

    /// Seals an attachment and returns its id.
    pub fn save_file(&mut self, bytes: &[u8]) -> Result<String> {
        let id = crypto::random_id::<12>()?;
        let sealed = ember_vault::seal(&self.opened()?.key, bytes, &format!("file/{id}"))?;
        let file = EncFile {
            id: id.clone(),
            sealed,
            updated_at: now_ms(),
        };
        self.store.apply(&Changes {
            files: vec![file],
            ..Changes::default()
        })?;
        Ok(id)
    }

    pub fn load_file(&self, id: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let key = &self.opened()?.key;
        let Some(file) = self.store.file(id)? else {
            return Ok(None);
        };
        Ok(Some(ember_vault::open(
            key,
            &file.sealed,
            &format!("file/{id}"),
        )?))
    }
}
