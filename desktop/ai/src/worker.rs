//! The worker process: reads requests, drives an engine, writes replies.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

use crate::ffi;
use crate::protocol::{
    Backend, ErrorKind, FromWorker, LoadOptions, Request, Role, Timings, ToWorker,
};

/// Time the main thread gets to leave by itself once the app is gone.
const EOF_GRACE: Duration = Duration::from_secs(2);

/// Asks a running or queued request to stop.
#[derive(Clone, Default, Debug)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Runs the worker on this process's stdin and stdout until told to quit or the
/// app goes away. Call it before printing anything.
pub fn worker_main() -> i32 {
    ffi::harden_worker_process();
    // The engine and the GPU driver print as they like; keep that off the protocol.
    let Ok(output) = ffi::take_protocol_stdout() else {
        return 2;
    };
    let code = run_worker(crate::litert::LiteRt::default(), std::io::stdin(), output);
    // Engine threads may still be running; skip their teardown.
    ffi::hard_exit(code)
}

#[doc(hidden)]
pub enum Chunk {
    Text(String),
    Finished { truncated: bool },
    Failed(EngineError),
}

#[doc(hidden)]
pub struct EngineError {
    pub kind: ErrorKind,
    /// Must not contain any prompt or answer text.
    pub message: String,
}

impl EngineError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

#[doc(hidden)]
pub type Sink = Box<dyn FnMut(Chunk) + Send>;

/// What the worker loop needs from LiteRT-LM.
#[doc(hidden)]
pub trait Engine {
    /// `options.backend` is `Gpu` or `Cpu` here.
    fn load(&mut self, options: &LoadOptions) -> Result<(), EngineError>;
    /// Starts generating. The sink gets pieces and then exactly one end.
    /// Returns whether a processed system prompt was reused.
    fn start(&mut self, request: &Request, sink: Sink) -> Result<bool, EngineError>;
    fn cancel(&mut self);
    /// Releases what the last request held, after its end arrived.
    fn finish(&mut self);
    /// Drops processed system prompts, after one of them led to an error.
    fn forget(&mut self) {}
    /// Called when idle, to get ahead on the next request.
    fn prepare(&mut self) {}
    fn close(&mut self) {}
}

enum Event {
    Command(ToWorker),
    Bad,
    Eof,
    Chunk(u64, Chunk),
}

struct Worker<E, W> {
    engine: E,
    output: W,
    events: Receiver<Event>,
    sender: Sender<Event>,
    queue: VecDeque<ToWorker>,
    loaded: bool,
}

#[doc(hidden)]
pub fn run_worker<E: Engine>(
    engine: E,
    input: impl Read + Send + 'static,
    output: impl Write,
) -> i32 {
    let (sender, events) = mpsc::channel();
    let reader_sender = sender.clone();
    thread::spawn(move || read_commands(input, &reader_sender));
    let mut worker = Worker {
        engine,
        output,
        events,
        sender,
        queue: VecDeque::new(),
        loaded: false,
    };
    let code = worker.run();
    worker.engine.close();
    code
}

fn read_commands(input: impl Read, sender: &Sender<Event>) {
    let mut input = BufReader::new(input);
    let mut line = Vec::new();
    loop {
        line.clear();
        match input.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let event = serde_json::from_slice(&line).map_or(Event::Bad, Event::Command);
        if sender.send(event).is_err() {
            return;
        }
    }
    let _ = sender.send(Event::Eof);
    // The main thread can be stuck inside a long engine call.
    thread::sleep(EOF_GRACE);
    ffi::hard_exit(0);
}

/// Why the loop ends.
struct Stop(i32);

impl<E: Engine, W: Write> Worker<E, W> {
    fn run(&mut self) -> i32 {
        loop {
            match self.step() {
                Ok(()) => {}
                Err(Stop(code)) => return code,
            }
        }
    }

    fn step(&mut self) -> Result<(), Stop> {
        let command = match self.queue.pop_front() {
            Some(command) => command,
            None => match self.events.recv() {
                Ok(Event::Command(command)) => command,
                Ok(Event::Bad) => return self.error(None, bad("unreadable request")),
                Ok(Event::Chunk(..)) => return Ok(()),
                Ok(Event::Eof) | Err(_) => return Err(Stop(0)),
            },
        };
        match command {
            ToWorker::Load(options) => self.load(options),
            ToWorker::Generate { id, request } => self.generate(id, request),
            ToWorker::Cancel { .. } => Ok(()),
            ToWorker::Quit => Err(Stop(0)),
        }
    }

