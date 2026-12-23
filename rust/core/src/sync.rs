//! Two-way sync through sealed files, the same files the web and Android apps write (`app/src/sync/drive.ts`).
//!
//! Each device writes change batches (only the records it changed since its last push) and now and then a full
//! snapshot, after which its older batches are removed. The sync place sees random names and padded sizes only.
use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::{
    Changes, EncFile, EncRow, Error, Result, SharedVault, Vault, crypto,
    header::{self, vault_id},
    json, now_ms,
};

const SNAPSHOT_AFTER_BATCHES: usize = 20;
const SNAPSHOT_EVERY: i64 = 7 * 86_400_000;
const HEADER: &str = "ember-vault.json";
const LEGACY_HEADER: &str = "header.json";

const MINE: &str = "driveMine";
const SEEN: &str = "driveSeen";
const UNREADABLE: &str = "driveUnreadable";
const PENDING: &str = "drivePendingBatch";

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteFile {
    pub id: String,
    pub name: String,
    pub modified_time: String,
    #[serde(alias = "headRevisionId")]
    pub rev: Option<String>,
}

/// A place that holds sealed files: the user's own Ember server.
pub trait Remote: Send + Sync {
    /// Who the waiting uploads belong to, for example the server's address.
    fn account(&self) -> String;
    fn list(&self) -> Result<Vec<RemoteFile>>;
    fn download(&self, id: &str) -> Result<String>;
    /// `create`: fail if a file with this id exists already.
    fn upload(&self, id: &str, name: &str, body: &str, create: bool) -> Result<()>;
    fn remove(&self, id: &str) -> Result<()>;
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Snapshot,
    Batch,
}

#[derive(Serialize, Deserialize)]
struct Payload {
    kind: Kind,
    device: String,
    seq: u64,
    at: i64,
    rows: Vec<EncRow>,
    files: Vec<EncFile>,
    header: Value,
}

/// This device's own bookkeeping: file ids and counters, no content.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Mine {
    #[serde(skip_serializing_if = "Option::is_none")]
    snap_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snap_at: Option<i64>,
    batch_ids: Vec<String>,
    seq: u64,
    pushed: BTreeMap<String, u64>,
    files_pushed_at: i64,
}

/// A sealed upload, saved before it is sent, so a lost connection never loses or doubles it.
#[derive(Serialize, Deserialize)]
struct Pending {
    id: String,
    name: String,
    ciphertext: String,
    account: String,
    vault: String,
    mine: Mine,
    count: usize,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub pulled: usize,
    pub pushed: usize,
    pub conflicts: usize,
    /// Files in the sync place that this vault's key cannot open.
    pub unreadable: usize,
    /// Records this device did not have before.
    pub new_records: Vec<String>,
}

struct Found {
    file: RemoteFile,
    header: Value,
    tag: Option<String>,
}

fn read_header(remote: &dyn Remote, files: &[RemoteFile]) -> Result<Option<Found>> {
    let name = if files.iter().any(|file| file.name == HEADER) {
        HEADER
    } else {
        LEGACY_HEADER
    };
    let mut headers: Vec<_> = files.iter().filter(|file| file.name == name).collect();
    headers.sort_by(|a, b| b.modified_time.cmp(&a.modified_time));
    let mut active: Option<Found> = None;
    for file in headers {
        let (header, tag) = header::split_tag(json::parse(remote.download(&file.id)?.as_bytes())?);
        if !header::is_header(&header) {
            return Err(Error::invalid(
                "The synced Ember vault header could not be read",
            ));
        }
        match &active {
            Some(first) if vault_id(&first.header) != vault_id(&header) => {
                return Err(Error::OtherVault);
            }
            Some(_) => {}
            None => {
                active = Some(Found {
                    file: file.clone(),
                    header,
                    tag,
                })
            }
        }
    }
    Ok(active)
}

/// For a new device: the header of the vault in this sync place, to open with the Recovery Code.
pub fn fetch_header(remote: &dyn Remote) -> Result<Value> {
    let found = read_header(remote, &remote.list()?)?;
    found
        .map(|found| found.header)
        .ok_or_else(|| Error::invalid("No Ember vault on this server yet"))
}

