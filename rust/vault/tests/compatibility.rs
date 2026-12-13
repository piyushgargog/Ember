use base64::{Engine, engine::general_purpose::STANDARD};
use ember_vault::{Header, Sealed, VaultError, open, recover, seal, unlock};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    header: Header,
    password: String,
    secret_key: String,
    prf: String,
    recovery_code: String,
    data_key: String,
    record: Sealed,
    record_text: String,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("fixtures/libsodium-v1.json")).unwrap()
}

fn decode<const N: usize>(value: &str) -> [u8; N] {
    STANDARD.decode(value).unwrap().try_into().unwrap()
}

#[test]
fn opens_existing_libsodium_passkey_wrap_and_record() {
    let f = fixture();
    let key = unlock(
        &f.header,
        &f.password,
        &decode(&f.secret_key),
        "synthetic",
        &decode(&f.prf),
    )
    .unwrap();
    assert_eq!(*key, decode::<32>(&f.data_key));
    assert_eq!(
        open(&key, &f.record, "rec/example").unwrap().as_slice(),
        f.record_text.as_bytes()
    );
}

#[test]
fn opens_existing_recovery_wrap_and_rejects_wrong_associated_data() {
    let f = fixture();
    let key = recover(&f.header, &decode(&f.recovery_code)).unwrap();
    assert_eq!(*key, decode::<32>(&f.data_key));
    assert_eq!(
        open(&key, &f.record, "rec/other").unwrap_err(),
        VaultError::Authentication
    );
}

#[test]
fn creates_authenticated_boxes_with_fresh_nonces() {
    let f = fixture();
    let key = recover(&f.header, &decode(&f.recovery_code)).unwrap();
    let a = seal(&key, f.record_text.as_bytes(), "rec/example").unwrap();
    let b = seal(&key, f.record_text.as_bytes(), "rec/example").unwrap();
    assert_ne!(a.n, b.n);
    assert_eq!(
        open(&key, &b, "rec/example").unwrap().as_slice(),
        f.record_text.as_bytes()
    );
}

#[test]
fn rejects_out_of_range_kdf_before_deriving_a_key() {
    let mut f = fixture();
    f.header.kdf.mem = u32::MAX;
    let result = unlock(
        &f.header,
        &f.password,
        &decode(&f.secret_key),
        "synthetic",
        &decode(&f.prf),
    );
    assert_eq!(result.unwrap_err(), VaultError::UnsupportedKdf);
}

#[test]
fn reads_the_authenticated_javascript_backup() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/libsodium-v1.json")).unwrap();
    let mut backup = json!({
        "format": "ember-backup-v2", "exportedAt": 100, "header": fixture["header"],
        "records": [{ "id": "example", "box": fixture["record"], "updatedAt": 1 }], "files": [],
        "auth": "ThEZsj0rRjaisjTGJ8K/J8o1ouD7lDq4W13Y42KFwfU=",
    });
    let recovery = "RC-G20R5-0W4GP-38F24-9HA5R-S3CEH-Y8934-MKJJA-SD5WR-K6D9Q-74XKT-FG";
    let records =
        ember_vault::backup::read_backup(&serde_json::to_vec(&backup).unwrap(), recovery).unwrap();
    assert_eq!(records[0].title, "Migration fixture");
    backup["records"][0]["updatedAt"] = json!(2);
    let result = ember_vault::backup::read_backup(&serde_json::to_vec(&backup).unwrap(), recovery);
    assert!(matches!(result, Err(VaultError::Authentication)));
}
