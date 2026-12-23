//! Against a real Ember server on this computer. Skipped unless EMBER_TEST_SERVER (its address) and
//! EMBER_TEST_CODE (its setup code) are set; `node rust/core/tests/local-server.mjs` starts one and runs this.
mod common;

use std::sync::{Arc, Mutex};

use common::{device, header, key, task, titles};
use ember_core::{
    Error, inbox,
    server::{Link, Server, pair},
    sync::{Remote, Syncer, fetch_header},
};

fn connect(address: &str, code: &str, name: &str) -> (Arc<Server>, Arc<Mutex<Vec<Link>>>) {
    let saved = Arc::new(Mutex::new(Vec::new()));
    let keep = saved.clone();
    let server = Server::new(pair(address, code, name).unwrap(), move |link| {
        keep.lock().unwrap().push(link.clone());
        Ok(())
    });
    (Arc::new(server), saved)
}

/// Leaves a made-up vault on the server, for trying the laptop app by hand (`local-server.mjs --serve`).
#[test]
fn leaves_a_made_up_vault() {
    let (Ok(address), Ok(code), Ok(_)) = (
        std::env::var("EMBER_TEST_SERVER"),
        std::env::var("EMBER_TEST_CODE"),
        std::env::var("EMBER_TEST_SEED"),
    ) else {
        return;
    };
    let web: serde_json::Value =
        ember_core::json::parse(include_bytes!("fixtures/from-web.json")).unwrap();
    let recovery = web["recoveryCode"].as_str().unwrap();
    let key = ember_core::header::key_from_recovery(&web["header"], recovery).unwrap();
    let (server, _) = connect(&address, &code, "Phone");
    let vault = device(&web["header"], &key).shared();
    for (id, title) in [("a", "Chai ka saaman lana"), ("b", "दूध लाना")] {
        vault.lock().unwrap().save(task(id, title)).unwrap();
    }
    assert_eq!(Syncer::new(vault).run(&*server).unwrap().pushed, 2);
}

#[test]
fn pairs_signs_in_syncs_and_passes_locked_notes() {
    let (Ok(address), Ok(code)) = (
        std::env::var("EMBER_TEST_SERVER"),
        std::env::var("EMBER_TEST_CODE"),
    ) else {
        return;
    };
    if std::env::var_os("EMBER_TEST_SEED").is_some() {
        return; // that server is for the other test
    }
    let (one, saved) = connect(&address, &code, "Laptop");
    let (two, _) = connect(&address, &code, "Phone");

    // The pairing token works first, then a signed login replaces it for good.
    assert!(one.list().unwrap().is_empty());
    assert!(matches!(fetch_header(&*one), Err(Error::Invalid(_))));
    one.upgrade_login().unwrap();
    let link = saved.lock().unwrap().last().unwrap().clone();
    assert!(link.signed_in && link.sign_seed.is_some());
    one.list().unwrap();
    let old = Server::new(
        Link {
            sign_seed: None,
            signed_in: false,
            ..link.clone()
        },
        |_| Ok(()),
    );
    assert!(
        matches!(old.list(), Err(Error::Server { status: 401, .. })),
        "the pairing token must be retired"
    );
    Server::new(link, |_| Ok(())).list().unwrap(); // after a restart, from the saved link

    // Two computers, one vault.
    let a = device(&header("vault"), &key(7)).shared();
    a.lock()
        .unwrap()
        .save(task("t", "chai 20 ☕ क्षेत्र"))
        .unwrap();
    let photo = a.lock().unwrap().save_file(&vec![42; 300_000]).unwrap();
    assert_eq!(Syncer::new(a.clone()).run(&*one).unwrap().pushed, 1);
    let b = device(&fetch_header(&*two).unwrap(), &key(7)).shared();
    let sync = Syncer::new(b.clone());
    assert_eq!(sync.run(&*two).unwrap().new_records, ["t"]);
    assert_eq!(titles(&b.lock().unwrap())["t"], "chai 20 ☕ क्षेत्र");
    assert_eq!(
        b.lock().unwrap().load_file(&photo).unwrap().unwrap().len(),
        300_000
    );

    // A change on one wakes the other's waiting request.
    let (rev, others) = two.wait(None).unwrap();
    assert!(!others);
    let live = {
        let two = two.clone();
        std::thread::spawn(move || two.wait(Some(rev)).unwrap())
    };
    let mut edit = (*b.lock().unwrap().records().unwrap()["t"]).clone();
    edit.insert("title".into(), "chai 25".into());
    a.lock().unwrap().save(edit).unwrap();
    Syncer::new(a.clone()).run(&*one).unwrap();
    assert!(live.join().unwrap().1);
    sync.run(&*two).unwrap();
    assert_eq!(titles(&b.lock().unwrap())["t"], "chai 25");

    // A note written on the locked laptop reaches the phone, still sealed.
    let publish = |vault: &ember_core::SharedVault, server: &Server| {
        let mut vault = vault.lock().unwrap();
        let pk = vault.ensure_inbox_key().unwrap();
        server
            .publish_inbox_key(
                &pk,
                &inbox::tag(&vault.key().unwrap(), &server.device(), &pk),
            )
            .unwrap();
    };
    publish(&a, &one);
    publish(&b, &two);
    let mut laptop = a.lock().unwrap();
    laptop
        .remember_peers(&one.device(), one.inbox_keys().unwrap())
        .unwrap();
    laptop.lock();
    let peers = laptop.known_peers().unwrap();
    assert_eq!(
        peers
            .iter()
            .map(|peer| peer.name.as_str())
            .collect::<Vec<_>>(),
        ["Phone"]
    );
    one.send_drop(&peers[0], &inbox::seal_for(&peers[0], "kal doodh").unwrap())
        .unwrap();
    let mut phone = b.lock().unwrap();
    for (id, wire, at) in two.waiting_drops().unwrap() {
        phone.keep_remote_drop(&id, &wire, at).unwrap();
        two.remove_drop(&id).unwrap();
    }
    let mut notes = Vec::new();
    phone
        .open_drops(|_, note| {
            notes.push(note.text.to_string());
            Ok(())
        })
        .unwrap();
    assert_eq!(notes, ["kal doodh"]);
    assert!(two.waiting_drops().unwrap().is_empty());

    one.leave().unwrap();
    assert!(one.list().is_err());
}
