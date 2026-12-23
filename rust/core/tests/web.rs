//! Replays what the web app made (`app/src/sync/coreParity.test.ts`) and writes files for the web app to read.
mod common;

use common::{Place, device, object, task};
use ember_core::{EncRow, crypto, header, json, sync::Syncer};
use ember_vault::DataKey;
use serde_json::{Value, json};
use zeroize::Zeroizing;

fn fixture() -> (Value, DataKey) {
    let data: Value = json::parse(include_bytes!("fixtures/from-web.json")).unwrap();
    let key = crypto::unb64(data["key"].as_str().unwrap()).unwrap();
    let key = Zeroizing::new(key.try_into().unwrap());
    (data, key)
}

/// Rows in the form the web app's side writes: id order, readable, without a delete's own time.
fn rows(vault: &ember_core::Vault, key: &DataKey) -> Value {
    let rows = vault.store().rows().unwrap();
    Value::Array(
        rows.iter()
            .map(|row| {
                let mut record: Value =
                    crypto::open_json(key, &row.sealed, &format!("rec/{}", row.id)).unwrap();
                if record["purged"] == true {
                    record.as_object_mut().unwrap().shift_remove("updatedAt");
                }
                json!({ "id": row.id, "updatedAt": row.updated_at, "vv": row.vv, "record": record })
            })
            .collect(),
    )
}

#[test]
fn recovery_code_opens_the_vault_and_leaves_the_header_alone() {
    let (data, key) = fixture();
    let code = data["recoveryCode"].as_str().unwrap();
    assert_eq!(
        header::key_from_recovery(&data["header"], code).unwrap(),
        key
    );
    assert!(header::key_from_recovery(&data["header"], &code.replace(&code[6..7], "Z")).is_err());
    let vault = device(&data["header"], &key);
    assert_eq!(vault.header().unwrap().unwrap(), data["header"]);
}

#[test]
fn merges_like_the_web_app() {
    let (data, key) = fixture();
    for (n, case) in data["merges"].as_array().unwrap().iter().enumerate() {
        let list =
            |field: &str| -> Vec<EncRow> { serde_json::from_value(case[field].clone()).unwrap() };
        let mut store = ember_core::sqlite::SqliteStore::in_memory().unwrap();
        let mut start = ember_core::Changes {
            rows: list("before"),
            ..Default::default()
        };
        start.set_meta("deviceId", data["device"].clone());
        ember_core::Store::apply(&mut store, &start).unwrap();
        let mut vault = ember_core::Vault::new(Box::new(store)).unwrap();
        vault.join(&data["header"]).unwrap();
        vault.unlock(key.clone()).unwrap();
        let merged = vault
            .merge(list("incoming"), Vec::new(), Vec::new())
            .unwrap();
        assert_eq!(rows(&vault, &key), case["after"], "case {n}");
        assert_eq!(
            (merged.changed, merged.conflicts),
            (
                case["changed"].as_u64().unwrap() as usize,
                case["conflicts"].as_u64().unwrap() as usize
            ),
            "case {n}"
        );
        // The records in memory are the ones a fresh unlock would show.
        let shown = vault.records().unwrap().clone();
        vault.unlock(key.clone()).unwrap();
        assert_eq!(&shown, vault.records().unwrap(), "case {n}");
    }
}

#[test]
fn syncs_and_restores_what_the_web_app_wrote() {
    let (data, key) = fixture();
    let place = Place::default();
    for file in data["drive"]["files"].as_array().unwrap() {
        place.put(
            file["id"].as_str().unwrap(),
            file["name"].as_str().unwrap(),
            file["body"].as_str().unwrap(),
        );
    }
    let vault = device(&ember_core::sync::fetch_header(&place).unwrap(), &key).shared();
    let sync = Syncer::new(vault.clone());
    let report = sync.run(&place).unwrap();
    assert_eq!((report.conflicts, report.unreadable), (0, 0));
    {
        let vault = vault.lock().unwrap();
        assert_eq!(rows(&vault, &key), data["drive"]["rows"]);
        assert_eq!(
            &**vault
                .load_file(data["drive"]["file"].as_str().unwrap())
                .unwrap()
                .unwrap(),
            b"receipt"
        );
        assert_eq!(vault.header().unwrap().unwrap(), data["header"]);
    }
    let again = sync.run(&place).unwrap();
    assert_eq!((again.pulled, again.pushed), (0, 0));

    let mut restored = device(&data["header"], &key);
    let backup = data["backup"].as_str().unwrap();
    restored.restore_backup(backup.as_bytes()).unwrap();
    assert_eq!(rows(&restored, &key), data["drive"]["rows"]);
    let edited = backup.replacen("\"updatedAt\":1", "\"updatedAt\":2", 1);
    assert_ne!(edited, backup);
    assert!(
        device(&data["header"], &key)
            .restore_backup(edited.as_bytes())
            .is_err()
    );
}

