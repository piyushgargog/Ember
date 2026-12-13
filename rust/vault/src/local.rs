//! Build writes for the existing local vault. The storage adapter must atomically
//! compare the original encrypted row and vault identity before committing them.

use serde_json::{Map, Value, json};
use zeroize::{Zeroize, Zeroizing};

use crate::{DataKey, Sealed, VaultError, open, seal};

const MAX_SAFE_NUMBER: u64 = (1 << 53) - 1;

pub fn new_record_id() -> Result<String, VaultError> {
    let mut bytes = [0; 12];
    getrandom::fill(&mut bytes).map_err(|_| VaultError::Randomness)?;
    let mut id = String::with_capacity(bytes.len() * 2);
    use std::fmt::Write;
    for byte in bytes {
        write!(id, "{byte:02x}").expect("writing to a string");
    }
    Ok(id)
}

/// Open the original note, replace its editable fields, and advance only this device's version.
pub fn write_note(
    key: &DataKey,
    existing: Option<&Value>,
    device: &str,
    title: &str,
    body: &str,
    now: u64,
) -> Result<Value, VaultError> {
    if device.is_empty() || title.trim().is_empty() || now > MAX_SAFE_NUMBER {
        return Err(VaultError::InvalidEncoding);
    }

    let (id, mut record, updated_at) = if let Some(row) = existing {
        let id = row["id"].as_str().ok_or(VaultError::InvalidEncoding)?;
        let box_ = Sealed::deserialize(&row["box"]).map_err(|_| VaultError::InvalidEncoding)?;
        let clear = open(key, &box_, &format!("rec/{id}"))?;
        let record = SensitiveValue(
            serde_json::from_slice(&clear).map_err(|_| VaultError::InvalidEncoding)?,
        );
        if record.0["id"].as_str() != Some(id) {
            return Err(VaultError::Authentication);
        }
        if record.0["type"] != "note"
            || !record.0["deletedAt"].is_null()
            || record.0["purged"] == true
        {
            return Err(VaultError::InvalidEncoding);
        }
        let previous =
            checked_number(&row["updatedAt"])?.max(checked_number(&record.0["updatedAt"])?);
        let next = previous
            .checked_add(1)
            .filter(|value| *value <= MAX_SAFE_NUMBER)
            .ok_or(VaultError::InvalidEncoding)?;
        (id.to_owned(), record, now.max(next))
    } else {
        let id = new_record_id()?;
        let record = SensitiveValue(json!({
            "id": id, "type": "note", "createdAt": now,
            "attachments": [], "tags": [], "checklist": [],
        }));
        (id, record, now)
    };

    let fields = record
        .0
        .as_object_mut()
        .ok_or(VaultError::InvalidEncoding)?;
    for (field, value) in [
        ("title", Value::from(title.trim())),
        ("body", Value::from(body)),
        ("updatedAt", Value::from(updated_at)),
    ] {
        if let Some(mut old_value) = fields.insert(field.to_owned(), value) {
            clear_value(&mut old_value);
        }
    }
    let clear =
        Zeroizing::new(serde_json::to_vec(&record.0).map_err(|_| VaultError::InvalidEncoding)?);
    let box_ = seal(key, &clear, &format!("rec/{id}"))?;

    let mut versions = match existing.and_then(|row| row.get("vv")) {
        Some(value) => value
            .as_object()
            .ok_or(VaultError::InvalidEncoding)?
            .clone(),
        None => Map::new(),
    };
    for value in versions.values() {
        checked_number(value)?;
    }
    let prior = versions
        .get(device)
        .map(checked_number)
        .transpose()?
        .unwrap_or(0);
    let next = prior
        .checked_add(1)
        .filter(|value| *value <= MAX_SAFE_NUMBER)
        .ok_or(VaultError::InvalidEncoding)?;
    versions.insert(device.to_owned(), Value::from(next));
    Ok(json!({ "id": id, "box": box_, "updatedAt": updated_at, "vv": versions }))
}

use serde::Deserialize;

fn checked_number(value: &Value) -> Result<u64, VaultError> {
    value
        .as_u64()
        .filter(|value| *value <= MAX_SAFE_NUMBER)
        .ok_or(VaultError::InvalidEncoding)
}

struct SensitiveValue(Value);

impl Drop for SensitiveValue {
    fn drop(&mut self) {
        clear_value(&mut self.0);
    }
}

fn clear_value(value: &mut Value) {
    match value {
        Value::String(text) => text.zeroize(),
        Value::Array(values) => values.iter_mut().for_each(clear_value),
        Value::Object(fields) => {
            for (mut name, mut value) in std::mem::take(fields) {
                name.zeroize();
                clear_value(&mut value);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_write_preserves_legacy_fields_and_other_device_versions() {
        let key = Zeroizing::new([31; 32]);
        let original = json!({
            "id": "legacy", "type": "note", "createdAt": 3, "updatedAt": 93,
            "title": "Legacy", "body": "Previous", "tags": ["tag"], "checklist": [{"done": true}],
            "attachments": [{"id": "old-attachment"}], "pinned": true, "secret": true,
            "futureField": {"example": 9}
        });
        let box_ = seal(&key, &serde_json::to_vec(&original).unwrap(), "rec/legacy").unwrap();
        let row =
            json!({"id": "legacy", "box": box_, "updatedAt": 93, "vv": {"other": 6, "mine": 3}});
        let edited = write_note(&key, Some(&row), "mine", "New title", "New body", 70).unwrap();
        assert_eq!(edited["vv"], json!({"other": 6, "mine": 4}));
        assert_eq!(edited["updatedAt"], 94);
        let clear = open(
            &key,
            &Sealed::deserialize(&edited["box"]).unwrap(),
            "rec/legacy",
        )
        .unwrap();
        let mut expected = original;
        expected["title"] = Value::from("New title");
        expected["body"] = Value::from("New body");
        expected["updatedAt"] = Value::from(94);
        assert_eq!(serde_json::from_slice::<Value>(&clear).unwrap(), expected);
    }

    #[test]
    fn creates_a_valid_note_and_refuses_to_edit_a_tombstone() {
        let key = Zeroizing::new([29; 32]);
        let row = write_note(&key, None, "mine", "New", "line one\nline two", 5).unwrap();
        let id = row["id"].as_str().unwrap();
        let ad = format!("rec/{id}");
        let box_ = Sealed::deserialize(&row["box"]).unwrap();
        let clear = open(&key, &box_, &ad).unwrap();
        let mut value: Value = serde_json::from_slice(&clear).unwrap();
        assert_eq!(value["type"], "note");
        assert_eq!(value["createdAt"], 5);
        assert_eq!(value["attachments"], json!([]));
        assert_eq!(row["vv"], json!({"mine": 1}));
        value["deletedAt"] = json!(9);
        let mut tombstone = row;
        tombstone["box"] = json!(seal(&key, &serde_json::to_vec(&value).unwrap(), &ad).unwrap());
        assert!(write_note(&key, Some(&tombstone), "mine", "Edit", "", 10).is_err());
    }
}
