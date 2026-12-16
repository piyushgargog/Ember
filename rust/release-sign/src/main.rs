//! Signs Ember release files with a hybrid ML-DSA-65 + Ed25519 key.
//!
//! The signing seed is stored locked with Argon2id(password) + XChaCha20-Poly1305. The password is read from
//! stdin (piped from a password dialog), never from arguments, and is never printed.
//!
//!   ember-release-sign keygen --key <file> --public <file>        (stdin: password, then the same again)
//!   ember-release-sign sign   --key <file> --version <v> --out <SIGNATURES.json> <files…>   (stdin: password)
//!   ember-release-sign verify --public <file> --sigs <SIGNATURES.json> <files…>

use std::io::BufRead;
use std::path::Path;
use std::process::ExitCode;

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{Engine, engine::general_purpose::STANDARD};
use ember_vault::{Sealed, open, pq, seal};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const KEY_AD: &str = "ember/release-key/v1";
const PURPOSE: &str = "release";
const OPS: u32 = 3;
const MEM_KIB: u32 = 256 * 1024;

#[derive(Serialize, Deserialize)]
struct KeyFile {
    v: u8,
    alg: String,
    salt: String,
    ops: u32,
    mem_kib: u32,
    sealed: Sealed,
    public: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize)]
pub struct Signatures {
    pub v: u8,
    pub alg: String,
    pub version: String,
    pub files: Vec<FileEntry>,
    pub signature: String,
}

/// The exact bytes that are signed: a fixed header, the version, then "sha256  size  name" per file, sorted.
pub fn signed_message(version: &str, files: &[FileEntry]) -> String {
    let mut lines: Vec<String> = files
        .iter()
        .map(|f| format!("{}  {}  {}", f.sha256, f.size, f.name))
        .collect();
    lines.sort();
    format!("ember-release/v1\n{version}\n{}\n", lines.join("\n"))
}

fn fail(message: &str) -> ExitCode {
    eprintln!("ember-release-sign: {message}");
    ExitCode::FAILURE
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn positional(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut skip = false;
    for a in args.iter().skip(2) {
        if skip {
            skip = false;
            continue;
        }
        if a.starts_with("--") {
            skip = true;
            continue;
        }
        out.push(a.clone());
    }
    out
}

fn read_password(stdin: &mut impl BufRead) -> Result<Zeroizing<String>, String> {
    let mut line = Zeroizing::new(String::new());
    stdin
        .read_line(&mut line)
        .map_err(|_| "could not read the password".to_string())?;
    let trimmed = Zeroizing::new(line.trim_end_matches(['\r', '\n']).to_string());
    if trimmed.chars().count() < 12 {
        return Err("the password must be at least 12 characters".into());
    }
    Ok(trimmed)
}

fn derive(
    password: &str,
    salt: &[u8; 16],
    ops: u32,
    mem_kib: u32,
) -> Result<Zeroizing<[u8; 32]>, String> {
    if !(1..=10).contains(&ops) || !(64 * 1024..=1024 * 1024).contains(&mem_kib) {
        return Err("unsupported key file parameters".into());
    }
    let params = Params::new(mem_kib, ops, 1, Some(32)).map_err(|_| "bad Argon2 parameters")?;
    let mut out = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut *out)
        .map_err(|_| "Argon2 failed".to_string())?;
    Ok(out)
}

fn file_entry(path: &str) -> Result<FileEntry, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    let name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("bad file name")?
        .to_string();
    let sha = Sha256::digest(&bytes);
    Ok(FileEntry {
        name,
        size: bytes.len() as u64,
        sha256: sha.iter().map(|b| format!("{b:02x}")).collect(),
    })
}

fn keygen(args: &[String]) -> Result<(), String> {
    let key_path = arg(args, "--key").ok_or("--key is required")?;
    let public_path = arg(args, "--public").ok_or("--public is required")?;
    if Path::new(&key_path).exists() {
        return Err(format!(
            "{key_path} already exists; refusing to overwrite a signing key"
        ));
    }
    let mut stdin = std::io::stdin().lock();
    let password = read_password(&mut stdin)?;
    let again = read_password(&mut stdin)?;
    if *password != *again {
        return Err("the two passwords differ".into());
    }
    let seed = pq::new_seed().map_err(|e| e.to_string())?;
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|_| "no randomness")?;
    let lock = derive(&password, &salt, OPS, MEM_KIB)?;
    let public = STANDARD.encode(pq::sign_public(&seed));
    let file = KeyFile {
        v: 1,
        alg: "ML-DSA-65+Ed25519".into(),
        salt: STANDARD.encode(salt),
        ops: OPS,
        mem_kib: MEM_KIB,
        sealed: seal(&lock, &*seed, KEY_AD).map_err(|e| e.to_string())?,
        public: public.clone(),
    };
    std::fs::write(&key_path, serde_json::to_vec_pretty(&file).unwrap())
        .map_err(|e| e.to_string())?;
    std::fs::write(&public_path, format!("{public}\n")).map_err(|e| e.to_string())?;
    eprintln!("New release key written (locked). Public key: {public_path}");
    Ok(())
}

