//! The locked inbox: text written while Ember is locked is sealed to this device's post-quantum hybrid key and opens
//! only after unlock (`app/src/lib/inbox.ts`). Other devices of the vault can drop text here through the server.
use ember_vault::{DataKey, Sealed, pq};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::{Changes, Error, Result, Store, Vault, crypto, json, now_ms};

const KEY: &str = "inboxKey";
const DROPS: &str = "inboxDrops";
const PEERS: &str = "inboxPeers";
const KEY_PURPOSE: &str = "ember/inbox/key/v1";
const TAG_PURPOSE: &str = "ember/inbox/pk-tag/v1";
const MAX_DROPS: usize = 50;
pub const MAX_DROP_CHARS: usize = 4000;

#[derive(Serialize, Deserialize)]
struct InboxKey {
    pk: String,
    sk: Sealed,
}

#[derive(Clone, Serialize, Deserialize)]
struct Drop {
    id: String,
    at: i64,
    w: String,
    purpose: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    shared: bool,
}

/// Another device of this vault, with an inbox key that was checked against the vault key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    pub device: String,
    pub name: String,
    pub pk: String,
}

#[derive(Deserialize)]
pub struct ListedKey {
    pub device: String,
    #[serde(default)]
    pub name: String,
    pub pk: String,
    pub tag: String,
}

/// One opened drop. The id is the same each time for the same drop, so a note is never added twice. It comes from the
/// sealed bytes, not from the server's id, so a server cannot aim a note at a record that exists.
pub struct Note {
    pub id: String,
    pub text: Zeroizing<String>,
    pub at: i64,
    /// Text another app shared: shown for review, not added by itself.
    pub shared: bool,
}

fn read<T: serde::de::DeserializeOwned>(store: &dyn Store, key: &str) -> Result<Option<T>> {
    let value = store.meta(key)?;
    value
        .map(|value| {
            serde_json::from_value(value).map_err(|_| Error::Storage(format!("{key} is damaged")))
        })
        .transpose()
}

fn drops(store: &dyn Store) -> Result<Vec<Drop>> {
    Ok(read(store, DROPS)?.unwrap_or_default())
}

/// The web app counts characters in UTF-16 units, so the same text is cut at the same place.
fn clean(text: &str) -> Zeroizing<String> {
    let mut units = 0;
    let fits = text.trim().chars().take_while(|letter| {
        units += letter.len_utf16();
        units <= MAX_DROP_CHARS
    });
    Zeroizing::new(fits.collect())
}

fn key_tag(key: &DataKey, device: &str, pk: &str) -> (DataKey, String) {
    (
        crypto::purpose_key(TAG_PURPOSE, key),
        format!("{device}\n{pk}"),
    )
}

/// Proves to the vault's other devices that `pk` belongs to `device`.
pub fn tag(key: &DataKey, device: &str, pk: &str) -> String {
    let (key, text) = key_tag(key, device, pk);
    crypto::tag(&key, text.as_bytes())
}

/// Seals text for another device's checked key. Works while locked.
pub fn seal_for(peer: &Peer, text: &str) -> Result<String> {
    Ok(crypto::b64(&pq::inbox_seal(
        &crypto::unb64(&peer.pk)?,
        clean(text).as_bytes(),
        "remote",
    )?))
}

impl Vault {
    /// Makes this device's inbox key on the first unlock. Returns the public key.
    pub fn ensure_inbox_key(&mut self) -> Result<String> {
        if let Some(have) = read::<InboxKey>(self.store(), KEY)? {
            return Ok(have.pk);
        }
        let seed = pq::new_seed()?;
        let pk = crypto::b64(&pq::inbox_public(&seed)?);
        let sk = ember_vault::seal(&self.key()?, &*seed, KEY_PURPOSE)?;
        self.set(KEY, &InboxKey { pk: pk.clone(), sk })?;
        Ok(pk)
    }

    fn set(&mut self, key: &str, value: &impl Serialize) -> Result<()> {
        let mut changes = Changes::default();
        changes.set_meta(key, json::value(value)?);
        self.apply(&changes)
    }

