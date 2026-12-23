//! Merging encrypted rows from another device or a backup (`mergeRows` and `keepConflictCopies` in the web app).
use std::collections::HashMap;

use ember_vault::{
    DataKey,
    rules::{compare_versions, merge_versions},
};
use serde_json::Value;

use crate::{Changes, EncFile, EncRow, Record, Result, Store, crypto, json, store::Versions};

pub struct Merge {
    pub changes: Changes,
    /// Rows and files that were taken over.
    pub changed: usize,
    pub conflicts: usize,
}

pub(crate) fn row_purpose(id: &str) -> String {
    format!("rec/{id}")
}

/// Works out the merge without saving it. If both sides edited the same record on their own, the newer edit wins and
/// the other is kept as a "Conflict copy", saved in the same step so it cannot be lost in between.
pub fn merge(
    store: &dyn Store,
    key: &DataKey,
    device: &str,
    rows: Vec<EncRow>,
    files: Vec<EncFile>,
) -> Result<Merge> {
    let mut pending: HashMap<String, EncRow> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut losers = Vec::new();
    let mut changed = 0;
    let empty = Versions::new();
    for row in rows {
        let current = match pending.get(&row.id) {
            Some(row) => Some(row.clone()),
            None => store.row(&row.id)?,
        };
        let next = match current {
            None => row,
            Some(current) => {
                let order = if row.vv.is_none() && current.vv.is_none() {
                    if row.updated_at > current.updated_at {
                        "newer"
                    } else {
                        "older"
                    }
                } else {
                    compare_versions(
                        row.vv.as_ref().unwrap_or(&empty),
                        current.vv.as_ref().unwrap_or(&empty),
                    )?
                };
                match order {
                    "newer" => row,
                    "concurrent" => {
                        let theirs = row.vv.clone().unwrap_or_default();
                        let ours = current.vv.clone().unwrap_or_default();
                        // The same winner on every device: newer time, then the version vector as a tie-break.
                        let incoming_wins = if row.updated_at == current.updated_at {
                            json::text(&theirs)? > json::text(&ours)?
                        } else {
                            row.updated_at > current.updated_at
                        };
                        let vv = merge_versions(theirs, ours)?;
                        let (mut winner, loser) = if incoming_wins {
                            (row, current)
                        } else {
                            (current, row)
                        };
                        if plain(key, &winner) != plain(key, &loser) || plain(key, &loser).is_none()
                        {
                            losers.push(loser);
                        }
                        winner.vv = Some(vv);
                        winner
                    }
                    _ => continue,
                }
            }
        };
        changed += 1;
        if !pending.contains_key(&next.id) {
            order.push(next.id.clone());
        }
        pending.insert(next.id.clone(), next);
    }
    let mut changes = Changes::default();
    for file in files {
        if !store.has_file(&file.id)? && !changes.files.iter().any(|have| have.id == file.id) {
            changes.files.push(file);
            changed += 1;
        }
    }
    let mut conflicts = 0;
    for loser in losers {
        let Some(copy) = conflict_copy(key, device, &loser)? else {
            continue;
        };
        if !pending.contains_key(&copy.id) && store.row(&copy.id)?.is_none() {
            conflicts += 1;
            order.push(copy.id.clone());
            pending.insert(copy.id.clone(), copy);
        }
    }
    changes.rows = order.iter().filter_map(|id| pending.remove(id)).collect();
    Ok(Merge {
        changes,
        changed,
        conflicts,
    })
}

fn plain(key: &DataKey, row: &EncRow) -> Option<String> {
    let record: Value = crypto::open_json(key, &row.sealed, &row_purpose(&row.id)).ok()?;
    json::text(&record).ok()
}

/// The losing side as its own record. The id is the same on every device, so copies do not multiply.
fn conflict_copy(key: &DataKey, device: &str, row: &EncRow) -> Result<Option<EncRow>> {
    let Ok(mut record) = crypto::open_json::<Record>(key, &row.sealed, &row_purpose(&row.id))
    else {
        return Ok(None);
    };
    if record.get("purged") == Some(&Value::Bool(true)) {
        return Ok(None);
    }
    let vv = json::text(&row.vv.clone().unwrap_or_default())?;
    let id = crypto::stable_id(format!("conflict/{}/{vv}/{}", row.id, row.updated_at).as_bytes());
    record.insert("id".into(), id.clone().into());
    record.shift_remove("calEventId");
    let field = if record.get("title").is_some_and(Value::is_string) {
        "title"
    } else {
        "name"
    };
    if let Some(Value::String(name)) = record.get_mut(field) {
        name.insert_str(0, "Conflict copy — ");
    }
    let sealed = crypto::seal_json(key, &record, &row_purpose(&id))?;
    let vv = Versions::from_iter([(device.to_owned(), Value::from(1))]);
    Ok(Some(EncRow {
        id,
        sealed,
        updated_at: row.updated_at,
        vv: Some(vv),
    }))
}