    fn send(&mut self, reply: &FromWorker) -> Result<(), Stop> {
        let mut line = serde_json::to_vec(reply).map_err(|_| Stop(3))?;
        line.push(b'\n');
        self.output
            .write_all(&line)
            .and_then(|()| self.output.flush())
            .map_err(|_| Stop(0))
    }

    fn error(&mut self, id: Option<u64>, error: EngineError) -> Result<(), Stop> {
        self.send(&FromWorker::Error {
            id,
            kind: error.kind,
            message: error.message,
        })
    }

    fn load(&mut self, mut options: LoadOptions) -> Result<(), Stop> {
        let started = Instant::now();
        let choices: &[Backend] = match options.backend {
            Backend::Gpu => &[Backend::Gpu],
            Backend::Cpu => &[Backend::Cpu],
            Backend::Auto => &[Backend::Gpu, Backend::Cpu],
        };
        if self.loaded {
            self.engine.close();
            self.loaded = false;
        }
        let mut failure = bad("no backend");
        for &backend in choices {
            self.send(&FromWorker::Loading { backend })?;
            options.backend = backend;
            match self.engine.load(&options) {
                Ok(()) => {
                    self.loaded = true;
                    let load_ms = millis(started);
                    return self.send(&FromWorker::Ready { backend, load_ms });
                }
                Err(error) => {
                    let missing = matches!(
                        error.kind,
                        ErrorKind::LibraryMissing | ErrorKind::ModelMissing
                    );
                    failure = error;
                    if missing {
                        break;
                    }
                }
            }
        }
        self.error(None, failure)
    }

    fn generate(&mut self, id: u64, mut request: Request) -> Result<(), Stop> {
        if !self.loaded {
            let error = EngineError::new(ErrorKind::NotLoaded, "the model is not loaded");
            return self.error(Some(id), error);
        }
        if request.messages.last().map(|m| m.role) != Some(Role::User) {
            return self.error(Some(id), bad("the last message must be from the user"));
        }
        clean(&mut request);
        let started = Instant::now();
        let mut reused_system = match self.start(id, &request) {
            Ok(reused) => reused,
            Err(error) => return self.error(Some(id), error),
        };
        let mut text = String::new();
        let mut first_piece_ms = 0;
        let mut cancelled = false;
        let end = loop {
            match self.events.recv() {
                Ok(Event::Chunk(chunk_id, chunk)) if chunk_id == id => match chunk {
                    Chunk::Text(piece) if !piece.is_empty() && !cancelled => {
                        if text.is_empty() {
                            first_piece_ms = millis(started);
                        }
                        text.push_str(&piece);
                        self.send(&FromWorker::Text { id, piece })?;
                    }
                    Chunk::Text(_) => {}
                    Chunk::Finished { truncated } => break Ok(truncated),
                    // A reused prompt is only a shortcut: try once without it.
                    Chunk::Failed(_) if reused_system && text.is_empty() && !cancelled => {
                        self.engine.finish();
                        self.engine.forget();
                        request.reuse_system = false;
                        reused_system = match self.start(id, &request) {
                            Ok(reused) => reused,
                            Err(error) => break Err(error),
                        };
                    }
                    Chunk::Failed(error) => break Err(error),
                },
                Ok(Event::Chunk(..)) => {}
                Ok(Event::Command(ToWorker::Cancel { id: other })) => {
                    if other == id {
                        cancelled = true;
                        self.engine.cancel();
                    } else {
                        self.drop_queued(other)?;
                    }
                }
                Ok(Event::Command(ToWorker::Quit)) => {
                    self.engine.cancel();
                    self.drain(id);
                    self.engine.finish();
                    return Err(Stop(0));
                }
                Ok(Event::Command(command)) => self.queue.push_back(command),
                Ok(Event::Bad) => self.error(None, bad("unreadable request"))?,
                Ok(Event::Eof) | Err(_) => {
                    self.engine.cancel();
                    return Err(Stop(0));
                }
            }
        };
        self.engine.finish();
        match end {
            _ if cancelled => self.error(
                Some(id),
                EngineError::new(ErrorKind::Cancelled, "cancelled"),
            )?,
            Ok(truncated) => {
                let timings = Timings {
                    first_piece_ms,
                    total_ms: millis(started),
                    reused_system,
                };
                self.send(&FromWorker::Done {
                    id,
                    text,
                    timings,
                    truncated,
                })?;
            }
            Err(error) => self.error(Some(id), error)?,
        }
        self.prepare_if_idle();
        Ok(())
    }

