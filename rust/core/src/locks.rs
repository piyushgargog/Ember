//! How this computer opens the vault day to day. These wraps stay on this computer and are never synced.
//!
//! - The device lock (Windows Hello, Touch ID) turns a secret from the system's key store into the wrapping key.
//! - The password lock needs the password *and* a random part kept by the system, so a copied vault file cannot be
//!   guessed at on another machine.
use ember_vault::{DataKey, Kdf, Sealed};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::{Changes, Error, Result, Vault, crypto, json, now_ms};

const DEVICE: &str = "desktopDeviceLock";
const PASSWORD: &str = "desktopPasswordLock";
const DEVICE_PURPOSE: &str = "ember/desktop/device-lock/v1";
const PASSWORD_PURPOSE: &str = "ember/desktop/password-lock/v1";
/// The password is asked for at least this often, so it is not forgotten.
pub const PASSWORD_EVERY: i64 = 14 * 86_400_000;
pub const MIN_PASSWORD_CHARS: usize = 10;
const KDF: Kdf = Kdf {
    ops: 3,
    mem: 256 * 1024 * 1024,
};

#[derive(Serialize, Deserialize)]
struct PasswordLock {
    salt: String,
    kdf: Kdf,
    key: Sealed,
    used: i64,
}

fn wrap(kek: &DataKey, key: &DataKey, purpose: &str) -> Result<Sealed> {
    Ok(ember_vault::seal(kek, &**key, purpose)?)
}

fn unwrap(kek: &DataKey, sealed: &Sealed, purpose: &str) -> Option<DataKey> {
    let key = ember_vault::open(kek, sealed, purpose).ok()?;
    Some(Zeroizing::new(key.as_slice().try_into().ok()?))
}

fn password_kek(password: &str, system_part: &[u8; 32], salt: &str, kdf: &Kdf) -> Result<DataKey> {
    let salt: [u8; 16] = crypto::unb64(salt)?
        .try_into()
        .map_err(|_| Error::Storage("Password lock is damaged".into()))?;
    Ok(ember_vault::derive_pin(password, system_part, &salt, kdf)?)
}

impl Vault {
    /// Sets the password for this computer. The vault must be open.
    pub fn set_password(&mut self, password: &str, system_part: &[u8; 32]) -> Result<()> {
        self.set_password_with(password, system_part, KDF)
    }

    fn set_password_with(
        &mut self,
        password: &str,
        system_part: &[u8; 32],
        kdf: Kdf,
    ) -> Result<()> {
        if password.chars().count() < MIN_PASSWORD_CHARS {
            return Err(Error::invalid(format!(
                "Use at least {MIN_PASSWORD_CHARS} characters"
            )));
        }
        let key = self.key()?;
        let salt = crypto::b64(&*crypto::random::<16>()?);
        let kek = password_kek(password, system_part, &salt, &kdf)?;
        self.save_password_lock(&PasswordLock {
            salt,
            kdf,
            key: wrap(&kek, &key, PASSWORD_PURPOSE)?,
            used: now_ms(),
        })
    }

    fn save_password_lock(&mut self, lock: &PasswordLock) -> Result<()> {
        let mut changes = Changes::default();
        changes.set_meta(PASSWORD, json::value(lock)?);
        self.apply(&changes)
    }

    fn password_lock(&self) -> Result<Option<PasswordLock>> {
        Ok(self
            .store()
            .meta(PASSWORD)?
            .and_then(|lock| serde_json::from_value(lock).ok()))
    }

    pub fn has_password(&self) -> Result<bool> {
        Ok(self.password_lock()?.is_some())
    }

    /// True when the password was last typed too long ago (or the clock was turned back).
    pub fn password_due(&self) -> Result<bool> {
        let age = self.password_lock()?.map(|lock| now_ms() - lock.used);
        Ok(!age.is_some_and(|age| (0..PASSWORD_EVERY).contains(&age)))
    }

    /// Whether this is the password in use, without opening or changing anything.
    pub fn is_password(&self, password: &str, system_part: &[u8; 32]) -> Result<bool> {
        let lock = self
            .password_lock()?
            .ok_or_else(|| Error::invalid("No password is set on this computer"))?;
        let kek = password_kek(password, system_part, &lock.salt, &lock.kdf)?;
        Ok(unwrap(&kek, &lock.key, PASSWORD_PURPOSE).is_some())
    }

