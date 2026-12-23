//! The app's side: starts the worker, talks to it and looks after it.

use std::ffi::OsString;
use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use crate::ffi::KillWithParent;
use crate::protocol::{Backend, ErrorKind, FromWorker, LoadOptions, Request, ToWorker};
use crate::worker::CancelToken;

/// How often waits look at the cancel token.
const TICK: Duration = Duration::from_millis(20);
const QUIT_GRACE: Duration = Duration::from_secs(3);
/// A longer line from the worker is thrown away.
const MAX_LINE: usize = 32 << 20;

#[derive(Clone, Debug)]
pub struct Config {
    /// The program to run as the worker, usually the app itself.
    pub program: PathBuf,
    /// For example `--ai-worker`.
    pub args: Vec<OsString>,
    pub load: LoadOptions,
    /// The first GPU load builds a cache and is slow.
    pub load_timeout: Duration,
    /// For one answer, not counting loading.
    pub request_timeout: Duration,
    /// How long a cancelled worker gets before it is killed.
    pub cancel_grace: Duration,
    /// Stop the worker after this long without requests.
    pub idle_stop: Duration,
    /// Give up after this many crashes or hangs in a row.
    pub max_crashes: u32,
    /// Wait before a restart; doubled for each further crash.
    pub backoff: Duration,
}

impl Config {
    pub fn new(program: PathBuf, args: Vec<OsString>, load: LoadOptions) -> Self {
        Self {
            program,
            args,
            load,
            load_timeout: Duration::from_secs(180),
            request_timeout: Duration::from_secs(120),
            cancel_grace: Duration::from_secs(10),
            idle_stop: Duration::from_secs(300),
            max_crashes: 3,
            backoff: Duration::from_secs(1),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AiError {
    /// The worker program could not be run.
    Start(String),
    /// The model could not be loaded; see the kind.
    Load {
        kind: ErrorKind,
        message: String,
    },
    /// The worker process died. The next request starts a new one.
    Crashed {
        backend: Option<Backend>,
    },
    /// Too many crashes in a row; call [`Ai::reset`] to try again.
    GaveUp {
        crashes: u32,
    },
    TimedOut,
    Cancelled,
    /// The worker answered with an error.
    Request {
        kind: ErrorKind,
        message: String,
    },
}

impl fmt::Display for AiError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Start(why) => write!(f, "The AI could not be started: {why}"),
            Self::Load { message, .. } => write!(f, "The AI model could not be loaded: {message}"),
            Self::Crashed { backend } => {
                let on = match backend {
                    Some(Backend::Gpu) => " on the GPU",
                    Some(Backend::Cpu) => " on the CPU",
                    _ => "",
                };
                write!(f, "The AI stopped unexpectedly{on}")
            }
            Self::GaveUp { crashes } => write!(
                f,
                "The AI stopped unexpectedly {crashes} times in a row and was not started again"
            ),
            Self::TimedOut => f.write_str("The AI took too long"),
            Self::Cancelled => f.write_str("Cancelled"),
            Self::Request { message, .. } => write!(f, "The AI could not answer: {message}"),
        }
    }
}

impl std::error::Error for AiError {}

/// A finished answer. It holds private text, so it has no `Debug`.
#[derive(Clone)]
pub struct Answer {
    pub text: String,
    pub backend: Backend,
    pub first_piece: Duration,
    pub total: Duration,
    /// The context window filled up and the answer stops short.
    pub truncated: bool,
    pub reused_system: bool,
}

struct Proc {
    child: Child,
    input: Sender<Vec<u8>>,
    replies: Receiver<FromWorker>,
    _job: Option<KillWithParent>,
    /// The backend being loaded or in use.
    backend: Option<Backend>,
    load_ms: Option<u64>,
    load_deadline: Instant,
}

impl Proc {
    fn send(&self, command: &ToWorker) -> bool {
        let Ok(mut line) = serde_json::to_vec(command) else {
            return false;
        };
        line.push(b'\n');
        self.input.send(line).is_ok()
    }

