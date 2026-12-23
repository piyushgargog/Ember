//! Finding, renaming, adding to and trashing one record (`app/src/ai/recordActions.ts`).
use icu_normalizer::ComposingNormalizerBorrowed;
use serde::Serialize;
use serde_json::Value;

use super::text::{id, js, kind, len16, record_name, visible};
use crate::{
    Error, Record, Result, Vault,
    jsval::{num, show, string, trim, truthy},
};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModelAction {
    /// `find`, `edit`, `rename`, `append_note` or `trash`.
    pub operation: String,
    pub query: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordActionPlan {
    pub action: ModelAction,
    /// At most 8, newest first.
    pub matches: Vec<Record>,
    pub total: usize,
}

pub(super) fn nfkc(text: &str) -> String {
    ComposingNormalizerBorrowed::new_nfkc()
        .normalize(text)
        .into_owned()
}

fn normalize(text: &str) -> String {
    let lower = nfkc(text).to_lowercase();
    let plain = js!(r"[^\p{L}\p{M}\p{N}]+").replace_all(&lower, " ");
    trim(&plain).to_owned()
}

fn kind_named(word: &str) -> Option<String> {
    let kind = match word {
        "tasks" => "task",
        "notes" => "note",
        "bills" => "bill",
        "dates" => "date",
        "items" => "item",
        "expenses" => "expense",
        "medicines" | "dawa" => "med",
        _ => return None,
    };
    Some(kind.to_owned())
}

fn action(operation: &str, query: &str, kind: Option<String>, value: Option<&str>) -> ModelAction {
    ModelAction {
        operation: operation.to_owned(),
        query: query.to_owned(),
        kind,
        value: value.map(str::to_owned),
    }
}

/// An action said in a fixed form ("rename X to Y", "notes dikhao"), which needs no model.
pub(super) fn direct_record_action(input: &str) -> Option<ModelAction> {
    if let Some(found) = js!(i r"^rename\s+(.+?)\s+to\s+(.+)$").captures(input) {
        return Some(action("rename", found[1]?, None, found[2]));
    }
    if let Some(found) = js!(i r"^append\s+(.+?):\s*([\s\S]+)$").captures(input) {
        return Some(action(
            "append_note",
            found[1]?,
            Some("note".into()),
            found[2],
        ));
    }
    let command = js!(i r"^(find|open|edit|trash)\s+(.+)$").captures(input);
    let listing =
        js!(i r"^(?:show|list)\s+(?:my\s+)?(tasks|notes|bills|dates|items|expenses|medicines)$")
            .captures(input)
            .or_else(|| {
                js!(i r"^(tasks|notes|bills|dates|items|expenses|medicines|dawa)\s+dikha(?:o| do)$")
                    .captures(input)
            });
    if let Some(listing) = listing {
        return Some(action(
            "find",
            "",
            kind_named(&listing[1]?.to_lowercase()),
            None,
        ));
    }
    let command = command?;
    let keyword = command[1]?.to_lowercase();
    let operation = if keyword == "open" { "edit" } else { &keyword };
    let query = trim(command[2]?);
    let kind = kind_named(&query.to_lowercase());
    Some(match kind {
        Some(kind) if operation == "find" => action(operation, "", Some(kind), None),
        _ => action(operation, query, None, None),
    })
}

/// The user's own words ask for this kind of change.
fn asked(operation: &str, input: &str) -> bool {
    let pattern = match operation {
        "edit" => js!(i r"\b(?:open|edit|update|change|khol(?:o| do| de)?|badal(?:o| do| de)?)\b"),
        "rename" => js!(i r"\b(?:rename|(?:naam|title|name).*(?:change|badal(?:o| do| de)?))\b"),
        "append_note" => js!(i r"\b(?:append|add|jod(?:o| do| de)?|likh(?:o| do| de)?)\b"),
        "trash" => js!(i r"\b(?:trash|delete|remove|hata(?:o| do| de)?)\b"),
        _ => return false,
    };
    pattern.test(input)
}

pub(super) fn explicit_record_change(input: &str) -> bool {
    asked("edit", input)
        || asked("rename", input)
        || asked("trash", input)
        || (js!(i r"\bnotes?\b").test(input) && asked("append_note", input))
}

/// Everything about a record that "find" looks through.
fn content(record: &Record, title: &str) -> String {
    let mut parts = vec![title.to_owned()];
    let list = |name: &str| record.get(name).and_then(Value::as_array);
    for name in [
        "notes",
        "body",
        "tags",
        "checklist",
        "place",
        "amount",
        "category",
        "person",
    ] {
        let value = record.get(name);
        let text = match name {
            "tags" | "checklist" => list(name).map(|list| {
                let part = |item: &Value| match name {
                    "tags" => item.clone(),
                    _ => item.get("text").cloned().unwrap_or_default(),
                };
                list.iter()
                    .map(|item| match part(item) {
                        Value::Null => String::new(),
                        value => show(Some(&value)),
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            }),
            _ => value
                .filter(|value| truthy(Some(value)))
                .map(|value| show(Some(value))),
        };
        parts.extend(text.filter(|text| !text.is_empty()));
    }
    normalize(&parts.join(" "))
}

/// The records an action means, or `None` when the request does not ask for it.
pub(super) fn plan_record_action(
    action: &ModelAction,
    records: &[&Record],
    input: &str,
) -> Option<RecordActionPlan> {
    let operation = action.operation.as_str();
    let find = operation == "find";
    if !find && !asked(operation, input) {
        return None;
    }
    let query = normalize(&action.query);
    let wanted = action.kind.as_deref().filter(|kind| !kind.is_empty());
    if query.is_empty() && (!find || wanted.is_none()) {
        return None;
    }
    let eligible: Vec<&Record> = records
        .iter()
        .copied()
        .filter(|record| visible(record))
        .filter(|record| wanted.is_none_or(|wanted| kind(record) == wanted))
        .filter(|record| operation != "append_note" || kind(record) == "note")
        .collect();
    let name = |record: &Record| normalize(&record_name(record));
    let mut matches: Vec<&Record> = eligible
        .iter()
        .copied()
        .filter(|record| name(record) == query)
        .collect();
    if matches.is_empty() {
        matches = eligible
            .iter()
            .copied()
            .filter(|record| {
                let title = name(record);
                let text = if find { content(record, &title) } else { title };
                query.split(' ').all(|word| text.contains(word))
            })
            .collect();
    }
    let request = format!(" {} ", normalize(input));
    let named: Vec<&Record> = eligible
        .iter()
        .copied()
        .filter(|record| {
            let title = name(record);
            !find && !title.is_empty() && request.contains(&format!(" {title} "))
        })
        .collect();
    // An explicitly named record is found even when the model puts filler in the query.
    let mut result = if named.is_empty() { matches } else { named };
    let total = result.len();
    result.sort_by(|a, b| {
        let newer = num(b.get("updatedAt")) - num(a.get("updatedAt"));
        newer.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    Some(RecordActionPlan {
        action: action.clone(),
        matches: result.into_iter().take(8).cloned().collect(),
        total,
    })
}

const CHANGED: &str = "This entry has changed since. Ask again.";

/// The record as it is now, if it is still the one that was shown.
pub(super) fn current(vault: &Vault, snapshot: &Record) -> Result<Record> {
    let current = vault.records()?.get(id(snapshot)).filter(|current| {
        visible(current)
            && kind(current) == kind(snapshot)
            && current.get("updatedAt") == snapshot.get("updatedAt")
    });
    current
        .map(|record| (**record).clone())
        .ok_or_else(|| Error::invalid(CHANGED))
}

fn updated_at(record: &Record) -> i64 {
    num(record.get("updatedAt")) as i64
}

/// Saves over `current`, refusing if it changed in the meantime.
pub(super) fn save_over(vault: &mut Vault, current: &Record, updated: Record) -> Result<()> {
    vault
        .save_expecting(updated, Some(updated_at(current)))
        .map(drop)
}

/// Renames, adds to or trashes one record the user confirmed.
pub fn apply_record_action(
    vault: &mut Vault,
    snapshot: &Record,
    action: &ModelAction,
    now: i64,
) -> Result<()> {
    let before = current(vault, snapshot)?;
    let value = action.value.as_deref().map(trim).unwrap_or_default();
    let mut updated = before.clone();
    match action.operation.as_str() {
        "rename" => {
            if value.is_empty() || len16(value) > 256 {
                return Err(Error::invalid("A name can have 1 to 256 characters."));
            }
            let field = if kind(&before) == "med" {
                "name"
            } else {
                "title"
            };
            updated.insert(field.into(), value.into());
        }
        "append_note" => {
            if kind(&before) != "note" || value.is_empty() || len16(value) > 4096 {
                return Err(Error::invalid("The note needs some text."));
            }
            updated.insert("body".into(), appended(&before, value).into());
        }
        "trash" => {
            updated.insert("deletedAt".into(), now.into());
        }
        _ => {
            return Err(Error::invalid(
                "This action opens a record without changing it.",
            ));
        }
    }
    save_over(vault, &before, updated)
}

pub(super) fn appended(note: &Record, value: &str) -> String {
    match string(note, "body") {
        "" => value.to_owned(),
        body => format!("{body}\n{value}"),
    }
}
