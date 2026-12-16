//! Post-quantum hybrid crypto (libcrux, formally verified where libcrux is).
//!
//! - Inbox sealing: X-Wing KEM (X25519 + ML-KEM-768, draft-connolly-cfrg-xwing-kem-06), then
//!   XChaCha20-Poly1305 under a BLAKE2b-derived key. Breaking it needs both X25519 and ML-KEM broken.
//! - Signatures: ML-DSA-65 (FIPS 204) and Ed25519 over the same message; a signature is valid only
//!   when both halves verify.
//!
//! Every key pair comes from one 32-byte seed, so a device stores (and wipes) only the seed.

use libcrux_ml_dsa::ml_dsa_65;
use libcrux_ml_kem::mlkem768;
use zeroize::Zeroizing;

use crate::{VaultError, decrypt, domain_key, encrypt};

/// X-Wing public key: ML-KEM-768 (1184) + X25519 (32).
pub const INBOX_PUBLIC_LEN: usize = 1216;
/// X-Wing ciphertext: ML-KEM-768 (1088) + X25519 (32).
pub const INBOX_CT_LEN: usize = 1120;
/// ML-DSA-65 verification key (1952) + Ed25519 public key (32).
pub const SIGN_PUBLIC_LEN: usize = 1952 + 32;
/// ML-DSA-65 signature (3309) + Ed25519 signature (64).
pub const SIGNATURE_LEN: usize = 3309 + 64;

const INBOX_VERSION: u8 = 1;
const ML_DSA_PK: usize = 1952;
const ML_DSA_SIG: usize = 3309;

fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>, VaultError> {
    let mut out = Zeroizing::new([0u8; N]);
    getrandom::fill(&mut *out).map_err(|_| VaultError::Randomness)?;
    Ok(out)
}

/// A fresh 32-byte seed for an inbox or signing key pair.
pub fn new_seed() -> Result<Zeroizing<[u8; 32]>, VaultError> {
    random::<32>()
}

/// X-Wing key expansion (draft 06, section 5.2): SHAKE256(seed, 96) → ML-KEM-768 keys ‖ X25519 secret.
struct InboxKeys {
    ml: mlkem768::MlKem768KeyPair,
    x_secret: Zeroizing<[u8; 32]>,
    x_public: [u8; 32],
}

fn inbox_keys(seed: &[u8; 32]) -> InboxKeys {
    let expanded = Zeroizing::new(libcrux_sha3::shake256::<96>(seed));
    let mut ml_seed = [0u8; 64];
    ml_seed.copy_from_slice(&expanded[..64]);
    let ml = mlkem768::generate_key_pair(ml_seed); // wipes ml_seed
    let mut x_secret = Zeroizing::new([0u8; 32]);
    x_secret.copy_from_slice(&expanded[64..]);
    libcrux_curve25519::clamp(&mut x_secret);
    let mut x_public = [0u8; 32];
    libcrux_curve25519::secret_to_public(&mut x_public, &x_secret);
    InboxKeys {
        ml,
        x_secret,
        x_public,
    }
}

/// X-Wing combiner: SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ "\\.//^\\").
fn combiner(ss_m: &[u8], ss_x: &[u8], ct_x: &[u8], pk_x: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut input = Zeroizing::new(Vec::with_capacity(32 * 4 + 6));
    for part in [
        ss_m,
        ss_x,
        ct_x,
        pk_x,
        &[0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c],
    ] {
        input.extend_from_slice(part);
    }
    Zeroizing::new(libcrux_sha3::sha256(&input))
}

/// The inbox public key for a seed (anyone holding it can seal to this device).
pub fn inbox_public(seed: &[u8; 32]) -> Result<Vec<u8>, VaultError> {
    let keys = inbox_keys(seed);
    let mut out = keys.ml.pk().to_vec();
    out.extend_from_slice(&keys.x_public);
    Ok(out)
}