    fn kill(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    fn quit(mut self) {
        self.send(&ToWorker::Quit);
        let deadline = Instant::now() + QUIT_GRACE;
        while Instant::now() < deadline {
            if !matches!(self.child.try_wait(), Ok(None)) {
                return;
            }
            thread::sleep(TICK);
        }
        self.kill();
    }
}

struct State {
    proc: Option<Proc>,
    crashes: u32,
    last_crash: Instant,
    last_used: Instant,
}

/// What can be asked while a request runs.
#[derive(Default)]
struct Status {
    backend: Option<Backend>,
    load_ms: Option<u64>,
    pid: Option<u32>,
    gpu_crashed: bool,
}

struct Shared {
    config: Config,
    state: Mutex<State>,
    status: Mutex<Status>,
    /// Raised by `stop`, to end whatever is running.
    stops: AtomicU64,
    next_id: AtomicU64,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The app's handle to the AI. Requests run one at a time; calls block, so use
/// a background thread. Dropping it stops the worker.
pub struct Ai(Arc<Shared>);

impl Ai {
    pub fn new(config: Config) -> Self {
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                proc: None,
                crashes: 0,
                last_crash: Instant::now(),
                last_used: Instant::now(),
            }),
            status: Mutex::default(),
            stops: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            config,
        });
        let weak = Arc::downgrade(&shared);
        let pause =
            (shared.config.idle_stop / 4).clamp(Duration::from_millis(10), Duration::from_secs(1));
        thread::spawn(move || {
            loop {
                thread::sleep(pause);
                let Some(shared) = weak.upgrade() else { return };
                shared.stop_if_idle();
            }
        });
        Self(shared)
    }

    /// Starts the worker and loads the model, if that is not done yet.
    pub fn warm_up(&self, cancel: &CancelToken) -> Result<Backend, AiError> {
        let run = Run::begin(&self.0, cancel);
        let mut state = run.lock()?;
        let backend = run.ready(&mut state);
        state.last_used = Instant::now();
        backend
    }

    /// Answers one request, giving each piece to `on_text` as it arrives.
    pub fn generate(
        &self,
        request: &Request,
        cancel: &CancelToken,
        mut on_text: impl FnMut(&str),
    ) -> Result<Answer, AiError> {
        let run = Run::begin(&self.0, cancel);
        let mut state = run.lock()?;
        let answer = run
            .ready(&mut state)
            .and_then(|backend| run.answer(&mut state, backend, request, &mut on_text));
        state.last_used = Instant::now();
        answer
    }

    /// The backend in use, or `None` when no model is loaded.
    pub fn backend(&self) -> Option<Backend> {
        lock(&self.0.status).backend
    }

    /// How long the current worker took to load the model.
    pub fn load_time(&self) -> Option<Duration> {
        lock(&self.0.status).load_ms.map(Duration::from_millis)
    }

    /// The worker's process id while one is running.
    pub fn worker_pid(&self) -> Option<u32> {
        lock(&self.0.status).pid
    }

    /// Whether the worker has died while using the GPU. With `Backend::Auto` the
    /// CPU is used from then on; the app can remember this across runs.
    pub fn gpu_crashed(&self) -> bool {
        lock(&self.0.status).gpu_crashed
    }

    /// Forgets earlier crashes, so that a worker is started again.
    pub fn reset(&self) {
        lock(&self.0.state).crashes = 0;
    }

    /// Cancels what is running and ends the worker, returning its memory.
    pub fn stop(&self) {
        self.0.stops.fetch_add(1, Ordering::SeqCst);
        let mut state = lock(&self.0.state);
        if let Some(proc) = state.proc.take() {
            proc.quit();
        }
        self.0.forget_worker();
    }
}

impl Drop for Ai {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Shared {
    fn forget_worker(&self) {
        let mut status = lock(&self.status);
        status.backend = None;
        status.load_ms = None;
        status.pid = None;
    }

    fn stop_if_idle(&self) {
        let mut state = match self.state.try_lock() {
            Ok(state) => state,
            Err(TryLockError::Poisoned(state)) => state.into_inner(),
            Err(TryLockError::WouldBlock) => return,
        };
        if state.last_used.elapsed() >= self.config.idle_stop
            && let Some(proc) = state.proc.take()
        {
            proc.quit();
            self.forget_worker();
        }
    }

