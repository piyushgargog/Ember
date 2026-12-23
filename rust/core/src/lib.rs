//! Ember's shared core: storage, unlock, sync and the locked inbox, on top of the formats in `ember-vault`.
//!
//! It works on the same encrypted rows, sync files and backups as the web and Android apps. Records stay JSON
//! objects, so a field written by a newer Ember is kept even when this version does not know it.
#![forbid(unsafe_code)]

pub mod actions;
pub mod agenda;
pub mod ai;
pub mod backup;
pub mod crypto;
mod error;
pub mod every;
pub mod every_slots;
pub mod expiry;
pub mod format;
pub mod header;
pub mod inbox;
pub mod json;
mod jsval;
pub mod locks;
pub mod merge;
pub mod parse;
pub mod password_health;
pub mod reminders;
pub mod ring;
pub mod search;
#[cfg(feature = "net")]
pub mod server;
pub mod space;
#[cfg(feature = "sqlite")]
pub mod sqlite;
pub mod store;
pub mod subscriptions;
pub mod sync;
pub mod today;
pub mod udhaar;
pub mod update;
pub mod vault;

pub use ember_vault::DataKey;
pub use error::{Error, Result};
pub use store::{Changes, EncFile, EncRow, MemoryStore, Store};
pub use vault::{Record, SharedVault, Vault};

/// Milliseconds since 1970, like `Date.now()`.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |time| time.as_millis() as i64)
}
