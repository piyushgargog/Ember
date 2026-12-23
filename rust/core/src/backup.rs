//! Encrypted backup files, the same as the web app's "Export" (`app/src/sync/backup.ts`).
use serde_json::{Value, json};

use crate::{
    EncFile, EncRow, Error, Record, Result, Vault, crypto, header, json, merge::row_purpose,
    now_ms, store::Versions,
};

const PURPOSE: &str = "ember/backup/v2";

fn signed_text(data: &Value) -> Result<String> {
    let mut signed = json!({ "exportedAt": data["exportedAt"], "header": data["header"] });
    for field in ["settings", "records", "files"] {
        if let Some(value) = data.get(field) {
            signed[field] = value.clone();
        }
    }
    json::text(&signed)
}

fn rows<T: serde::de::DeserializeOwned>(data: &Value, field: &str) -> Result<Vec<T>> {
    serde_json::from_value(data[field].clone())
        .map_err(|_| Error::invalid("Not an Ember backup file"))
}

impl Vault {
    /// The whole vault as one sealed file.
    pub fn backup(&self) -> Result<String> {
        let key = self.key()?;
        let mut data =
            json!({ "exportedAt": now_ms(), "header": self.header()?.ok_or(Error::Locked)? });
        if let Some(settings) = self.store().meta("settings")? {
            data["settings"] = settings;
        }
        data["records"] = json::value(&self.store().rows()?)?;
        data["files"] = json::value(&self.store().files_since(i64::MIN)?)?;
        let tag = crypto::tag(
            &crypto::purpose_key(PURPOSE, &key),
            signed_text(&data)?.as_bytes(),
        );
        data["format"] = "ember-backup-v2".into();
        data["auth"] = tag.into();
        json::text(&data)
    }

    /// Merges a backup of this vault and returns how many entries it brought back.
    pub fn restore_backup(&mut self, text: &[u8]) -> Result<usize> {
        let data: Value =
            json::parse(text).map_err(|_| Error::invalid("Not an Ember backup file"))?;
        let format = data["format"].as_str().unwrap_or_default();
        if !data["records"].is_array()
            || !data["files"].is_array()
            || !["tracker-backup-v1", "ember-backup-v2"].contains(&format)
        {
            return Err(Error::invalid("Not an Ember backup file"));
        }
        let damaged =
            || Error::invalid("Backup integrity check failed. No vault data was changed.");
        // A file with a tag can never take the older path without one.
        if format == "tracker-backup-v1" && data.get("auth").is_some() {
            return Err(damaged());
        }
        let local = self.header()?.ok_or(Error::OtherVault)?;
        if header::vault_id(&local) != header::vault_id(&data["header"]) {
            return Err(Error::OtherVault);
        }
        let key = self.key()?;
        if format == "tracker-backup-v1" {
            return self.restore_untagged(&data);
        }
        let tag = data["auth"].as_str().unwrap_or_default();
        if !crypto::tag_matches(
            &crypto::purpose_key(PURPOSE, &key),
            signed_text(&data)?.as_bytes(),
            tag,
        ) {
            return Err(damaged());
        }
        let mut meta = Vec::new();
        if let Some(header) = header::merged(&local, &data["header"]) {
            meta.push(("header".into(), Some(header)));
        }
        // Settings belong to one device: a backup's are used only where none were saved yet.
        let settings = data
            .get("settings")
            .filter(|_| self.settings().is_ok_and(|have| have.is_empty()));
        if let Some(settings) =
            settings.and_then(|sealed| serde_json::from_value(sealed.clone()).ok())
        {
            self.update_settings(crypto::open_json(&key, &settings, "settings")?)?;
        }
        Ok(self
            .merge(rows(&data, "records")?, rows(&data, "files")?, meta)?
            .changed)
    }

    /// The first backups had no tag over the whole file, so their merge data could be edited: only missing entries are
    /// taken, with the time from inside the sealed record.
    fn restore_untagged(&mut self, data: &Value) -> Result<usize> {
        let key = self.key()?;
        let mut missing = Vec::new();
        for mut row in rows::<EncRow>(data, "records")? {
            let record: Record = crypto::open_json(&key, &row.sealed, &row_purpose(&row.id))?;
            let at = record.get("updatedAt").and_then(Value::as_f64);
            if record.get("id").and_then(Value::as_str) != Some(&row.id) || at.is_none() {
                return Err(Error::invalid("Invalid encrypted backup record"));
            }
            row.updated_at = at.unwrap_or_default() as i64;
            row.vv = Some(Versions::from_iter([(
                self.device().to_owned(),
                Value::from(1),
            )]));
            if self.store().row(&row.id)?.is_none() {
                missing.push(row);
            }
        }
        let mut files = rows::<EncFile>(data, "files")?;
        for file in &mut files {
            drop(ember_vault::open(
                &key,
                &file.sealed,
                &format!("file/{}", file.id),
            )?);
            file.updated_at = now_ms();
        }
        Ok(self.merge(missing, files, Vec::new())?.changed)
    }
}