fn stored<T: serde::de::DeserializeOwned + Default>(vault: &Vault, key: &str) -> Result<T> {
    let value = vault.store().meta(key)?;
    value.map_or_else(
        || Ok(T::default()),
        |value| {
            serde_json::from_value(value).map_err(|_| Error::Storage(format!("{key} is damaged")))
        },
    )
}

fn is_batch_name(name: &str) -> bool {
    name.strip_suffix(".bin").is_some_and(|id| {
        id.len() == 32
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

pub struct Syncer {
    vault: SharedVault,
    /// One sync at a time.
    gate: std::sync::Mutex<()>,
}

impl Syncer {
    pub fn new(vault: SharedVault) -> Self {
        Self {
            vault,
            gate: std::sync::Mutex::new(()),
        }
    }

    /// The vault is held only for short steps, never while the network is busy, so the screens stay quick.
    fn with<T>(&self, step: impl FnOnce(&mut Vault) -> Result<T>) -> Result<T> {
        let mut vault = self
            .vault
            .lock()
            .unwrap_or_else(|broken| broken.into_inner());
        if !vault.is_open() {
            return Err(Error::Locked);
        }
        step(&mut vault)
    }

    fn header(&self) -> Result<Value> {
        self.with(|vault| {
            vault
                .header()?
                .ok_or_else(|| Error::invalid("Open your Ember vault before syncing"))
        })
    }

    /// Applies other devices' new files, then pushes this device's changes.
    pub fn run(&self, remote: &dyn Remote) -> Result<Report> {
        self.sync(remote, true)
    }

    /// Takes over other devices' changes and writes nothing to the sync place.
    pub fn pull_only(&self, remote: &dyn Remote) -> Result<Report> {
        self.sync(remote, false)
    }

    fn sync(&self, remote: &dyn Remote, write: bool) -> Result<Report> {
        let _one = self
            .gate
            .lock()
            .unwrap_or_else(|broken| broken.into_inner());
        let mut report = Report::default();
        let local = self.header()?;
        let mut files = remote.list()?;
        let found = read_header(remote, &files)?;
        if found
            .as_ref()
            .is_some_and(|found| vault_id(&found.header) != vault_id(&local))
        {
            return Err(Error::OtherVault);
        }
        // A header without a valid tag is never merged; other devices' passkeys also arrive inside sealed batches.
        let trusted = match &found {
            Some(found) => self.with(|vault| {
                let trusted =
                    header::is_authentic(&found.header, found.tag.as_deref(), &vault.key()?);
                if trusted {
                    merge_header(vault, &found.header)?;
                }
                Ok(trusted)
            })?,
            None => false,
        };
        let waiting = self.with(|vault| stored::<Option<Pending>>(vault, PENDING))?;
        if let Some(waiting) = waiting.filter(|_| write) {
            if waiting.vault != vault_id(&local) {
                return Err(Error::OtherVault);
            }
            self.finish(remote, &waiting)?;
            report.pushed += waiting.count;
            files = remote.list()?;
        }
        self.pull(remote, &files, &local, &mut report)?;
        if write {
            let compact = self.push(
                remote,
                &files,
                found.as_ref().filter(|_| trusted),
                &mut report,
            )?;
            self.publish_header(remote, found, trusted)?;
            for id in compact {
                remote.remove(&id).ok(); // best effort: a leftover file only costs space
            }
        }
        self.with(|vault| {
            vault.update_settings(Map::from_iter([(
                "lastDriveSync".to_owned(),
                now_ms().into(),
            )]))
        })?;
        Ok(report)
    }

    fn pull(
        &self,
        remote: &dyn Remote,
        files: &[RemoteFile],
        local: &Value,
        report: &mut Report,
    ) -> Result<()> {
        let (me, mine, mut seen, mut unreadable) = self.with(|vault| {
            Ok((
                vault.device().to_owned(),
                stored::<Mine>(vault, MINE)?,
                stored::<BTreeMap<String, String>>(vault, SEEN)?,
                stored::<BTreeMap<String, String>>(vault, UNREADABLE)?,
            ))
        })?;
        let before = (seen.clone(), unreadable.clone());
        let mut incoming = Vec::new();
        for file in files {
            let known =
                |list: &BTreeMap<String, String>| list.get(&file.id) == Some(&file.modified_time);
            let own = mine.snap_id.as_ref() == Some(&file.id) || mine.batch_ids.contains(&file.id);
            if !is_batch_name(&file.name) || own || known(&seen) || known(&unreadable) {
                continue;
            }
            let body = remote.download(&file.id)?;
            let key = self.with(|vault| vault.key())?;
            let payload = ember_vault::drive::open_batch(&key, body.as_bytes())
                .map_err(Error::from)
                .and_then(|text| json::parse::<Payload>(&text));
            match payload {
                Ok(payload) if vault_id(&payload.header) == vault_id(local) => {
                    unreadable.remove(&file.id);
                    if payload.device == me {
                        // Our own file, from before this computer's bookkeeping was reset.
                        seen.insert(file.id.clone(), file.modified_time.clone());
                    } else {
                        incoming.push((file, payload));
                    }
                }
                _ => drop(unreadable.insert(file.id.clone(), file.modified_time.clone())),
            }
        }
        // Snapshots first, then each device's batches in the order it wrote them.
        incoming
            .sort_by(|(_, a), (_, b)| (a.kind, &a.device, a.seq).cmp(&(b.kind, &b.device, b.seq)));
        for (file, payload) in incoming {
            seen.insert(file.id.clone(), file.modified_time.clone());
            let merged = self.with(|vault| {
                let mut meta = vec![(SEEN.to_owned(), Some(json::value(&seen)?))];
                if let Some(header) = vault
                    .header()?
                    .and_then(|have| header::merged(&have, &payload.header))
                {
                    meta.push(("header".into(), Some(header)));
                }
                vault.merge(payload.rows, payload.files, meta)
            })?;
            report.pulled += merged.changed;
            report.conflicts += merged.conflicts;
            report.new_records.extend(merged.new_records);
        }
        // Forget files that were compacted away by their device.
        let alive: HashSet<&str> = files.iter().map(|file| file.id.as_str()).collect();
        seen.retain(|id, _| alive.contains(id.as_str()));
        unreadable.retain(|id, _| alive.contains(id.as_str()));
        report.unreadable = unreadable.len();
        if (&seen, &unreadable) != (&before.0, &before.1) {
            self.with(|vault| {
                let mut changes = Changes::default();
                changes.set_meta(SEEN, json::value(&seen)?);
                changes.set_meta(UNREADABLE, json::value(&unreadable)?);
                vault.apply(&changes)
            })?;
        }
        Ok(())
    }

    /// Pushes what this device changed since its last push, by its own version counter. Returns the files that a new
    /// snapshot replaced.
    fn push(
        &self,
        remote: &dyn Remote,
        files: &[RemoteFile],
        found: Option<&Found>,
        report: &mut Report,
    ) -> Result<Vec<String>> {
        let alive = |id: &String| files.iter().any(|file| file.id == *id);
        let staged = self.with(|vault| {
            let mut mine: Mine = stored(vault, MINE)?;
            let now = now_ms();
            let new_files = vault.store().files_since(mine.files_pushed_at)?;
            let snapshot = !mine.snap_id.as_ref().is_some_and(alive)
                || mine.batch_ids.len() >= SNAPSHOT_AFTER_BATCHES
                || now - mine.snap_at.unwrap_or(0) > SNAPSHOT_EVERY;
            let me = vault.device().to_owned();
            let mut rows = vault.store().rows()?;
            if !snapshot {
                rows.retain(|row| {
                    row.edits_by(&me) > mine.pushed.get(&row.id).copied().unwrap_or(0)
                });
                if rows.is_empty() && new_files.is_empty() {
                    return Ok(None);
                }
            }
            let id = crypto::random_id::<16>()?;
            mine.seq += 1;
            for row in &rows {
                mine.pushed.insert(row.id.clone(), row.edits_by(&me));
            }
            mine.files_pushed_at = now;
            let mut compact = Vec::new();
            if snapshot {
                compact = mine
                    .snap_id
                    .take()
                    .into_iter()
                    .chain(mine.batch_ids.drain(..))
                    .filter(alive)
                    .collect();
                mine.snap_id = Some(id.clone());
                mine.snap_at = Some(now);
            } else {
                mine.batch_ids.push(id.clone());
            }
            let header = current_header(vault, found)?;
            let vault_name = vault_id(&header).to_owned();
            let count = rows.len();
            let files = if snapshot {
                vault.store().files_since(i64::MIN)?
            } else {
                new_files
            };
            let kind = if snapshot {
                Kind::Snapshot
            } else {
                Kind::Batch
            };
            let payload = Payload {
                kind,
                device: me,
                seq: mine.seq,
                at: now,
                rows,
                files,
                header,
            };
            let text = Zeroizing::new(json::text(&payload)?);
            let pending = Pending {
                id,
                name: crypto::random_id::<16>()? + ".bin",
                ciphertext: ember_vault::drive::seal_batch(&vault.key()?, text.as_bytes())?,
                account: remote.account(),
                vault: vault_name,
                mine,
                count,
            };
            let mut changes = Changes::default();
            changes.set_meta(PENDING, json::value(&pending)?);
            vault.apply(&changes)?;
            Ok(Some((pending, compact)))
        })?;
        let Some((pending, compact)) = staged else {
            return Ok(Vec::new());
        };
        self.finish(remote, &pending)?;
        report.pushed += pending.count;
        Ok(compact)
    }

    fn finish(&self, remote: &dyn Remote, batch: &Pending) -> Result<()> {
        if batch.account != remote.account() {
            return Err(Error::invalid(
                "These pending changes belong to another sync place. Connect it again.",
            ));
        }
        if let Err(error) = remote.upload(&batch.id, &batch.name, &batch.ciphertext, true) {
            // If only the reply was lost, the file is already there under this id.
            if remote.download(&batch.id).ok().as_ref() != Some(&batch.ciphertext) {
                return Err(error);
            }
        }
        self.with(|vault| {
            let mut changes = Changes::default();
            changes.set_meta(MINE, json::value(&batch.mine)?);
            changes.delete_meta(PENDING);
            vault.apply(&changes)
        })
    }

    fn publish_header(
        &self,
        remote: &dyn Remote,
        found: Option<Found>,
        trusted: bool,
    ) -> Result<()> {
        let (header, tagged) = self.with(|vault| {
            let header = current_header(vault, found.as_ref().filter(|_| trusted))?;
            let tagged = header::with_tag(&header, &vault.key()?)?;
            Ok((header, tagged))
        })?;
        if let Some(found) = &found {
            // An untagged header with newer factors may come from a recovery on another device: leave it in place.
            let newer =
                found.header["salt"] != header["salt"] && header::is_newer(&found.header, &header);
            let current = found.file.name == HEADER
                && trusted
                && json::text(&header)? == json::text(&found.header)?;
            if current || (!trusted && newer) {
                return Ok(());
            }
        }
        let version = |found: &Option<Found>| {
            found.as_ref().map(|found| {
                (
                    found.file.id.clone(),
                    found
                        .file
                        .rev
                        .clone()
                        .unwrap_or_else(|| found.file.modified_time.clone()),
                )
            })
        };
        let now = read_header(remote, &remote.list()?)?;
        if version(&now) != version(&found) {
            return Err(Error::invalid(
                "The sync place changed during sync. Try again.",
            ));
        }
        match found.filter(|found| found.file.name == HEADER) {
            Some(found) => remote.upload(&found.file.id, HEADER, &tagged, false),
            None => remote.upload(&crypto::random_id::<16>()?, HEADER, &tagged, true),
        }
    }
}

/// A device that still has the factors from before a recovery must not undo the newer recovery.
fn current_header(vault: &Vault, trusted: Option<&Found>) -> Result<Value> {
    let local = vault.header()?.ok_or(Error::Locked)?;
    Ok(match trusted {
        Some(found)
            if found.header["salt"] != local["salt"] && header::is_newer(&found.header, &local) =>
        {
            found.header.clone()
        }
        _ => local,
    })
}

fn merge_header(vault: &mut Vault, incoming: &Value) -> Result<()> {
    let Some(header) = vault
        .header()?
        .and_then(|local| header::merged(&local, incoming))
    else {
        return Ok(());
    };
    let mut changes = Changes::default();
    changes.set_meta("header", header);
    vault.apply(&changes)
}
