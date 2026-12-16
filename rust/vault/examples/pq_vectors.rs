//! Prints cross-check vectors (fixed test seeds only) for checking libcrux against another implementation.
use ember_vault::pq;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let seed = [0x42u8; 32];
    let raw = libcrux_ml_dsa::ml_dsa_65::generate_key_pair(seed);
    let inbox_pk = pq::inbox_public(&seed).unwrap();
    let msg = b"ember cross-check";
    let (ss, ct) = pq::xwing_encapsulate(&inbox_pk, &[0x17u8; 64]).unwrap();
    println!(
        "{{\"seed\":\"{}\",\"rawMlDsaPk\":\"{}\",\"signPk\":\"{}\",\"sig\":\"{}\",\"inboxPk\":\"{}\",\"msg\":\"{}\",\"xct\":\"{}\",\"xss\":\"{}\"}}",
        hex(&seed),
        hex(raw.verification_key.as_slice()),
        hex(&pq::sign_public(&seed)),
        hex(&pq::hybrid_sign(&seed, "release", msg).unwrap()),
        hex(&inbox_pk),
        hex(msg),
        hex(&ct),
        hex(&*ss),
    );
}
