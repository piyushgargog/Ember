//! Quick unlock with Windows Hello: a key in the laptop's security chip signs a fixed text after the user's face,
//! finger or PIN, and the signature becomes the wrapping key. Call these off the main thread: they wait for the user.
use ember_core::{Error, Result, crypto};
use windows::{
    Security::{
        Credentials::{KeyCredential, KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus},
        Cryptography::CryptographicBuffer,
    },
    core::{Array, HSTRING},
};
use zeroize::Zeroizing;

const CHALLENGE: &[u8] = b"ember/desktop/hello/v1";

/// Each profile has its own key, so a test profile cannot replace the real one.
fn name() -> HSTRING {
    HSTRING::from(crate::system::profile())
}

pub type Secret = Zeroizing<[u8; 32]>;

fn failed(error: windows::core::Error) -> Error {
    Error::invalid(format!("Windows Hello did not answer ({})", error.code()))
}

fn check(status: KeyCredentialStatus) -> Result<()> {
    Err(Error::invalid(match status {
        KeyCredentialStatus::Success => return Ok(()),
        KeyCredentialStatus::UserCanceled => "Windows Hello was cancelled",
        KeyCredentialStatus::UserPrefersPassword => "Use your password this time",
        KeyCredentialStatus::NotFound => "Windows Hello is not set up for Ember. Use your password.",
        KeyCredentialStatus::SecurityDeviceLocked => "Windows Hello is locked. Use your password.",
        _ => "Windows Hello did not work. Use your password.",
    }))
}

pub fn supported() -> bool {
    KeyCredentialManager::IsSupportedAsync().and_then(|answer| answer.join()).unwrap_or(false)
}

fn sign(key: &KeyCredential) -> Result<Secret> {
    let challenge = CryptographicBuffer::CreateFromByteArray(CHALLENGE).map_err(failed)?;
    let reply = key.RequestSignAsync(&challenge).and_then(|reply| reply.join()).map_err(failed)?;
    check(reply.Status().map_err(failed)?)?;
    let mut signature = Array::<u8>::new();
    CryptographicBuffer::CopyToByteArray(&reply.Result().map_err(failed)?, &mut signature).map_err(failed)?;
    let secret = crypto::digest(&signature);
    zeroize::Zeroize::zeroize(&mut signature[..]);
    Ok(secret)
}

/// Makes Ember's Windows Hello key. Signs twice: a key that does not give the same answer each time cannot be used.
pub fn enroll() -> Result<Secret> {
    let made = KeyCredentialManager::RequestCreateAsync(&name(), KeyCredentialCreationOption::ReplaceExisting);
    let made = made.and_then(|made| made.join()).map_err(failed)?;
    check(made.Status().map_err(failed)?)?;
    let key = made.Credential().map_err(failed)?;
    let secret = sign(&key)?;
    if secret != sign(&key)? {
        return Err(Error::invalid("This laptop's Windows Hello cannot be used with Ember. Use your password."));
    }
    Ok(secret)
}

pub fn secret() -> Result<Secret> {
    let found = KeyCredentialManager::OpenAsync(&name()).and_then(|found| found.join()).map_err(failed)?;
    check(found.Status().map_err(failed)?)?;
    sign(&found.Credential().map_err(failed)?)
}