fn inbox_ad(purpose: &str, ct: &[u8]) -> Vec<u8> {
    let mut ad = Vec::with_capacity(32 + purpose.len() + ct.len());
    ad.extend_from_slice(b"ember/inbox/v1/");
    ad.extend_from_slice(purpose.as_bytes());
    ad.push(0);
    ad.extend_from_slice(ct);
    ad
}

/// X-Wing encapsulation with caller-supplied randomness (m ‖ ek_X). Returns (shared secret, ct_M ‖ ct_X).
#[doc(hidden)]
pub fn xwing_encapsulate(
    public: &[u8],
    eseed: &[u8; 64],
) -> Result<(Zeroizing<[u8; 32]>, Vec<u8>), VaultError> {
    if public.len() != INBOX_PUBLIC_LEN {
        return Err(VaultError::InvalidEncoding);
    }
    let pk_m: [u8; 1184] = public[..1184]
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let pk_x: [u8; 32] = public[1184..]
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let pk_m = mlkem768::MlKem768PublicKey::from(pk_m);
    if !mlkem768::validate_public_key(&pk_m) {
        return Err(VaultError::InvalidEncoding);
    }
    let mut m = [0u8; 32];
    m.copy_from_slice(&eseed[..32]);
    let (ct_m, ss_m) = mlkem768::encapsulate(&pk_m, m); // wipes m
    let mut ek_x = Zeroizing::new([0u8; 32]);
    ek_x.copy_from_slice(&eseed[32..]);
    libcrux_curve25519::clamp(&mut ek_x);
    let mut ct_x = [0u8; 32];
    libcrux_curve25519::secret_to_public(&mut ct_x, &ek_x);
    let mut ss_x = Zeroizing::new([0u8; 32]);
    libcrux_curve25519::ecdh(&mut ss_x, &pk_x, &ek_x).map_err(|_| VaultError::InvalidEncoding)?;
    let ss = combiner(ss_m.as_slice(), &*ss_x, &ct_x, &pk_x);
    let mut ct = ct_m.as_slice().to_vec();
    ct.extend_from_slice(&ct_x);
    Ok((ss, ct))
}

/// Seals `plaintext` to an inbox public key.
/// Wire: version (1) ‖ X-Wing ciphertext (1120) ‖ nonce (24) ‖ XChaCha20-Poly1305 ciphertext.
pub fn inbox_seal(public: &[u8], plaintext: &[u8], purpose: &str) -> Result<Vec<u8>, VaultError> {
    if public.len() != INBOX_PUBLIC_LEN {
        return Err(VaultError::InvalidEncoding);
    }
    let eseed = random::<64>()?;
    let (ss, ct) = xwing_encapsulate(public, &eseed)?;
    let key = domain_key(b"ember/inbox/v1", &*ss);
    let nonce = random::<24>()?;
    let sealed = encrypt(&key, &nonce, plaintext, &inbox_ad(purpose, &ct))?;
    let mut wire = Vec::with_capacity(1 + ct.len() + 24 + sealed.len());
    wire.push(INBOX_VERSION);
    wire.extend_from_slice(&ct);
    wire.extend_from_slice(&*nonce);
    wire.extend_from_slice(&sealed);
    Ok(wire)
}

/// Opens an inbox drop with the device's seed. Any change to any byte fails.
pub fn inbox_open(
    seed: &[u8; 32],
    wire: &[u8],
    purpose: &str,
) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    if wire.len() < 1 + INBOX_CT_LEN + 24 + 16 || wire[0] != INBOX_VERSION {
        return Err(VaultError::InvalidEncoding);
    }
    let ct = &wire[1..1 + INBOX_CT_LEN];
    let nonce: [u8; 24] = wire[1 + INBOX_CT_LEN..1 + INBOX_CT_LEN + 24]
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let sealed = &wire[1 + INBOX_CT_LEN + 24..];
    let keys = inbox_keys(seed);
    let ct_m: [u8; 1088] = ct[..1088]
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let ct_x: [u8; 32] = ct[1088..]
        .try_into()
        .map_err(|_| VaultError::InvalidEncoding)?;
    let ss_m = mlkem768::decapsulate(
        keys.ml.private_key(),
        &mlkem768::MlKem768Ciphertext::from(ct_m),
    );
    let mut ss_x = Zeroizing::new([0u8; 32]);
    libcrux_curve25519::ecdh(&mut ss_x, &ct_x, &keys.x_secret)
        .map_err(|_| VaultError::Authentication)?;
    let ss = combiner(ss_m.as_slice(), &*ss_x, &ct_x, &keys.x_public);
    let key = domain_key(b"ember/inbox/v1", &*ss);
    decrypt(&key, &nonce, sealed, &inbox_ad(purpose, ct))
}

