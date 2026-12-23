//! The store on a computer: one SQLite file. Records and files in it are sealed; see `Store`.
use std::path::Path;

use ember_vault::Sealed;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::Value;

use crate::{Changes, EncFile, EncRow, Error, Result, Store, json};

const SCHEMA: i64 = 1;

pub struct SqliteStore(Connection);

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error.to_string())
    }
}

impl SqliteStore {
    pub fn open(path: &Path) -> Result<Self> {
        Self::prepare(Connection::open(path)?)
    }

    pub fn in_memory() -> Result<Self> {
        Self::prepare(Connection::open_in_memory()?)
    }

    fn prepare(db: Connection) -> Result<Self> {
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > SCHEMA {
            return Err(Error::invalid(
                "This vault was opened by a newer Ember. Update Ember on this computer.",
            ));
        }
        // FULL: a saved record survives a power cut. secure_delete: a deleted row's bytes are overwritten.
        db.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;
             BEGIN;
             CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, n TEXT NOT NULL, c TEXT NOT NULL,
               updated_at INTEGER NOT NULL, vv TEXT) STRICT, WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, n TEXT NOT NULL, c TEXT NOT NULL,
               updated_at INTEGER NOT NULL) STRICT;
             CREATE INDEX IF NOT EXISTS files_updated ON files (updated_at);
             CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
             PRAGMA user_version = 1;
             COMMIT;",
        )?;
        Ok(Self(db))
    }
}

type RawRow = (String, String, String, i64, Option<String>);

fn raw_row(row: &Row<'_>) -> rusqlite::Result<RawRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
    ))
}

fn enc_row((id, n, c, updated_at, vv): RawRow) -> Result<EncRow> {
    let vv = vv.map(|vv| json::parse(vv.as_bytes())).transpose()?;
    Ok(EncRow {
        id,
        sealed: Sealed { n, c },
        updated_at,
        vv,
    })
}

fn enc_file(row: &Row<'_>) -> rusqlite::Result<EncFile> {
    Ok(EncFile {
        id: row.get(0)?,
        sealed: Sealed {
            n: row.get(1)?,
            c: row.get(2)?,
        },
        updated_at: row.get(3)?,
    })
}

impl Store for SqliteStore {
    fn meta(&self, key: &str) -> Result<Option<Value>> {
        let text: Option<String> = self
            .0
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| {
                row.get(0)
            })
            .optional()?;
        text.map(|text| json::parse(text.as_bytes())).transpose()
    }

    fn row(&self, id: &str) -> Result<Option<EncRow>> {
        self.0
            .prepare_cached("SELECT id, n, c, updated_at, vv FROM records WHERE id = ?1")?
            .query_row([id], raw_row)
            .optional()?
            .map(enc_row)
            .transpose()
    }

    fn rows(&self) -> Result<Vec<EncRow>> {
        let mut query = self
            .0
            .prepare_cached("SELECT id, n, c, updated_at, vv FROM records ORDER BY id")?;
        let rows = query.query_map([], raw_row)?;
        rows.map(|row| enc_row(row?)).collect()
    }

    fn has_file(&self, id: &str) -> Result<bool> {
        Ok(self
            .0
            .prepare_cached("SELECT 1 FROM files WHERE id = ?1")?
            .exists([id])?)
    }

    fn file(&self, id: &str) -> Result<Option<EncFile>> {
        Ok(self
            .0
            .query_row(
                "SELECT id, n, c, updated_at FROM files WHERE id = ?1",
                [id],
                enc_file,
            )
            .optional()?)
    }

    fn files_since(&self, since: i64) -> Result<Vec<EncFile>> {
        let mut query = self.0.prepare_cached(
            "SELECT id, n, c, updated_at FROM files WHERE updated_at >= ?1 ORDER BY id",
        )?;
        let files = query.query_map([since], enc_file)?;
        Ok(files.collect::<rusqlite::Result<_>>()?)
    }

    fn apply(&mut self, changes: &Changes) -> Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let save = self.0.transaction()?;
        for row in &changes.rows {
            let vv = row.vv.as_ref().map(json::text).transpose()?;
            save.prepare_cached("INSERT OR REPLACE INTO records (id, n, c, updated_at, vv) VALUES (?1, ?2, ?3, ?4, ?5)")?
                .execute(params![row.id, row.sealed.n, row.sealed.c, row.updated_at, vv])?;
        }
        for file in &changes.files {
            save.prepare_cached(
                "INSERT OR REPLACE INTO files (id, n, c, updated_at) VALUES (?1, ?2, ?3, ?4)",
            )?
            .execute(params![
                file.id,
                file.sealed.n,
                file.sealed.c,
                file.updated_at
            ])?;
        }
        for id in &changes.dropped_files {
            save.execute("DELETE FROM files WHERE id = ?1", [id])?;
        }
        for (key, value) in &changes.meta {
            match value {
                Some(value) => save
                    .prepare_cached("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)")?
                    .execute(params![key, json::text(value)?])?,
                None => save.execute("DELETE FROM meta WHERE key = ?1", [key])?,
            };
        }
        save.commit()?;
        Ok(())
    }
}
