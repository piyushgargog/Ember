//! Several devices of one vault, one sync place, and everything that can go wrong in between.
mod common;

use common::{Place, device, header, key, object, task, titles};
use ember_core::{Changes, Error, MemoryStore, Record, SharedVault, Store, Vault, sync::Syncer};
use serde_json::{Value, json};

struct Device {
    vault: SharedVault,
    sync: Syncer,
}

impl Device {
    fn new() -> Self {
        let vault = device(&header("vault"), &key(7)).shared();
        Self {
            sync: Syncer::new(vault.clone()),
            vault,
        }
    }
    fn with<T>(&self, step: impl FnOnce(&mut Vault) -> T) -> T {
        step(&mut self.vault.lock().unwrap())
    }
    fn retitle(&self, id: &str, title: &str) {
        self.with(|vault| {
            let mut record: Record = (*vault.records().unwrap()[id]).clone();
            record.insert("title".into(), title.into());
            vault.save(record).unwrap();
        });
    }
}

#[test]
fn edits_travel_and_a_quiet_sync_sends_nothing() {
    let (place, a, b) = (Place::default(), Device::new(), Device::new());
    a.with(|vault| vault.save(task("t", "chai")).unwrap());
    assert_eq!(a.sync.run(&place).unwrap().pushed, 1);
    let first = b.sync.run(&place).unwrap();
    assert_eq!((first.pulled, first.new_records), (1, vec!["t".to_owned()]));
    b.retitle("t", "chai 20");
    b.sync.run(&place).unwrap();
    assert_eq!(a.sync.run(&place).unwrap().pulled, 1);
    assert_eq!(a.with(|vault| titles(vault))["t"], "chai 20");
    let files = place.names().len();
    for device in [&a, &b, &a] {
        let report = device.sync.run(&place).unwrap();
        assert_eq!((report.pulled, report.pushed, report.conflicts), (0, 0, 0));
    }
    assert_eq!(place.names().len(), files);
    // A permanent delete reaches the other device and does not come back.
    b.with(|vault| vault.purge("t").unwrap());
    b.sync.run(&place).unwrap();
    a.sync.run(&place).unwrap();
    assert!(a.with(|vault| titles(vault)).is_empty());
}

#[test]
fn random_offline_edits_end_the_same_everywhere_and_none_is_lost() {
    for seed in 1..=8u64 {
        let mut state = seed;
        let mut random = |below: u64| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) % below
        };
        let place = Place::default();
        let devices = [Device::new(), Device::new(), Device::new()];
        let mut last_edit = Vec::new();
        for step in 0..60 {
            let n = random(3) as usize;
            let on = &devices[n];
            let id = format!("t{}", random(4));
            match random(10) {
                0..=5 => {
                    let title = format!("edit {step} on {n}");
                    on.with(|vault| {
                        let mut record = vault
                            .records()
                            .unwrap()
                            .get(&id)
                            .map_or_else(|| task(&id, ""), |have| (**have).clone());
                        record.insert("title".into(), title.clone().into());
                        vault.save(record).unwrap();
                    });
                    last_edit.retain(|(device, record, _)| (*device, record) != (n, &id));
                    last_edit.push((n, id, title));
                }
                6 => {
                    place.0.lock().unwrap().lose_reply = true;
                    on.sync.run(&place).unwrap();
                    place.0.lock().unwrap().lose_reply = false;
                }
                _ => drop(on.sync.run(&place).unwrap()),
            }
        }
        for _ in 0..3 {
            for device in &devices {
                device.sync.run(&place).unwrap();
            }
        }
        let all = devices[0].with(|vault| titles(vault));
        for device in &devices[1..] {
            assert_eq!(device.with(|vault| titles(vault)), all, "seed {seed}");
        }
        // The newest edit of each record is there, whichever device made it.
        for id in ["t0", "t1", "t2", "t3"] {
            if let Some((.., title)) = last_edit.iter().rfind(|(_, record, _)| record == id) {
                assert!(
                    all.values().any(|have| have.ends_with(title.as_str())),
                    "seed {seed}: {title} was lost"
                );
            }
        }
    }
}

#[test]
fn a_new_snapshot_replaces_old_batches() {
    let (place, a, b) = (Place::default(), Device::new(), Device::new());
    for n in 0..25 {
        a.with(|vault| vault.save(task(&format!("t{n}"), "x")).unwrap());
        a.sync.run(&place).unwrap();
    }
    assert!(place.names().len() < 10, "{:?}", place.names());
    b.sync.run(&place).unwrap();
    assert_eq!(b.with(|vault| titles(vault)).len(), 25);
}