struct SignKeys {
    ml: ml_dsa_65::MLDSA65KeyPair,
    ed_secret: Zeroizing<[u8; 32]>,
    ed_public: [u8; 32],
}

fn sign_keys(seed: &[u8; 32]) -> SignKeys {
    let ml_seed = domain_key(b"ember/sig/v1/ml-dsa-65", seed);
    let ed_secret = domain_key(b"ember/sig/v1/ed25519", seed);
    let mut ed_public = [0u8; 32];
    libcrux_ed25519::secret_to_public(&mut ed_public, &ed_secret);
    SignKeys {
        ml: ml_dsa_65::generate_key_pair(*ml_seed),
        ed_secret,
        ed_public,
    }
}

/// ML-DSA context (FIPS 204 allows up to 255 bytes) and the Ed25519 message prefix.
fn context(purpose: &str) -> Result<Vec<u8>, VaultError> {
    let mut ctx = b"ember/sig/v1/".to_vec();
    ctx.extend_from_slice(purpose.as_bytes());
    if ctx.len() > 255 {
        return Err(VaultError::InvalidEncoding);
    }
    Ok(ctx)
}

fn ed_message(ctx: &[u8], message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + ctx.len() + message.len());
    out.push(ctx.len() as u8);
    out.extend_from_slice(ctx);
    out.extend_from_slice(message);
    out
}

/// The hybrid verification key: ML-DSA-65 key ‖ Ed25519 key.
pub fn sign_public(seed: &[u8; 32]) -> Vec<u8> {
    let keys = sign_keys(seed);
    let mut out = keys.ml.verification_key.as_slice().to_vec();
    out.extend_from_slice(&keys.ed_public);
    out
}

/// Signs `message` for `purpose` (e.g. "device-login"). Output: ML-DSA-65 sig ‖ Ed25519 sig.
pub fn hybrid_sign(seed: &[u8; 32], purpose: &str, message: &[u8]) -> Result<Vec<u8>, VaultError> {
    let ctx = context(purpose)?;
    let keys = sign_keys(seed);
    let hedge = random::<32>()?;
    let ml = ml_dsa_65::sign(&keys.ml.signing_key, message, &ctx, *hedge)
        .map_err(|_| VaultError::Authentication)?;
    let ed = libcrux_ed25519::sign(&ed_message(&ctx, message), &keys.ed_secret)
        .map_err(|_| VaultError::Authentication)?;
    let mut out = ml.as_slice().to_vec();
    out.extend_from_slice(&ed);
    Ok(out)
}