#[test]
fn opens_the_web_apps_locked_inbox() {
    let (data, key) = fixture();
    let inbox = &data["inbox"];
    let mut store = ember_core::MemoryStore::default();
    let mut start = ember_core::Changes::default();
    start.set_meta("inboxKey", inbox["key"].clone());
    start.set_meta("inboxDrops", inbox["drops"].clone());
    ember_core::Store::apply(&mut store, &start).unwrap();
    let mut vault = ember_core::Vault::new(Box::new(store)).unwrap();
    vault.unlock(key.clone()).unwrap();
    let pk = vault.ensure_inbox_key().unwrap();
    assert_eq!(
        ember_core::inbox::tag(&key, "server-device", &pk),
        inbox["tag"].as_str().unwrap()
    );
    let mut notes = Vec::new();
    let kept = vault.open_drops(|_, note| {
        notes.push(json!({ "text": *note.text, "id": note.id, "shared": note.shared }));
        Ok(())
    });
    assert_eq!((kept.unwrap(), vault.waiting_drops().unwrap()), (0, 0));
    assert_eq!(Value::Array(notes), inbox["notes"]);
}

/// `EMBER_WRITE_FIXTURES=1 cargo test -p ember-core --test web` renews the file the web app's test reads.
#[test]
fn writes_files_for_the_web_app() {
    if std::env::var_os("EMBER_WRITE_FIXTURES").is_none() {
        return;
    }
    let (data, key) = fixture();
    let place = Place::default();
    let vault = device(&data["header"], &key).shared();
    let sync = Syncer::new(vault.clone());
    let edit = |step: &mut dyn FnMut(&mut ember_core::Vault)| step(&mut vault.lock().unwrap());
    edit(&mut |vault| {
        for (n, title) in [
            "chai 20",
            "क्षेत्र वाला काम",
            "Ramesh 😀 \"500\"\n\u{2028}",
            "delete me",
        ]
        .iter()
        .enumerate()
        {
            vault.save(task(&format!("core{n}"), title)).unwrap();
        }
    });
    sync.run(&place).unwrap();
    let mut attachment = String::new();
    edit(&mut |vault| {
        let mut chai = (*vault.records().unwrap()["core0"]).clone();
        chai.extend(object(json!({ "title": "chai 25", "amount": 80.55 })));
        vault.save(chai).unwrap();
        vault.purge("core3").unwrap();
        attachment = vault.save_file(b"receipt").unwrap();
    });
    sync.run(&place).unwrap();
    let state = place.0.lock().unwrap();
    let files: Vec<_> = state.files.iter().map(|(id, (name, body, rev))| {
        json!({ "id": id, "name": name, "body": body.trim_end(), "modifiedTime": Place::time(*rev) })
    }).collect();
    let vault = vault.lock().unwrap();
    let records = Value::Object(
        vault
            .records()
            .unwrap()
            .iter()
            .map(|(id, record)| (id.clone(), Value::Object((**record).clone())))
            .collect(),
    );
    let made = json!({ "key": data["key"], "header": data["header"], "files": files, "records": records, "deleted": "core3",
        "attachment": attachment, "backup": vault.backup().unwrap() });
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/from-core.json");
    std::fs::write(path, serde_json::to_string_pretty(&made).unwrap() + "\n").unwrap();
}
