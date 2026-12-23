//! Weak and reused passwords (`app/src/lib/passwordHealth.ts`). Checked only in memory, on this device.
use std::{collections::HashMap, sync::LazyLock};

use regex::Regex;
use zeroize::Zeroizing;

use crate::{
    Record,
    jsval::{show, string, truthy},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordIssue {
    Reused,
    Weak,
}

impl PasswordIssue {
    pub fn label(self) -> &'static str {
        match self {
            Self::Reused => "reused",
            Self::Weak => "weak",
        }
    }
}

static COMMON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i-u:password|passw0rd|qwerty|qwertyuiop|asdfgh|iloveyou|admin|welcome|letmein|abc123|111111|123123|000000|1234567890?|12345678?9?|987654321?)[0-9]*$")
        .expect("fixed pattern")
});

/// Short, very common, one kind of character under 16 long, or under 12 long with fewer than three kinds.
pub fn weak_password(password: &str) -> bool {
    // Lengths count UTF-16 units, as JavaScript does.
    let units = Zeroizing::new(password.encode_utf16().collect::<Vec<u16>>());
    let length = units.len();
    if length < 8 || COMMON.is_match(password) {
        return true;
    }
    let first = units[0];
    let line_break = matches!(first, 0x0A | 0x0D | 0x2028 | 0x2029);
    if !line_break && units.iter().all(|unit| *unit == first) {
        return true;
    }
    let kinds = [
        password.chars().any(|c| c.is_ascii_lowercase()),
        password.chars().any(|c| c.is_ascii_uppercase()),
        password.chars().any(|c| c.is_ascii_digit()),
        password.chars().any(|c| !c.is_ascii_alphanumeric()),
    ]
    .into_iter()
    .filter(|has| *has)
    .count();
    (kinds == 1 && length < 16) || (length < 12 && kinds < 3)
}

/// The issues of each item that has any, by record id, in the order first found.
pub fn password_issues<'a>(
    items: impl IntoIterator<Item = &'a Record>,
) -> Vec<(String, Vec<PasswordIssue>)> {
    let mut groups: Vec<(&str, Vec<String>)> = Vec::new();
    let mut by_password = HashMap::new();
    for item in items {
        let password = string(item, "password");
        if truthy(item.get("secureSpace")) || password.is_empty() {
            continue;
        }
        let at = *by_password.entry(password).or_insert_with(|| {
            groups.push((password, Vec::new()));
            groups.len() - 1
        });
        groups[at].1.push(show(item.get("id")));
    }
    let mut out: Vec<(String, Vec<PasswordIssue>)> = Vec::new();
    for (password, ids) in groups {
        let mut found = Vec::new();
        if ids.len() > 1 {
            found.push(PasswordIssue::Reused);
        }
        if weak_password(password) {
            found.push(PasswordIssue::Weak);
        }
        if found.is_empty() {
            continue;
        }
        for id in ids {
            match out.iter_mut().find(|(have, _)| *have == id) {
                Some(entry) => entry.1 = found.clone(),
                None => out.push((id, found.clone())),
            }
        }
    }
    out
}