/// True only when both the ML-DSA-65 and the Ed25519 signature verify.
pub fn hybrid_verify(public: &[u8], purpose: &str, message: &[u8], signature: &[u8]) -> bool {
    let Ok(ctx) = context(purpose) else {
        return false;
    };
    if public.len() != SIGN_PUBLIC_LEN || signature.len() != SIGNATURE_LEN {
        return false;
    }
    let Ok(ml_pk) = <[u8; ML_DSA_PK]>::try_from(&public[..ML_DSA_PK]) else {
        return false;
    };
    let Ok(ed_pk) = <[u8; 32]>::try_from(&public[ML_DSA_PK..]) else {
        return false;
    };
    let Ok(ml_sig) = <[u8; ML_DSA_SIG]>::try_from(&signature[..ML_DSA_SIG]) else {
        return false;
    };
    let Ok(ed_sig) = <[u8; 64]>::try_from(&signature[ML_DSA_SIG..]) else {
        return false;
    };
    let ml_ok = ml_dsa_65::verify(
        &ml_dsa_65::MLDSA65VerificationKey::new(ml_pk),
        message,
        &ctx,
        &ml_dsa_65::MLDSA65Signature::new(ml_sig),
    )
    .is_ok();
    let ed_ok = libcrux_ed25519::verify(&ed_message(&ctx, message), &ed_pk, &ed_sig).is_ok();
    ml_ok & ed_ok
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inbox_round_trip_and_tamper() {
        let seed = [7u8; 32];
        let pk = inbox_public(&seed).unwrap();
        assert_eq!(pk.len(), INBOX_PUBLIC_LEN);
        let wire = inbox_seal(&pk, b"doodh lana hai", "local").unwrap();
        assert_eq!(
            &*inbox_open(&seed, &wire, "local").unwrap(),
            b"doodh lana hai"
        );
        // Every region of the wire is authenticated.
        for at in [0, 1, 500, INBOX_CT_LEN, INBOX_CT_LEN + 5, wire.len() - 1] {
            let mut bad = wire.clone();
            bad[at] ^= 1;
            assert!(inbox_open(&seed, &bad, "local").is_err(), "byte {at}");
        }
        assert!(inbox_open(&seed, &wire, "remote").is_err());
        assert!(inbox_open(&[8u8; 32], &wire, "local").is_err());
        assert!(inbox_open(&seed, &wire[..wire.len() - 1], "local").is_err());
        assert!(inbox_seal(&pk[1..], b"x", "local").is_err());
    }

    #[test]
    fn inbox_seals_are_randomised() {
        let pk = inbox_public(&[1u8; 32]).unwrap();
        assert_ne!(
            inbox_seal(&pk, b"a", "local").unwrap(),
            inbox_seal(&pk, b"a", "local").unwrap()
        );
        assert_eq!(inbox_public(&[1u8; 32]).unwrap(), pk);
    }

    #[test]
    fn hybrid_signature_needs_both_halves() {
        let seed = [3u8; 32];
        let pk = sign_public(&seed);
        assert_eq!(pk.len(), SIGN_PUBLIC_LEN);
        let sig = hybrid_sign(&seed, "device-login", b"hello").unwrap();
        assert_eq!(sig.len(), SIGNATURE_LEN);
        assert!(hybrid_verify(&pk, "device-login", b"hello", &sig));
        assert!(!hybrid_verify(&pk, "device-login", b"hellO", &sig));
        assert!(!hybrid_verify(&pk, "release", b"hello", &sig));

        let other = hybrid_sign(&[4u8; 32], "device-login", b"hello").unwrap();
        // ML-DSA half from the right key, Ed25519 half from another key: refused.
        let mut mixed = sig[..ML_DSA_SIG].to_vec();
        mixed.extend_from_slice(&other[ML_DSA_SIG..]);
        assert!(!hybrid_verify(&pk, "device-login", b"hello", &mixed));
        // And the other way round.
        let mut mixed = other[..ML_DSA_SIG].to_vec();
        mixed.extend_from_slice(&sig[ML_DSA_SIG..]);
        assert!(!hybrid_verify(&pk, "device-login", b"hello", &mixed));
        // A zeroed half is refused too.
        let mut zero = sig.clone();
        zero[ML_DSA_SIG..].fill(0);
        assert!(!hybrid_verify(&pk, "device-login", b"hello", &zero));
        assert!(!hybrid_verify(&pk, "device-login", b"hello", &sig[1..]));
    }

    #[test]
    fn keys_are_deterministic_per_seed() {
        assert_eq!(sign_public(&[9u8; 32]), sign_public(&[9u8; 32]));
        assert_ne!(sign_public(&[9u8; 32]), sign_public(&[10u8; 32]));
    }
}
