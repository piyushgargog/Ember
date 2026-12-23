mod common;

use common::{device, header, key};
use ember_core::space::{self, Entry, EntryKind};

fn entry(value: &str) -> Entry {
    Entry {
        kind: EntryKind::Variable,
        name: "API_KEY".into(),
        value: value.into(),
    }
}

#[test]
fn entries_need_the_second_passphrase() {
    let mut vault = device(&header("vault"), &key(7));
    assert!(!vault.has_space().unwrap());
    let own = space::key(&key(7), "a long enough passphrase").unwrap();
    vault.check_space(&own).unwrap();
    vault.save_space_entry(&own, &entry("one"), None).unwrap();

    let saved = vault.live("vault").unwrap().next().unwrap().clone();
    let shown = serde_json::to_string(&*saved).unwrap();
    assert!(!shown.contains("API_KEY") && saved["secret"] == true);
    assert_eq!(space::read(&own, &saved).unwrap().value, "one");

    let other = space::key(&key(7), "another long passphrase").unwrap();
    assert!(vault.check_space(&other).is_err() && space::read(&other, &saved).is_err());
    assert!(space::key(&key(7), "too short").is_err());

    // An edit keeps the record, and an edit made from an old copy is refused.
    vault
        .save_space_entry(&own, &entry("two"), Some(&saved))
        .unwrap();
    assert_eq!(vault.live("vault").unwrap().count(), 1);
    let now = vault.live("vault").unwrap().next().unwrap().clone();
    assert_eq!(space::read(&own, &now).unwrap().value, "two");
    assert!(
        vault
            .save_space_entry(&own, &entry("three"), Some(&saved))
            .is_err()
    );
}