#[test]
fn an_interrupted_upload_is_finished_later_without_doubling() {
    let (place, a) = (Place::default(), Device::new());
    a.with(|vault| vault.save(task("t", "chai")).unwrap());
    a.sync.run(&place).unwrap();
    a.retitle("t", "chai 20");
    place.0.lock().unwrap().offline = true;
    assert!(matches!(a.sync.run(&place), Err(Error::Network(_))));
    place.0.lock().unwrap().offline = false;
    assert_eq!(a.sync.run(&place).unwrap().pushed, 1);
    assert_eq!(
        place
            .names()
            .iter()
            .filter(|name| name.ends_with(".bin"))
            .count(),
        2
    );
}

#[test]
fn another_vault_or_an_edited_header_changes_nothing() {
    let (place, a) = (Place::default(), Device::new());
    a.with(|vault| vault.save(task("t", "chai")).unwrap());
    a.sync.run(&place).unwrap();
    let stranger = device(&header("other vault"), &key(9)).shared();
    assert!(matches!(
        Syncer::new(stranger).run(&place),
        Err(Error::OtherVault)
    ));

    // Someone with access to the server adds a passkey to the header.
    let edited = |place: &Place| {
        let mut state = place.0.lock().unwrap();
        let file = state
            .files
            .values_mut()
            .find(|file| file.0 == "ember-vault.json")
            .unwrap();
        let mut header: Value = serde_json::from_str(&file.1).unwrap();
        header["passkeys"] = json!([{ "credId": "evil", "prfSalt": "", "label": "", "wrapped": { "n": "", "c": "" }, "addedAt": 1 }]);
        file.1 = header.to_string();
    };
    edited(&place);
    a.sync.run(&place).unwrap();
    assert_eq!(
        a.with(|vault| vault.header().unwrap().unwrap()),
        header("vault")
    );
    let state = place.0.lock().unwrap();
    let file = state
        .files
        .values()
        .find(|file| file.0 == "ember-vault.json")
        .unwrap();
    assert!(!file.1.contains("evil"), "the true header is written back");
}

#[test]
fn a_recovery_on_another_device_is_adopted_and_never_undone() {
    let (place, a, b) = (Place::default(), Device::new(), Device::new());
    a.sync.run(&place).unwrap();
    b.sync.run(&place).unwrap();
    let mut recovered = header("vault");
    recovered["salt"] = "new salt".into();
    recovered["epoch"] = 1.into();
    a.with(|vault| {
        let mut store = MemoryStore::default();
        let mut changes = Changes::default();
        for (field, name) in [("deviceId", None), ("header", Some(recovered.clone()))] {
            changes.set_meta(field, name.unwrap_or_else(|| vault.device().into()));
        }
        store.apply(&changes).unwrap();
        *vault = Vault::new(Box::new(store)).unwrap();
        vault.unlock(key(7)).unwrap();
    });
    a.sync.run(&place).unwrap();
    b.sync.run(&place).unwrap();
    b.sync.run(&place).unwrap();
    assert_eq!(b.with(|vault| vault.header().unwrap().unwrap()), recovered);
    a.sync.run(&place).unwrap();
    assert_eq!(a.with(|vault| vault.header().unwrap().unwrap()), recovered);
}

#[test]
fn a_locked_vault_does_not_sync_or_show_anything() {
    let (place, a) = (Place::default(), Device::new());
    a.with(|vault| {
        vault.save(task("t", "chai")).unwrap();
        vault.lock();
        assert!(matches!(vault.records(), Err(Error::Locked)));
        assert!(matches!(vault.save(task("u", "x")), Err(Error::Locked)));
        assert!(matches!(vault.backup(), Err(Error::Locked)));
    });
    assert!(matches!(a.sync.run(&place), Err(Error::Locked)));
    assert!(place.names().is_empty());
}

#[test]
fn undo_puts_back_and_refuses_after_a_newer_edit() {
    let a = Device::new();
    a.with(|vault| {
        vault.save(task("t", "chai")).unwrap();
        let undo = vault.with_undo(|vault| {
            vault.save(task("new", "samosa"))?;
            vault.trash("t")
        });
        let undo = undo.unwrap();
        assert_eq!(vault.live("task").unwrap().count(), 1);
        vault.undo(undo).unwrap();
        let live: Vec<_> = vault
            .live("task")
            .unwrap()
            .map(|record| record["title"].clone())
            .collect();
        assert_eq!(live, ["chai"]);

        // An action that fails halfway leaves nothing behind.
        let failed = vault.with_undo(|vault| {
            vault.trash("t")?;
            Err(Error::invalid("stop"))
        });
        assert!(failed.is_err());
        assert_eq!(vault.live("task").unwrap().count(), 1);
        let undo = vault.with_undo(|vault| vault.trash("t")).unwrap();
        vault.restore("t").unwrap();
        assert!(matches!(vault.undo(undo), Err(Error::Changed)));
    });
}

