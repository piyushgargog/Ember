//! The vault header: only wrapped keys, the same on every device. It is kept as JSON, so `epoch` and any later
//! field are never lost when this device writes the header back.
use ember_vault::{DataKey, Header};
use serde_json::Value;

use crate::{Error, Result, crypto, json};

const TAG_PURPOSE: &str = "ember/drive/header/v1";

pub fn is_header(header: &Value) -> bool {
    header["v"] == 1 && !vault_id(header).is_empty() && header["passkeys"].is_array()
}

/// The recovery box stays the same for the whole life of a vault, so it tells two vaults apart.
pub fn vault_id(header: &Value) -> &str {
    header["recovery"]["c"].as_str().unwrap_or_default()
}

/// The vault key, from the Recovery Code. It reads the header and never changes it, so every passkey keeps working.
pub fn key_from_recovery(header: &Value, code: &str) -> Result<DataKey> {
    let wrong = || Error::invalid("Wrong Recovery Code");
    let header: Header = serde_json::from_value(header.clone())
        .map_err(|_| Error::invalid("Invalid vault header"))?;
    let code = ember_vault::backup::decode_recovery_code(code).map_err(|_| wrong())?;
    ember_vault::recover(&header, &code).map_err(|_| wrong())
}

fn epoch(header: &Value) -> u64 {
    header["epoch"].as_u64().unwrap_or(0)
}

fn wrapped_at(header: &Value) -> i64 {
    let passkeys = header["passkeys"].as_array();
    passkeys
        .and_then(|keys| keys.iter().filter_map(|key| key["addedAt"].as_i64()).min())
        .or_else(|| header["createdAt"].as_i64())
        .unwrap_or(0)
}

/// Which of two copies of the same vault's header is current: a higher recovery count wins; clocks only break ties.
pub fn is_newer(remote: &Value, local: &Value) -> bool {
    let (theirs, ours) = (epoch(remote), epoch(local));
    if theirs == ours {
        wrapped_at(remote) >= wrapped_at(local)
    } else {
        theirs > ours
    }
}

/// The header to keep after seeing `incoming`, or `None` when nothing changes. Only for a header that is already
/// authenticated (its tag, a sealed batch, or a backup's tag).
pub fn merged(local: &Value, incoming: &Value) -> Option<Value> {
    if vault_id(incoming) == vault_id(local)
        && incoming["salt"] != local["salt"]
        && epoch(incoming) > epoch(local)
    {
        // A recovery on another device: adopt it, so this device can never push the old factors back.
        return Some(incoming.clone());
    }
    if incoming["salt"] != local["salt"] {
        return None;
    }
    let ours = local["passkeys"].as_array()?;
    let added: Vec<Value> = incoming["passkeys"]
        .as_array()?
        .iter()
        .filter(|key| !ours.iter().any(|have| have["credId"] == key["credId"]))
        .cloned()
        .collect();
    if added.is_empty() {
        return None;
    }
    let mut next = local.clone();
    next["passkeys"].as_array_mut()?.extend(added);
    Some(next)
}

/// Splits the tag from a synced header.
pub fn split_tag(mut header: Value) -> (Value, Option<String>) {
    let tag = header
        .as_object_mut()
        .and_then(|header| header.shift_remove("auth"));
    (header, tag.and_then(|tag| tag.as_str().map(str::to_owned)))
}

/// The synced copy of the header is readable JSON. A tag keyed by the vault key lets unlocked devices reject a
/// header that was edited outside Ember.
pub fn with_tag(header: &Value, key: &DataKey) -> Result<String> {
    let (mut header, _) = split_tag(header.clone());
    let tag = crypto::tag(
        &crypto::purpose_key(TAG_PURPOSE, key),
        json::text(&header)?.as_bytes(),
    );
    header["auth"] = tag.into();
    json::text(&header)
}

pub fn is_authentic(header: &Value, tag: Option<&str>, key: &DataKey) -> bool {
    let (Some(tag), Ok(text)) = (tag, json::text(header)) else {
        return false;
    };
    crypto::tag_matches(&crypto::purpose_key(TAG_PURPOSE, key), text.as_bytes(), tag)
}
