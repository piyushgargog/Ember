//! Whether a published release is real and newer. The same `SIGNATURES.json` that the server's deploy checks.
use base64::{Engine as _, prelude::BASE64_STANDARD};
use ember_vault::pq;
use serde::Deserialize;

/// The release key every Ember trusts.
pub const RELEASE_KEY: &str = include_str!("../../../server/release-key.pub");

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ReleaseFile {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Deserialize)]
struct Signatures {
    v: u8,
    alg: String,
    version: String,
    files: Vec<ReleaseFile>,
    signature: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    pub files: Vec<ReleaseFile>,
}

/// `None` unless both halves of the signature (ML-DSA-65 and Ed25519) are right for `key`.
pub fn read_release(signatures: &[u8], key: &str) -> Option<Release> {
    let doc: Signatures = serde_json::from_slice(signatures).ok()?;
    if doc.v != 1 || doc.alg != "ML-DSA-65+Ed25519" {
        return None;
    }
    let key = BASE64_STANDARD.decode(key.trim()).ok()?;
    let signature = BASE64_STANDARD.decode(&doc.signature).ok()?;
    let mut lines: Vec<String> = doc
        .files
        .iter()
        .map(|file| format!("{}  {}  {}", file.sha256, file.size, file.name))
        .collect();
    lines.sort();
    let message = format!("ember-release/v1\n{}\n{}\n", doc.version, lines.join("\n"));
    pq::hybrid_verify(&key, "release", message.as_bytes(), &signature).then_some(Release {
        version: doc.version,
        files: doc.files,
    })
}

/// "0.1.7.2-stable" is 0.1.7.2. Anything else than numbers and dots is no version.
fn numbers(version: &str) -> Option<Vec<u32>> {
    let version = version.trim_start_matches('v').trim_end_matches("-stable");
    let mut parts = version
        .split('.')
        .map(|part| part.parse().ok())
        .collect::<Option<Vec<u32>>>()?;
    while parts.last() == Some(&0) {
        parts.pop();
    }
    Some(parts)
}

/// An older release is never newer, also when it is signed: nobody can push Ember back to a version with a known hole.
pub fn is_newer(offered: &str, have: &str) -> bool {
    match (numbers(offered), numbers(have)) {
        (Some(offered), Some(have)) => offered > have,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = include_str!("../../../server/test/fixtures/release-signatures.json");
    const KEY: &str = include_str!("../../../server/test/fixtures/release-test-key.pub");

    #[test]
    fn a_signed_release_is_read() {
        let release = read_release(DOC.as_bytes(), KEY).unwrap();
        assert_eq!(
            (release.version.as_str(), release.files.len()),
            ("9.9.9", 2)
        );
    }

    #[test]
    fn a_changed_release_is_refused() {
        for (from, to) in [
            ("9.9.9\"", "9.9.8\""),
            ("\"size\": 10", "\"size\": 11"),
            ("ember-web", "ember-bad"),
            ("3c9e", "3c9f"),
        ] {
            let changed = DOC.replacen(from, to, 1);
            assert_ne!(changed, DOC);
            assert_eq!(read_release(changed.as_bytes(), KEY), None, "{from}");
        }
        // Signed, but by another key.
        assert_eq!(read_release(DOC.as_bytes(), RELEASE_KEY), None);
        assert_eq!(read_release(b"{}", KEY), None);
    }

    #[test]
    fn only_a_higher_version_is_newer() {
        for (offered, have) in [
            ("0.1.7.2", "0.1.7.1"),
            ("v0.1.10-stable", "0.1.9"),
            ("0.2", "0.1.7.1"),
        ] {
            assert!(is_newer(offered, have) && !is_newer(have, offered));
        }
        assert!(!is_newer("0.1.7", "0.1.7.0") && !is_newer("0.1.7.0", "0.1.7"));
        assert!(!is_newer("latest", "0.1.0") && !is_newer("", "0.1.0"));
    }
}
