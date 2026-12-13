//! Known-answer tests: fixed inputs must give exactly these outputs, so existing vaults keep
//! opening after dependency upgrades. The expected values were produced by the 0.10-series
//! RustCrypto crates (argon2 0.5, chacha20poly1305 0.10, blake2 0.10, sha2 0.10, hmac 0.12).
use base64::{Engine, engine::general_purpose::STANDARD};
use ember_vault::{Sealed, open};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn outputs() -> Vec<(&'static str, String)> {
    use argon2::{Algorithm, Argon2, Params, Version};
    use blake2::digest::{
        Digest, FixedOutput, KeyInit, Update,
        consts::{U12, U16, U32},
    };
    use blake2::{Blake2b, Blake2bMac};
    use chacha20poly1305::{
        XChaCha20Poly1305, XNonce,
        aead::{Aead, Payload},
    };
    use hmac::{Hmac, Mac};
    use sha2::{Sha256, Sha512};

    let mut out = Vec::new();
    let mut kek = [0u8; 32];
    Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        Params::new(1024, 2, 1, Some(32)).unwrap(),
    )
    .hash_password_into(b"correct horse battery staple", &[7u8; 16], &mut kek)
    .unwrap();
    out.push(("argon2id", hex(&kek)));

    let key = [0x42u8; 32];
    let sealed = XChaCha20Poly1305::new((&key).into())
        .encrypt(
            &XNonce::from([9u8; 24]),
            Payload {
                msg: b"ember known answer",
                aad: b"rec/known",
            },
        )
        .unwrap();
    out.push(("xchacha20poly1305", hex(&sealed)));

    out.push(("blake2b-32", hex(&Blake2b::<U32>::digest(b"ember/domain"))));
    let mut mac = <Blake2bMac<U32> as KeyInit>::new_from_slice(&[1u8; 32]).unwrap();
    Update::update(&mut mac, b"value");
    out.push(("blake2b-mac-32", hex(&FixedOutput::finalize_fixed(mac))));
    let mut mac = <Blake2bMac<U16> as KeyInit>::new_from_slice(&[2u8; 16]).unwrap();
    Update::update(&mut mac, b"value");
    out.push(("blake2b-mac-16", hex(&FixedOutput::finalize_fixed(mac))));
    out.push(("blake2b-12", hex(&Blake2b::<U12>::digest(b"short"))));

    let mut hm = <Hmac<Sha512> as KeyInit>::new_from_slice(&[3u8; 32]).unwrap();
    Mac::update(&mut hm, b"backup body");
    out.push(("hmac-sha512", hex(&hm.finalize().into_bytes())));
    out.push(("sha256", hex(&Sha256::digest(b"ember"))));
    out
}

const EXPECTED: [(&str, &str); 8] = [
    (
        "argon2id",
        "50eb7ff5333b373084f48dde7767f44934430737ec4f0e282a1e476c896fca2d",
    ),
    (
        "xchacha20poly1305",
        "19cf786edd9480be5ee9538ae31ccb00827f92a71b88ebde9c0b17f73f955b04b2d2",
    ),
    (
        "blake2b-32",
        "2033610c8bfc3ad58c405e59cad75334b58df0cd5870c242cf28eea27977932a",
    ),
    (
        "blake2b-mac-32",
        "c53685326952bed23e8547559fff85b75d8d2e8fea9303a53d062ac7d02e9818",
    ),
    ("blake2b-mac-16", "6202a1df131b4b1ea2fac0a9d7a29ebf"),
    ("blake2b-12", "5d1dd425dbd4b21ba89f0afe"),
    (
        "hmac-sha512",
        "8f27fbda9088d8d4985359c7abacaea79b6e4f4ca6526ccecf1dcedfd9697c59cc0794efdbe8e1d81f58de706babae9c57ec89acc577c77e04535cad09f4ca2a",
    ),
    (
        "sha256",
        "7cadc15d609c4ae9b4be6265b8e1cace16e6fa78a81ab0c7db82e687a7c867a5",
    ),
];

#[test]
fn crypto_outputs_match_the_previous_release() {
    let got = outputs();
    for ((name, value), (want_name, want)) in got.iter().zip(EXPECTED) {
        assert_eq!((*name, value.as_str()), (want_name, want));
    }
    assert_eq!(got.len(), EXPECTED.len());
}

#[test]
fn opens_a_record_sealed_by_the_previous_release() {
    let ciphertext: Vec<u8> = (0..EXPECTED[1].1.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&EXPECTED[1].1[i..i + 2], 16).unwrap())
        .collect();
    let sealed = Sealed {
        n: STANDARD.encode([9u8; 24]),
        c: STANDARD.encode(ciphertext),
    };
    let key = zeroize::Zeroizing::new([0x42u8; 32]);
    assert_eq!(
        &**open(&key, &sealed, "rec/known").unwrap(),
        b"ember known answer"
    );
}
