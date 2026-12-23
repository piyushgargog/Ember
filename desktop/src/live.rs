//! Keeps the open vault in step with the server, on its own threads. The screens never wait for the network.
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering::Relaxed},
        mpsc::{RecvTimeoutError, Sender, channel},
    },
    thread,
    time::Duration,
};

use ember_core::{
    Error, SharedVault,
    server::Server,
    sync::{Remote as _, Syncer},
};
use futures::channel::mpsc::UnboundedSender;

pub enum Event {
    /// Whether changes made here were sent too.
    Synced(bool),
    Failed(String),
}

pub struct Live {
    nudge: Sender<()>,
    stop: Arc<AtomicBool>,
}

/// Until the user's real vault has been checked against the website, this app only reads from a real server.
pub fn may_write(server: &Server) -> bool {
    let address = server.account();
    address.starts_with("http://localhost") || address.starts_with("http://127.0.0.1") || std::env::var_os("EMBER_ALLOW_WRITE").is_some()
}

impl Live {
    pub fn start(vault: SharedVault, server: Arc<Server>, tell: UnboundedSender<Event>) -> Self {
        let (nudge, nudged) = channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let write = may_write(&server);
        {
            let (server, stop, nudge) = (server.clone(), stop.clone(), nudge.clone());
            thread::spawn(move || {
                let (mut seen, mut failures) = (None, 0u32);
                while !stop.load(Relaxed) {
                    match server.wait(seen) {
                        Ok((rev, others)) => {
                            failures = 0;
                            seen = Some(rev);
                            if others && nudge.send(()).is_err() {
                                return;
                            }
                        }
                        Err(_) => {
                            failures += 1;
                            thread::sleep(Duration::from_secs(2u64.pow(failures.min(5)).min(30)));
                        }
                    }
                }
            });
        }
        let stopped = stop.clone();
        thread::spawn(move || {
            let sync = Syncer::new(vault);
            loop {
                if stopped.load(Relaxed) {
                    return;
                }
                if write && let Err(error) = server.upgrade_login() {
                    eprintln!("sign-in upgrade: {error}"); // the pairing token still works
                }
                let done = if write { sync.run(&*server) } else { sync.pull_only(&*server) };
                let wait = match done {
                    Ok(_) => {
                        if tell.unbounded_send(Event::Synced(write)).is_err() {
                            return;
                        }
                        Duration::from_secs(15 * 60)
                    }
                    Err(Error::Locked) => return,
                    Err(error) => {
                        let why = match error {
                            // The system's own words help nobody; everything is safe here and goes out later.
                            Error::Network(why) => {
                                eprintln!("sync: {why}");
                                "your server cannot be reached. Trying again.".into()
                            }
                            error => error.to_string(),
                        };
                        if tell.unbounded_send(Event::Failed(why)).is_err() {
                            return;
                        }
                        Duration::from_secs(20)
                    }
                };
                match nudged.recv_timeout(wait) {
                    // Several quick edits go out together.
                    Ok(()) => while nudged.recv_timeout(Duration::from_millis(400)).is_ok() {},
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        Self { nudge, stop }
    }

    /// Something was saved here: send it soon.
    pub fn changed(&self) {
        self.nudge.send(()).ok();
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.stop.store(true, Relaxed);
        self.nudge.send(()).ok();
    }
}