    /// Records a death or a hang of `proc` and ends it.
    fn failed(&self, state: &mut State, proc: Proc) {
        if proc.backend == Some(Backend::Gpu) {
            lock(&self.status).gpu_crashed = true;
        }
        proc.kill();
        self.forget_worker();
        state.crashes += 1;
        state.last_crash = Instant::now();
    }

    fn spawn(&self) -> Result<Proc, AiError> {
        let mut command = Command::new(&self.config.program);
        command
            .args(&self.config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|e| AiError::Start(e.to_string()))?;
        let job = KillWithParent::adopt(&child);
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            return Err(AiError::Start("no pipes".into()));
        };
        // Writing on its own thread means a stuck worker cannot block a time limit.
        let (input, lines) = mpsc::channel::<Vec<u8>>();
        thread::spawn(move || {
            for line in lines {
                if stdin.write_all(&line).and_then(|()| stdin.flush()).is_err() {
                    return;
                }
            }
        });
        let (sender, replies) = mpsc::channel();
        thread::spawn(move || read_replies(stdout, &sender));
        lock(&self.status).pid = Some(child.id());
        Ok(Proc {
            child,
            input,
            replies,
            _job: job,
            backend: None,
            load_ms: None,
            load_deadline: Instant::now() + self.config.load_timeout,
        })
    }
}

/// Lines that are not replies, such as a stray print from a library, are skipped.
fn read_replies(output: impl Read, sender: &Sender<FromWorker>) {
    let mut output = BufReader::new(output);
    let mut line = Vec::new();
    let mut too_long = false;
    loop {
        let Ok(buffer) = output.fill_buf() else {
            return;
        };
        if buffer.is_empty() {
            return;
        }
        let newline = buffer.iter().position(|&b| b == b'\n');
        let taken = newline.map_or(buffer.len(), |at| at + 1);
        too_long |= line.len() + taken > MAX_LINE;
        if !too_long {
            line.extend_from_slice(&buffer[..taken]);
        }
        output.consume(taken);
        if newline.is_some() {
            if !too_long
                && let Ok(reply) = serde_json::from_slice(&line)
                && sender.send(reply).is_err()
            {
                return;
            }
            line.clear();
            too_long = false;
        }
    }
}

/// One call to `warm_up` or `generate`.
struct Run<'a> {
    shared: &'a Shared,
    cancel: &'a CancelToken,
    stops: u64,
}

impl<'a> Run<'a> {
    fn begin(shared: &'a Shared, cancel: &'a CancelToken) -> Self {
        Self {
            shared,
            cancel,
            stops: shared.stops.load(Ordering::SeqCst),
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.is_cancelled() || self.shared.stops.load(Ordering::SeqCst) != self.stops
    }

    fn check_cancel(&self) -> Result<(), AiError> {
        if self.cancelled() {
            Err(AiError::Cancelled)
        } else {
            Ok(())
        }
    }

    /// Waits for the request in front, staying cancellable.
    fn lock(&self) -> Result<MutexGuard<'a, State>, AiError> {
        loop {
            self.check_cancel()?;
            match self.shared.state.try_lock() {
                Ok(state) => return Ok(state),
                Err(TryLockError::Poisoned(state)) => return Ok(state.into_inner()),
                Err(TryLockError::WouldBlock) => thread::sleep(TICK),
            }
        }
    }