fn unlock_key(key_path: &str) -> Result<(Zeroizing<[u8; 32]>, Vec<u8>), String> {
    let file: KeyFile = serde_json::from_slice(
        &std::fs::read(key_path).map_err(|e| format!("cannot read the key: {e}"))?,
    )
    .map_err(|_| "the key file is damaged")?;
    let salt: [u8; 16] = STANDARD
        .decode(&file.salt)
        .ok()
        .and_then(|s| s.try_into().ok())
        .ok_or("bad salt")?;
    let password = read_password(&mut std::io::stdin().lock())?;
    let lock = derive(&password, &salt, file.ops, file.mem_kib)?;
    let clear = open(&lock, &file.sealed, KEY_AD).map_err(|_| "wrong password")?;
    let seed: [u8; 32] = clear
        .as_slice()
        .try_into()
        .map_err(|_| "the key file is damaged")?;
    let seed = Zeroizing::new(seed);
    let public = pq::sign_public(&seed);
    if STANDARD.encode(&public) != file.public {
        return Err("the key file's public key does not match its seed".into());
    }
    Ok((seed, public))
}

fn sign(args: &[String]) -> Result<(), String> {
    let key_path = arg(args, "--key").ok_or("--key is required")?;
    let version = arg(args, "--version").ok_or("--version is required")?;
    let out = arg(args, "--out").ok_or("--out is required")?;
    let paths = positional(args);
    if paths.is_empty() {
        return Err("no files to sign".into());
    }
    let files = paths
        .iter()
        .map(|p| file_entry(p))
        .collect::<Result<Vec<_>, _>>()?;
    let (seed, public) = unlock_key(&key_path)?;
    let message = signed_message(&version, &files);
    let signature =
        pq::hybrid_sign(&seed, PURPOSE, message.as_bytes()).map_err(|e| e.to_string())?;
    if !pq::hybrid_verify(&public, PURPOSE, message.as_bytes(), &signature) {
        return Err("the fresh signature did not verify".into());
    }
    let doc = Signatures {
        v: 1,
        alg: "ML-DSA-65+Ed25519".into(),
        version,
        files,
        signature: STANDARD.encode(signature),
    };
    std::fs::write(&out, serde_json::to_vec_pretty(&doc).unwrap()).map_err(|e| e.to_string())?;
    eprintln!("Signed {} files into {out}", doc.files.len());
    Ok(())
}

fn verify(args: &[String]) -> Result<(), String> {
    let public_path = arg(args, "--public").ok_or("--public is required")?;
    let sigs_path = arg(args, "--sigs").ok_or("--sigs is required")?;
    let public = STANDARD
        .decode(
            std::fs::read_to_string(&public_path)
                .map_err(|e| e.to_string())?
                .trim(),
        )
        .map_err(|_| "bad public key")?;
    let doc: Signatures =
        serde_json::from_slice(&std::fs::read(&sigs_path).map_err(|e| e.to_string())?)
            .map_err(|_| "bad SIGNATURES.json")?;
    let signature = STANDARD
        .decode(&doc.signature)
        .map_err(|_| "bad signature encoding")?;
    if !pq::hybrid_verify(
        &public,
        PURPOSE,
        signed_message(&doc.version, &doc.files).as_bytes(),
        &signature,
    ) {
        return Err("SIGNATURE INVALID: SIGNATURES.json was not signed by this release key".into());
    }
    for path in positional(args) {
        let actual = file_entry(&path)?;
        match doc.files.iter().find(|f| f.name == actual.name) {
            Some(f) if f.sha256 == actual.sha256 && f.size == actual.size => {
                println!("OK  {}", actual.name)
            }
            Some(_) => {
                return Err(format!(
                    "MISMATCH: {} differs from the signed release",
                    actual.name
                ));
            }
            None => return Err(format!("{} is not part of the signed release", actual.name)),
        }
    }
    println!(
        "Signature valid (ML-DSA-65 + Ed25519), release {}",
        doc.version
    );
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let result = match args.get(1).map(String::as_str) {
        Some("keygen") => keygen(&args),
        Some("sign") => sign(&args),
        Some("verify") => verify(&args),
        _ => Err("usage: ember-release-sign keygen|sign|verify …".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => fail(&message),
    }
}