    fn add_drop(&mut self, drop: Drop) -> Result<()> {
        let mut list = drops(self.store())?;
        if list.iter().any(|have| have.id == drop.id) {
            return Ok(());
        }
        if list.len() >= MAX_DROPS {
            return Err(Error::invalid(format!(
                "The locked inbox already holds {MAX_DROPS} notes. Unlock Ember to empty it."
            )));
        }
        list.push(drop);
        self.set(DROPS, &list)
    }

    /// Seals text to this device's own inbox. Works while locked; the text itself never touches the disk.
    pub fn drop_note(&mut self, text: &str, shared: bool) -> Result<()> {
        let key = read::<InboxKey>(self.store(), KEY)?;
        let key = key.ok_or_else(|| {
            Error::invalid("Unlock Ember once on this device to turn on the locked inbox.")
        })?;
        let text = clean(text);
        if text.is_empty() {
            return Ok(());
        }
        let wire = pq::inbox_seal(&crypto::unb64(&key.pk)?, text.as_bytes(), "local")?;
        self.add_drop(Drop {
            id: crypto::random_id::<12>()?,
            at: now_ms(),
            w: crypto::b64(&wire),
            purpose: "local".into(),
            shared,
        })
    }

    /// Keeps a sealed drop from another device until the next unlock.
    pub fn keep_remote_drop(&mut self, id: &str, wire: &str, at: i64) -> Result<()> {
        self.add_drop(Drop {
            id: id.into(),
            at,
            w: wire.into(),
            purpose: "remote".into(),
            shared: false,
        })
    }

    pub fn waiting_drops(&self) -> Result<usize> {
        Ok(drops(self.store())?.len())
    }

    /// Opens every drop, oldest first, and hands it to `add`. A drop leaves the inbox only after `add` saved it; one
    /// that cannot be opened or saved is kept. Returns how many were kept.
    pub fn open_drops(
        &mut self,
        mut add: impl FnMut(&mut Self, Note) -> Result<()>,
    ) -> Result<usize> {
        let key = self.key()?;
        let mut list = drops(self.store())?;
        let Some(inbox) = read::<InboxKey>(self.store(), KEY)?.filter(|_| !list.is_empty()) else {
            return Ok(0);
        };
        let seed = ember_vault::open(&key, &inbox.sk, KEY_PURPOSE)?;
        let seed: Zeroizing<[u8; 32]> = Zeroizing::new(
            seed.as_slice()
                .try_into()
                .map_err(|_| Error::Storage("Inbox key is damaged".into()))?,
        );
        list.sort_by_key(|drop| drop.at);
        let mut kept = 0;
        for drop in list {
            let note = crypto::unb64(&drop.w).and_then(|wire| {
                let text = pq::inbox_open(&seed, &wire, &drop.purpose)?;
                let text =
                    std::str::from_utf8(&text).map_err(|_| Error::invalid("Unreadable note"))?;
                Ok(Note {
                    id: crypto::stable_id_for(&wire, "ember/inbox/record/v1"),
                    text: Zeroizing::new(text.to_owned()),
                    at: drop.at.min(now_ms()),
                    shared: drop.shared,
                })
            });
            if note.and_then(|note| add(self, note)).is_err() {
                kept += 1;
                continue;
            }
            let rest: Vec<Drop> = drops(self.store())?
                .into_iter()
                .filter(|have| have.id != drop.id)
                .collect();
            self.set(DROPS, &rest)?;
        }
        Ok(kept)
    }

    /// Keeps only the keys whose tag checks out, so the server cannot slip in its own.
    pub fn remember_peers(
        &mut self,
        this_device: &str,
        listed: Vec<ListedKey>,
    ) -> Result<Vec<Peer>> {
        let key = self.key()?;
        let good: Vec<Peer> = listed
            .into_iter()
            .filter(|peer| {
                let (key, text) = key_tag(&key, &peer.device, &peer.pk);
                peer.device != this_device && crypto::tag_matches(&key, text.as_bytes(), &peer.tag)
            })
            .map(|peer| Peer {
                device: peer.device,
                name: peer.name,
                pk: peer.pk,
            })
            .collect();
        self.set(PEERS, &good)?;
        Ok(good)
    }

    pub fn known_peers(&self) -> Result<Vec<Peer>> {
        Ok(read(self.store(), PEERS)?.unwrap_or_default())
    }
}
