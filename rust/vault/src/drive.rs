use zeroize::Zeroizing;

use crate::{DataKey, Sealed, VaultError, open, seal};

const BATCH_CONTEXT: &str = "drive/v2";
const PADDING_BLOCK: usize = 64 * 1024;

/// Preserve the v2 format shared with existing web and Android vaults.
pub fn seal_batch(key: &DataKey, json: &[u8]) -> Result<String, VaultError> {
    let box_ = seal(key, json, BATCH_CONTEXT)?;
    let mut wire = serde_json::to_vec(&box_).map_err(|_| VaultError::InvalidEncoding)?;
    let padded = (wire.len() + 1).div_ceil(PADDING_BLOCK) * PADDING_BLOCK;
    wire.resize(padded, b' ');
    String::from_utf8(wire).map_err(|_| VaultError::InvalidEncoding)
}

pub fn open_batch(key: &DataKey, wire: &[u8]) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    let box_: Sealed = serde_json::from_slice(wire).map_err(|_| VaultError::InvalidEncoding)?;
    open(key, &box_, BATCH_CONTEXT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_old_unpadded_batches_and_preserves_padding_in_new_batches() {
        let key = Zeroizing::new([7; 32]);
        let payload = br#"{"kind":"batch","seq":1,"rows":[]}"#;
        let old_box = seal(&key, payload, "drive/v2").unwrap();
        let old_wire = serde_json::to_vec(&old_box).unwrap();
        assert_eq!(&*open_batch(&key, &old_wire).unwrap(), payload);
        let wire = seal_batch(&key, payload).unwrap();
        assert_eq!(wire.len(), PADDING_BLOCK);
        let box_: Sealed = serde_json::from_str(&wire).unwrap();
        assert_eq!(&*open(&key, &box_, "drive/v2").unwrap(), payload);
        assert!(open_batch(&Zeroizing::new([8; 32]), wire.as_bytes()).is_err());
    }
}