    /// Makes sure a worker is running with the model loaded.
    fn ready(&self, state: &mut State) -> Result<Backend, AiError> {
        let shared = self.shared;
        let config = &shared.config;
        if let Some(mut proc) = state.proc.take() {
            // It may have died while idle.
            if matches!(proc.child.try_wait(), Ok(None)) {
                state.proc = Some(proc);
            } else {
                shared.failed(state, proc);
            }
        }
        if state.proc.is_none() {
            if state.crashes >= config.max_crashes {
                return Err(AiError::GaveUp {
                    crashes: state.crashes,
                });
            }
            if state.crashes > 0 {
                let factor = 1u32 << (state.crashes - 1).min(16);
                let until = state.last_crash + config.backoff.saturating_mul(factor);
                while Instant::now() < until {
                    self.check_cancel()?;
                    thread::sleep(TICK);
                }
            }
            let proc = shared.spawn()?;
            let mut load = config.load.clone();
            if load.backend == Backend::Auto && lock(&shared.status).gpu_crashed {
                load.backend = Backend::Cpu;
            }
            proc.send(&ToWorker::Load(load));
            state.proc = Some(proc);
        }
        loop {
            let Some(proc) = state.proc.as_mut() else {
                return Err(AiError::Crashed { backend: None });
            };
            if let (Some(backend), Some(_)) = (proc.backend, proc.load_ms) {
                return Ok(backend);
            }
            // A cancelled load carries on, for the next request to use.
            self.check_cancel()?;
            match proc.replies.recv_timeout(TICK) {
                Ok(FromWorker::Loading { backend }) => proc.backend = Some(backend),
                Ok(FromWorker::Ready { backend, load_ms }) => {
                    proc.backend = Some(backend);
                    proc.load_ms = Some(load_ms);
                    let mut status = lock(&shared.status);
                    status.backend = Some(backend);
                    status.load_ms = Some(load_ms);
                }
                Ok(FromWorker::Error {
                    id: None,
                    kind,
                    message,
                }) => {
                    if let Some(proc) = state.proc.take() {
                        proc.quit();
                    }
                    shared.forget_worker();
                    return Err(AiError::Load { kind, message });
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => {
                    if Instant::now() >= proc.load_deadline
                        && let Some(proc) = state.proc.take()
                    {
                        shared.failed(state, proc);
                        return Err(AiError::TimedOut);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let backend = proc.backend;
                    if let Some(proc) = state.proc.take() {
                        shared.failed(state, proc);
                    }
                    return Err(AiError::Crashed { backend });
                }
            }
        }
    }

    fn answer(
        &self,
        state: &mut State,
        backend: Backend,
        request: &Request,
        on_text: &mut impl FnMut(&str),
    ) -> Result<Answer, AiError> {
        let shared = self.shared;
        let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
        let Some(proc) = state.proc.as_ref() else {
            return Err(AiError::Crashed {
                backend: Some(backend),
            });
        };
        proc.send(&ToWorker::Generate {
            id,
            request: request.clone(),
        });
        let mut deadline = Instant::now() + shared.config.request_timeout;
        // Why we asked the worker to stop, once we have.
        let mut stopping: Option<AiError> = None;
        loop {
            let Some(proc) = state.proc.as_ref() else {
                return Err(AiError::Crashed {
                    backend: Some(backend),
                });
            };
            if stopping.is_none() {
                let why = if self.cancelled() {
                    Some(AiError::Cancelled)
                } else if Instant::now() >= deadline {
                    Some(AiError::TimedOut)
                } else {
                    None
                };
                if why.is_some() {
                    proc.send(&ToWorker::Cancel { id });
                    deadline = Instant::now() + shared.config.cancel_grace;
                    stopping = why;
                }
            } else if Instant::now() >= deadline {
                // It did not react, so it is hung.
                if let Some(proc) = state.proc.take() {
                    shared.failed(state, proc);
                }
                return Err(stopping.unwrap_or(AiError::TimedOut));
            }
            match proc.replies.recv_timeout(TICK) {
                Ok(FromWorker::Text { id: got, piece }) if got == id && stopping.is_none() => {
                    on_text(&piece);
                }
                Ok(FromWorker::Done {
                    id: got,
                    text,
                    timings,
                    truncated,
                }) if got == id => {
                    state.crashes = 0;
                    return match stopping {
                        Some(why) => Err(why),
                        None => Ok(Answer {
                            text,
                            backend,
                            first_piece: Duration::from_millis(timings.first_piece_ms),
                            total: Duration::from_millis(timings.total_ms),
                            truncated,
                            reused_system: timings.reused_system,
                        }),
                    };
                }
                Ok(FromWorker::Error {
                    id: got,
                    kind,
                    message,
                }) if got == Some(id) => {
                    return Err(stopping.unwrap_or(AiError::Request { kind, message }));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    if let Some(proc) = state.proc.take() {
                        shared.failed(state, proc);
                    }
                    return Err(AiError::Crashed {
                        backend: Some(backend),
                    });
                }
            }
        }
    }
}
