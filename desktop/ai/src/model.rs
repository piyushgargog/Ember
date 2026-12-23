//! Checking and downloading the model file.

use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use crate::worker::CancelToken;

/// A file Ember accepts, by size and SHA-256.
#[derive(Clone, Copy, Debug)]
pub struct Pinned {
    pub size: u64,
    /// Lower-case hex.
    pub sha256: &'static str,
}

/// gemma-4-E2B-it.litertlm, revision 0cf3bf1, as the Android app pins it.
pub const MODEL: Pinned = Pinned {
    size: 2_588_147_712,
    sha256: "181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c",
};

const CHUNK: usize = 1 << 20;
const STALL: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub enum ModelError {
    Io(io::Error),
    WrongSize {
        expected: u64,
        found: u64,
    },
    /// The size fits but the contents do not.
    WrongHash,
    /// The server or the connection failed; what arrived is kept for resuming.
    Network(String),
    Cancelled,
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "The model file could not be read or written: {e}"),
            Self::WrongSize { expected, found } => {
                write!(f, "The model file has {found} bytes instead of {expected}")
            }
            Self::WrongHash => f.write_str("The file does not match the published Gemma model"),
            Self::Network(why) => write!(f, "The download failed: {why}"),
            Self::Cancelled => f.write_str("Cancelled"),
        }
    }
}

impl std::error::Error for ModelError {}

impl From<io::Error> for ModelError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// Checks that `path` is the pinned Gemma model. `progress` gets the bytes
/// hashed and the total; this takes a while.
pub fn check_model(path: &Path, progress: impl FnMut(u64, u64)) -> Result<(), ModelError> {
    check_file(path, &MODEL, &CancelToken::new(), progress)
}

/// `check_model` for any pinned file, cancellable.
pub fn check_file(
    path: &Path,
    pinned: &Pinned,
    cancel: &CancelToken,
    mut progress: impl FnMut(u64, u64),
) -> Result<(), ModelError> {
    let found = fs::metadata(path)?.len();
    if found != pinned.size {
        return Err(ModelError::WrongSize {
            expected: pinned.size,
            found,
        });
    }
    let mut hash = Sha256::new();
    hash_into(&mut hash, path, pinned.size, cancel, &mut progress)?;
    matches(hash, pinned)
}

fn hash_into(
    hash: &mut Sha256,
    path: &Path,
    total: u64,
    cancel: &CancelToken,
    progress: &mut impl FnMut(u64, u64),
) -> Result<u64, ModelError> {
    let mut file = File::open(path)?;
    let mut buffer = vec![0; CHUNK];
    let mut done = 0;
    loop {
        if cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }
        let n = file.read(&mut buffer)?;
        if n == 0 {
            return Ok(done);
        }
        hash.update(&buffer[..n]);
        done += n as u64;
        progress(done, total);
    }
}

fn matches(hash: Sha256, pinned: &Pinned) -> Result<(), ModelError> {
    let found: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if found == pinned.sha256 {
        Ok(())
    } else {
        Err(ModelError::WrongHash)
    }
}

fn part_path(dest: &Path) -> PathBuf {
    let mut name = OsString::from(dest.as_os_str());
    name.push(".part");
    name.into()
}

/// Downloads `url` to `dest` through `dest.part`, resuming a partial file, and
/// renames it only once size and SHA-256 match `pinned`. An https URL is not
/// allowed to redirect to http. `progress` gets the bytes present and the total.
pub fn download(
    url: &str,
    dest: &Path,
    pinned: &Pinned,
    cancel: &CancelToken,
    mut progress: impl FnMut(u64, u64),
) -> Result<(), ModelError> {
    if dest.is_file() && check_file(dest, pinned, cancel, &mut progress).is_ok() {
        return Ok(());
    }
    if let Some(folder) = dest.parent() {
        fs::create_dir_all(folder)?;
    }
    let part = part_path(dest);
    let mut have = fs::metadata(&part).map_or(0, |m| m.len());
    if have > pinned.size {
        fs::remove_file(&part)?;
        have = 0;
    }
    let mut hash = Sha256::new();
    if have > 0 {
        have = hash_into(&mut hash, &part, pinned.size, cancel, &mut progress)?;
    }
    if have < pinned.size {
        fetch(url, &part, pinned, have, &mut hash, cancel, &mut progress)?;
    }
    if let Err(error) = matches(hash, pinned) {
        fs::remove_file(&part)?;
        return Err(error);
    }
    fs::rename(&part, dest)?;
    Ok(())
}

/// A small file, such as the signatures of a release. More than `most` bytes is an error.
pub fn fetch_small(url: &str, most: u64) -> Result<Vec<u8>, ModelError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .https_only(url.starts_with("https://"))
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into();
    let mut response = agent.get(url).call().map_err(|e| network(&e))?;
    let body = response.body_mut().with_config().limit(most);
    body.read_to_vec().map_err(|e| network(&e))
}

fn network(error: &ureq::Error) -> ModelError {
    ModelError::Network(error.to_string())
}

fn fetch(
    url: &str,
    part: &Path,
    pinned: &Pinned,
    mut have: u64,
    hash: &mut Sha256,
    cancel: &CancelToken,
    progress: &mut impl FnMut(u64, u64),
) -> Result<(), ModelError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .https_only(url.starts_with("https://"))
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(STALL))
        .build()
        .into();
    let mut request = agent.get(url);
    if have > 0 {
        request = request.header("Range", format!("bytes={have}-"));
    }
    let response = request.call().map_err(|e| network(&e))?;
    let status = response.status().as_u16();
    let resumes = status == 206
        && response
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with(&format!("bytes {have}-")));
    if !resumes {
        if status != 200 {
            return Err(ModelError::Network(format!("HTTP {status}")));
        }
        // The server sends the whole file again.
        have = 0;
        *hash = Sha256::new();
    }
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(!resumes)
        .append(resumes)
        .open(part)?;

    // Reading on its own thread lets a silent connection be noticed and cancelled.
    let (sender, chunks) = mpsc::sync_channel(4);
    let mut body = response.into_body().into_reader();
    thread::spawn(move || {
        loop {
            let mut buffer = vec![0; 1 << 16];
            let result = body.read(&mut buffer).map(|n| {
                buffer.truncate(n);
                buffer
            });
            let end = result.as_ref().map_or(true, Vec::is_empty);
            if sender.send(result).is_err() || end {
                return;
            }
        }
    });

    let mut last_data = Instant::now();
    loop {
        if cancel.is_cancelled() {
            return Err(ModelError::Cancelled);
        }
        let chunk = match chunks.recv_timeout(Duration::from_millis(100)) {
            Ok(Ok(chunk)) => chunk,
            Ok(Err(e)) => return Err(ModelError::Network(e.to_string())),
            Err(RecvTimeoutError::Timeout) if last_data.elapsed() < STALL => continue,
            Err(_) => return Err(ModelError::Network("the connection stalled".into())),
        };
        if chunk.is_empty() {
            break;
        }
        last_data = Instant::now();
        have += chunk.len() as u64;
        if have > pinned.size {
            drop(file);
            fs::remove_file(part)?;
            return Err(ModelError::WrongSize {
                expected: pinned.size,
                found: have,
            });
        }
        hash.update(&chunk);
        file.write_all(&chunk)?;
        progress(have, pinned.size);
    }
    file.sync_all()?;
    if have < pinned.size {
        return Err(ModelError::Network("the download stopped early".into()));
    }
    Ok(())
}