    pub fn unlock_with_password(&mut self, password: &str, system_part: &[u8; 32]) -> Result<()> {
        let mut lock = self
            .password_lock()?
            .ok_or_else(|| Error::invalid("No password is set on this computer"))?;
        let kek = password_kek(password, system_part, &lock.salt, &lock.kdf)?;
        let key = unwrap(&kek, &lock.key, PASSWORD_PURPOSE)
            .ok_or_else(|| Error::invalid("Wrong password"))?;
        self.unlock(key)?;
        lock.used = now_ms();
        self.save_password_lock(&lock)
    }

    /// Adds the Windows Hello / Touch ID lock. `secret` is what the system gives after the user's check.
    pub fn set_device_lock(&mut self, secret: &DataKey) -> Result<()> {
        let sealed = wrap(
            &crypto::purpose_key(DEVICE_PURPOSE, secret),
            &self.key()?,
            DEVICE_PURPOSE,
        )?;
        let mut changes = Changes::default();
        changes.set_meta(DEVICE, json::value(&sealed)?);
        self.apply(&changes)
    }

    pub fn remove_device_lock(&mut self) -> Result<()> {
        let mut changes = Changes::default();
        changes.delete_meta(DEVICE);
        self.apply(&changes)
    }

    pub fn has_device_lock(&self) -> Result<bool> {
        Ok(self.store().meta(DEVICE)?.is_some())
    }

    pub fn unlock_with_device(&mut self, secret: &DataKey) -> Result<()> {
        if self.password_due()? {
            return Err(Error::invalid("Type your password this time"));
        }
        let sealed = self
            .store()
            .meta(DEVICE)?
            .and_then(|sealed| serde_json::from_value(sealed).ok());
        let sealed =
            sealed.ok_or_else(|| Error::invalid("This computer's quick unlock is not set up"))?;
        let key = unwrap(
            &crypto::purpose_key(DEVICE_PURPOSE, secret),
            &sealed,
            DEVICE_PURPOSE,
        );
        self.unlock(key.ok_or_else(|| {
            Error::invalid("Quick unlock changed. Use your password, then set it up again.")
        })?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemoryStore;

    const FAST: Kdf = Kdf {
        ops: 1,
        mem: 1024 * 1024,
    };

    #[test]
    fn password_needs_the_system_part_and_device_lock_needs_a_recent_password() {
        let mut vault = Vault::new(Box::<MemoryStore>::default()).unwrap();
        assert!(matches!(
            vault.set_password_with("a long password", &[1; 32], FAST),
            Err(Error::Locked)
        ));
        vault.unlock(Zeroizing::new([7; 32])).unwrap();
        assert!(vault.set_password_with("short", &[1; 32], FAST).is_err());
        vault
            .set_password_with("a long password", &[1; 32], FAST)
            .unwrap();
        vault.set_device_lock(&Zeroizing::new([9; 32])).unwrap();
        vault.lock();
        assert!(
            vault
                .unlock_with_password("a long passwore", &[1; 32])
                .is_err()
        );
        assert!(
            vault
                .unlock_with_password("a long password", &[2; 32])
                .is_err()
        );
        assert!(vault.unlock_with_device(&Zeroizing::new([8; 32])).is_err());
        assert!(!vault.is_open());
        vault
            .unlock_with_password("a long password", &[1; 32])
            .unwrap();
        assert_eq!(*vault.key().unwrap(), [7; 32]);
        vault.lock();
        vault.unlock_with_device(&Zeroizing::new([9; 32])).unwrap();
        assert_eq!(*vault.key().unwrap(), [7; 32]);

        for used in [now_ms() - PASSWORD_EVERY - 1, now_ms() + 86_400_000] {
            let mut lock = vault.password_lock().unwrap().unwrap();
            lock.used = used;
            vault.save_password_lock(&lock).unwrap();
            assert!(
                vault.unlock_with_device(&Zeroizing::new([9; 32])).is_err(),
                "the password must be asked again"
            );
        }
    }
}