#[test]
fn stale_saves_are_refused_and_old_trash_is_deleted_for_good() {
    let a = Device::new();
    a.with(|vault| {
        let read = vault.save(task("t", "chai")).unwrap();
        vault.save((*read).clone()).unwrap();
        let expected = read["updatedAt"].as_i64();
        assert!(matches!(
            vault.save_expecting((*read).clone(), expected),
            Err(Error::Changed)
        ));

        let photo = vault.save_file(b"photo").unwrap();
        let mut old = task("old", "x");
        old.extend(object(
            json!({ "deletedAt": 1000, "attachments": [{ "id": photo }] }),
        ));
        vault.save(old).unwrap();
        vault.unlock(key(7)).unwrap();
        assert!(!vault.records().unwrap().contains_key("old"));
        assert!(vault.load_file(&photo).unwrap().is_none());
        assert!(
            vault.store().row("old").unwrap().is_some(),
            "a marker stays for the other devices"
        );
    });
}

#[test]
fn locked_notes_open_once_and_a_failed_one_is_kept() {
    let a = Device::new();
    a.with(|vault| {
        assert!(vault.drop_note("too early", false).is_err());
        vault.ensure_inbox_key().unwrap();
        vault.lock();
        vault.drop_note(" kal doodh ", false).unwrap();
        vault.drop_note("second", false).unwrap();
        vault.unlock(key(7)).unwrap();
        let kept = vault.open_drops(|vault, note| {
            if *note.text == "second" {
                return Err(Error::invalid("not now"));
            }
            let mut record = task(&note.id, &note.text);
            record.insert("createdAt".into(), note.at.into());
            vault.save(record).map(drop)
        });
        assert_eq!((kept.unwrap(), vault.waiting_drops().unwrap()), (1, 1));
        assert_eq!(
            titles(vault).into_values().collect::<Vec<_>>(),
            ["kal doodh"]
        );
    });
}

#[test]
fn the_file_on_disk_holds_no_readable_text() {
    let path = std::env::temp_dir().join(format!("ember-core-test-{}.db", std::process::id()));
    let mut vault = Vault::new(Box::new(
        ember_core::sqlite::SqliteStore::open(&path).unwrap(),
    ))
    .unwrap();
    vault.join(&header("vault")).unwrap();
    vault.unlock(key(7)).unwrap();
    vault.save(task("t", "SECRETWORD in a title")).unwrap();
    vault
        .update_settings(object(json!({ "googleEmail": "SECRETWORD" })))
        .unwrap();
    drop(vault);
    let bytes = std::fs::read(&path).unwrap();
    assert!(bytes.len() > 4096 && !bytes.windows(10).any(|part| part == b"SECRETWORD"));
    let mut again = Vault::new(Box::new(
        ember_core::sqlite::SqliteStore::open(&path).unwrap(),
    ))
    .unwrap();
    again.unlock(key(7)).unwrap();
    assert_eq!(titles(&again)["t"], "SECRETWORD in a title");
    assert_eq!(again.settings().unwrap()["googleEmail"], "SECRETWORD");
    drop(again);
    std::fs::remove_file(&path).unwrap();
}

#[test]
fn a_read_only_sync_writes_nothing_to_the_sync_place() {
    let (place, a, b) = (Place::default(), Device::new(), Device::new());
    a.with(|vault| vault.save(task("t", "chai")).unwrap());
    a.sync.run(&place).unwrap();
    let before = place.0.lock().unwrap().files.clone();
    b.with(|vault| vault.save(task("mine", "local")).unwrap());
    let report = b.sync.pull_only(&place).unwrap();
    assert_eq!((report.pulled, report.pushed), (1, 0));
    assert_eq!(place.0.lock().unwrap().files, before);
    assert_eq!(b.with(|vault| titles(vault)).len(), 2);
    // Once writing is allowed, the waiting change goes out.
    b.sync.run(&place).unwrap();
    a.sync.run(&place).unwrap();
    assert_eq!(a.with(|vault| titles(vault)).len(), 2);
}
