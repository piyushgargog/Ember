//! Checking and downloading, against a small server on this computer.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;

use ember_ai::{CancelToken, ModelError, Pinned, check_file, check_model, download};

/// 3 MiB of a repeating pattern, and its SHA-256.
fn content() -> (Vec<u8>, Pinned) {
    use sha2::{Digest, Sha256};
    let bytes: Vec<u8> = (0..3 << 20).map(|i: u32| (i % 251) as u8).collect();
    let hex: String = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let pinned = Pinned {
        size: bytes.len() as u64,
        sha256: hex.leak(),
    };
    (bytes, pinned)
}

#[derive(Clone, Copy, PartialEq)]
enum Server {
    Ranges,
    NoRanges,
    /// Hangs up after this many bytes of body, the first time.
    CutOnce(usize),
    Redirect,
    NotFound,
}

/// Serves `body` and records the `Range` of each request.
fn serve(body: Vec<u8>, kind: Server) -> (String, Arc<Mutex<Vec<Option<usize>>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/model", listener.local_addr().unwrap());
    let ranges = Arc::new(Mutex::new(Vec::new()));
    let seen = ranges.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let (mut range, mut path) = (None, String::new());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if path.is_empty() {
                    path = line.split(' ').nth(1).unwrap_or("/").to_owned();
                }
                let lower = line.to_ascii_lowercase();
                if let Some(value) = lower.strip_prefix("range: bytes=") {
                    range = value.trim().trim_end_matches('-').parse::<usize>().ok();
                }
                if line == "\r\n" || line.is_empty() {
                    break;
                }
            }
            let first = seen.lock().unwrap().is_empty();
            seen.lock().unwrap().push(range);
            if kind == Server::NotFound {
                let _ = stream.write_all(
                    b"HTTP/1.1 404 No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                continue;
            }
            if kind == Server::Redirect && path == "/model" {
                let _ = stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: /there\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                continue;
            }
            let from = if kind == Server::NoRanges {
                0
            } else {
                range.unwrap_or(0)
            };
            let head = if from > 0 {
                format!(
                    "HTTP/1.1 206 Partial\r\nContent-Range: bytes {from}-{}/{}\r\n",
                    body.len() - 1,
                    body.len()
                )
            } else {
                "HTTP/1.1 200 OK\r\n".to_owned()
            };
            let rest = &body[from..];
            let _ = write!(
                stream,
                "{head}Content-Length: {}\r\nConnection: close\r\n\r\n",
                rest.len()
            );
            let send = match kind {
                Server::CutOnce(n) if first => &rest[..n],
                _ => rest,
            };
            let _ = stream.write_all(send);
        }
    });
    (url, ranges)
}

fn folder(name: &str) -> PathBuf {
    let path = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("model-{name}"));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn fetch(url: &str, dest: &std::path::Path, pinned: &Pinned) -> Result<u64, ModelError> {
    let mut last = 0;
    download(url, dest, pinned, &CancelToken::new(), |done, total| {
        assert!(done <= total);
        last = done;
    })?;
    Ok(last)
}

#[test]
fn downloads_checks_and_renames() {
    let (bytes, pinned) = content();
    for (name, kind) in [("whole", Server::Ranges), ("redirect", Server::Redirect)] {
        let dest = folder(name).join("m.litertlm");
        let (url, ranges) = serve(bytes.clone(), kind);
        assert_eq!(fetch(&url, &dest, &pinned).unwrap(), pinned.size);
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        assert!(!dest.with_extension("litertlm.part").exists());
        // Already there, so nothing is asked for.
        let asked = ranges.lock().unwrap().len();
        fetch(&url, &dest, &pinned).unwrap();
        assert_eq!(ranges.lock().unwrap().len(), asked);
    }
}

#[test]
fn resumes_after_a_broken_connection() {
    let (bytes, pinned) = content();
    for (name, second) in [("resume", Server::Ranges), ("restart", Server::NoRanges)] {
        let dest = folder(name).join("m.litertlm");
        let part = dest.with_extension("litertlm.part");
        let (url, _) = serve(bytes.clone(), Server::CutOnce(1_000_000));
        assert!(matches!(
            fetch(&url, &dest, &pinned),
            Err(ModelError::Network(_))
        ));
        let kept = std::fs::metadata(&part).unwrap().len() as usize;
        assert!(kept > 0 && kept <= 1_000_000, "{kept}");
        let (url, ranges) = serve(bytes.clone(), second);
        fetch(&url, &dest, &pinned).unwrap();
        assert_eq!(*ranges.lock().unwrap(), [Some(kept)]);
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        assert!(!part.exists());
    }
}

#[test]
fn refuses_what_does_not_match() {
    let (bytes, pinned) = content();
    let dest = folder("bad").join("m.litertlm");
    let part = dest.with_extension("litertlm.part");

    let mut changed = bytes.clone();
    changed[7] ^= 1;
    let (url, _) = serve(changed, Server::Ranges);
    assert!(matches!(
        fetch(&url, &dest, &pinned),
        Err(ModelError::WrongHash)
    ));
    assert!(!dest.exists() && !part.exists());

    let mut longer = bytes.clone();
    longer.extend_from_slice(b"more");
    let (url, _) = serve(longer, Server::Ranges);
    assert!(matches!(
        fetch(&url, &dest, &pinned),
        Err(ModelError::WrongSize { .. })
    ));
    assert!(!dest.exists() && !part.exists());

    let (url, _) = serve(bytes, Server::NotFound);
    assert!(matches!(
        fetch(&url, &dest, &pinned),
        Err(ModelError::Network(_))
    ));
}

#[test]
fn checks_and_cancels() {
    let (bytes, pinned) = content();
    let path = folder("check").join("m");
    std::fs::write(&path, &bytes).unwrap();
    let mut steps = 0;
    check_file(&path, &pinned, &CancelToken::new(), |_, _| steps += 1).unwrap();
    assert!(steps >= 3, "hashed in chunks");
    assert!(matches!(
        check_model(&path, |_, _| {}),
        Err(ModelError::WrongSize { .. })
    ));

    let cancel = CancelToken::new();
    cancel.cancel();
    assert!(matches!(
        check_file(&path, &pinned, &cancel, |_, _| {}),
        Err(ModelError::Cancelled)
    ));
    let dest = folder("cancel").join("m");
    let (url, _) = serve(bytes, Server::Ranges);
    let cancel = CancelToken::new();
    let stopper = cancel.clone();
    let result = download(&url, &dest, &pinned, &cancel, |_, _| stopper.cancel());
    assert!(matches!(result, Err(ModelError::Cancelled)));
    assert!(!dest.exists());
}
