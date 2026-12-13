//! Open the legacy, browser-bound unlock envelope after Web Crypto removes its outer seal.

use serde::Deserialize;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{
    DataKey, Header, Kdf, Sealed, VaultError, decode_fixed, derive_kek, derive_pin, open_data_key,
};

const PIN_KDF: Kdf = Kdf {
    ops: 3,
    mem: 64 * 1024 * 1024,
};

#[derive(Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase")]
struct ProtectedData {
    factor: String,
    device_salt: String,
    salt: String,
    #[zeroize(skip)]
    wrapped: Sealed,
}

pub fn unlock_browser_device(
    header: &Header,
    password: &str,
    device_passphrase: &str,
    secret_key: &[u8; 20],
    protected: &[u8],
) -> Result<DataKey, VaultError> {
    if header.v != 1 {
        return Err(VaultError::InvalidHeader);
    }
    let payload: ProtectedData =
        serde_json::from_slice(protected).map_err(|_| VaultError::InvalidEncoding)?;
    let factor = Zeroizing::new(decode_fixed(&payload.factor)?);
    let device_secret = derive_pin(
        device_passphrase,
        &factor,
        &decode_fixed(&payload.device_salt)?,
        &PIN_KDF,
    )?;
    let kek = derive_kek(
        password,
        secret_key,
        &device_secret,
        &decode_fixed(&payload.salt)?,
        &header.kdf,
    )?;
    open_data_key(&kek, &payload.wrapped, "dk/browser")
}
