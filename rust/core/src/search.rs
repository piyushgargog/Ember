//! Search over all records (`app/src/lib/search.ts`).
use serde_json::Value;

use crate::{
    Record,
    jsval::{num, show, space, string, truthy},
};

pub const SEARCH_LIMIT: usize = 40;

/// A field, or nothing when it is absent (`value ?? ''`).
fn optional(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        value => show(value),
    }
}

fn joined<'a>(values: impl Iterator<Item = Option<&'a Value>>) -> String {
    values.map(optional).collect::<Vec<_>>().join(" ")
}

/// Text that search may look at. Passwords, ID numbers, the bodies of secret notes and Secure Space entries are
/// never searched, so typing a password never reveals where it is used.
pub fn searchable_text(record: &Record) -> Option<String> {
    let title = || show(record.get("title"));
    let field = |name| optional(record.get(name));
    let list = |name| record.get(name).and_then(Value::as_array);
    Some(match string(record, "type") {
        "task" | "bill" => format!("{} {}", title(), field("notes")),
        "note" => {
            let tags = joined(list("tags").into_iter().flatten().map(Some));
            let text = if truthy(record.get("secret")) {
                String::new()
            } else {
                let checks = list("checklist").into_iter().flatten();
                format!(
                    "{} {}",
                    show(record.get("body")),
                    joined(checks.map(|check| check.get("text")))
                )
            };
            format!("{} {tags} {text}", title())
        }
        "date" => format!(
            "{} {} {}",
            title(),
            show(record.get("kind")),
            field("notes")
        ),
        "vault" if truthy(record.get("secureSpace")) => return None,
        "vault" => format!("{} {} {}", title(), field("username"), field("url")),
        "item" => format!(
            "{} {} {}",
            title(),
            show(record.get("place")),
            field("notes")
        ),
        "expense" => format!(
            "{} {} {}",
            title(),
            show(record.get("category")),
            field("person")
        ),
        "med" => format!(
            "{} {} {}",
            show(record.get("name")),
            field("dose"),
            field("notes")
        ),
        _ => return None,
    })
}

/// Records that contain every word, title matches first, then the most recently changed.
pub fn search_records<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    query: &str,
    limit: usize,
) -> Vec<&'a Record> {
    let query = query.to_lowercase();
    let words: Vec<&str> = query.split(space).filter(|word| !word.is_empty()).collect();
    let Some(first) = words.first() else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for record in records {
        if truthy(record.get("deletedAt")) {
            continue;
        }
        let Some(text) = searchable_text(record).map(|text| text.to_lowercase()) else {
            continue;
        };
        if text.is_empty() || !words.iter().all(|word| text.contains(word)) {
            continue;
        }
        let field = if string(record, "type") == "med" {
            "name"
        } else {
            "title"
        };
        let title = string(record, field).to_lowercase();
        let score = 2 * u8::from(title.starts_with(first))
            + u8::from(words.iter().all(|word| title.contains(word)));
        hits.push((score, num(record.get("updatedAt")), record));
    }
    hits.sort_by(|a, b| {
        let newer = (b.1 - a.1).partial_cmp(&0.0);
        b.0.cmp(&a.0)
            .then(newer.unwrap_or(std::cmp::Ordering::Equal))
    });
    hits.into_iter().take(limit).map(|hit| hit.2).collect()
}