    fn start(&mut self, id: u64, request: &Request) -> Result<bool, EngineError> {
        let sender = self.sender.clone();
        let sink: Sink = Box::new(move |chunk| {
            let _ = sender.send(Event::Chunk(id, chunk));
        });
        let started = self.engine.start(request, sink);
        if started.is_err() {
            self.engine.finish();
        }
        started
    }

    fn prepare_if_idle(&mut self) {
        if !self.queue.is_empty() {
            return;
        }
        match self.events.try_recv() {
            Ok(Event::Command(command)) => self.queue.push_back(command),
            Ok(Event::Eof) => self.queue.push_back(ToWorker::Quit),
            Ok(_) => {}
            Err(_) => self.engine.prepare(),
        }
    }

    fn drop_queued(&mut self, id: u64) -> Result<(), Stop> {
        let before = self.queue.len();
        self.queue
            .retain(|c| !matches!(c, ToWorker::Generate { id: queued, .. } if *queued == id));
        if self.queue.len() < before {
            let error = EngineError::new(ErrorKind::Cancelled, "cancelled");
            return self.error(Some(id), error);
        }
        Ok(())
    }

    /// Waits a moment for the engine to confirm a cancel.
    fn drain(&mut self, id: u64) {
        let deadline = Instant::now() + EOF_GRACE;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match self.events.recv_timeout(left) {
                Ok(Event::Chunk(chunk_id, Chunk::Finished { .. } | Chunk::Failed(_)))
                    if chunk_id == id =>
                {
                    return;
                }
                Ok(_) => {}
                Err(_) => return,
            }
        }
    }
}

fn bad(message: &str) -> EngineError {
    EngineError::new(ErrorKind::BadRequest, message)
}

fn millis(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Record text, shared text and SMS can contain the model's own turn markers.
/// Remove them so that data can never open a new "system" turn.
fn clean(request: &mut Request) {
    request.system = strip_turn_markers(&request.system);
    for message in &mut request.messages {
        message.content = strip_turn_markers(&message.content);
    }
}

/// Replaces tokens such as `<|turn>`, `<turn|>`, `<start_of_turn>` and
/// `<|tool_call|>` with a space, like `stripTurnMarkers` in the web app.
fn strip_turn_markers(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('<') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let end = after.find(|c: char| c == '<' || c == '>' || c.is_whitespace());
        match end {
            Some(end) if after[end..].starts_with('>') && is_marker(&after[..end]) => {
                out.push(' ');
                rest = &after[end + 1..];
            }
            _ => {
                out.push('<');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn is_marker(inside: &str) -> bool {
    if let Some(name) = inside
        .strip_prefix('|')
        .or_else(|| inside.strip_suffix('|'))
    {
        return name.chars().count() <= 33;
    }
    let tag = inside
        .strip_prefix('/')
        .unwrap_or(inside)
        .to_ascii_lowercase();
    if ["bos", "eos", "pad", "mask", "unk"].contains(&tag.as_str()) {
        return true;
    }
    if let Some(number) = tag.strip_prefix("unused") {
        return (1..=3).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_digit());
    }
    tag.strip_prefix("start_of_")
        .or_else(|| tag.strip_prefix("end_of_"))
        .is_some_and(|word| {
            (1..=16).contains(&word.len())
                && word.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
}

#[cfg(test)]
mod tests {
    use super::strip_turn_markers;

    #[test]
    fn turn_markers_go_and_ordinary_text_stays() {
        for marker in [
            "<|turn>",
            "<turn|>",
            "<start_of_turn>",
            "</END_OF_TURN>",
            "<|tool_call|>",
            "<bos>",
            "<unused12>",
        ] {
            assert_eq!(
                strip_turn_markers(&format!("a{marker}b")),
                "a b",
                "{marker}"
            );
        }
        for ordinary in [
            "a < b > c",
            "<div>hi</div>",
            "<unused>",
            "x<y",
            "<a|b c>",
            "मंगल <बैंक>",
        ] {
            assert_eq!(strip_turn_markers(ordinary), ordinary);
        }
        assert_eq!(strip_turn_markers("<<|x>|turn>"), "< |turn>");
    }
}
