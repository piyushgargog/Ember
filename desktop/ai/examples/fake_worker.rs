//! A worker with a pretend engine, for the tests. The last message says what to
//! do; flags on the command line say how loading and the pipes behave.

use std::io::{self, Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use ember_ai::testing::{Chunk, Engine, EngineError, Sink, run_worker};
use ember_ai::{Ai, Backend, CancelToken, Config, ErrorKind, LoadOptions, Request};

#[derive(Default)]
struct Fake {
    flags: Vec<String>,
    cancelled: Arc<AtomicBool>,
}

impl Fake {
    fn has(&self, flag: &str) -> bool {
        self.flags.iter().any(|f| f == flag)
    }
}

fn print_garbage() {
    let mut out = io::stdout().lock();
    let _ = out.write_all(b"W0000 engine noise\n\xff\xfe\n{\"type\":\"nonsense\"}\n{broken\n");
    let _ = out.flush();
}

impl Engine for Fake {
    fn load(&mut self, options: &LoadOptions) -> Result<(), EngineError> {
        let gpu = options.backend == Backend::Gpu;
        if self.has("--crash-on-load") || (gpu && self.has("--crash-on-gpu")) {
            std::process::abort();
        }
        if self.has("--slow-load") {
            thread::sleep(Duration::from_secs(60));
        }
        if self.has("--missing") {
            return Err(EngineError::new(ErrorKind::ModelMissing, "no model"));
        }
        if gpu && self.has("--no-gpu") {
            return Err(EngineError::new(ErrorKind::Load, "no GPU"));
        }
        if self.has("--garbage") {
            print_garbage();
        }
        Ok(())
    }

    fn start(&mut self, request: &Request, mut sink: Sink) -> Result<bool, EngineError> {
        let prompt = request
            .messages
            .last()
            .map_or("", |m| &m.content)
            .to_owned();
        let system = request.system.clone();
        self.cancelled = Arc::new(AtomicBool::new(false));
        let cancelled = self.cancelled.clone();
        if prompt == "garbage" {
            print_garbage();
        }
        let reuse = request.reuse_system;
        thread::spawn(move || {
            match prompt.as_str() {
                "system" => sink(Chunk::Text(system)),
                "crash" => {
                    sink(Chunk::Text("half an ".into()));
                    thread::sleep(Duration::from_millis(200));
                    std::process::abort();
                }
                "slow" => {
                    while !cancelled.load(Ordering::SeqCst) {
                        sink(Chunk::Text("tick ".into()));
                        thread::sleep(Duration::from_millis(20));
                    }
                }
                "deaf" => loop {
                    thread::sleep(Duration::from_secs(1));
                },
                "long" => {
                    for _ in 0..3000 {
                        sink(Chunk::Text("लंबा ".repeat(100)));
                    }
                }
                "stale" if reuse => {
                    let error = EngineError::new(ErrorKind::Engine, "stale");
                    return sink(Chunk::Failed(error));
                }
                "too long" => {
                    let error = EngineError::new(ErrorKind::TooLong, "too long");
                    return sink(Chunk::Failed(error));
                }
                _ => {
                    for c in prompt.chars() {
                        sink(Chunk::Text(c.to_string()));
                    }
                }
            }
            if cancelled.load(Ordering::SeqCst) {
                sink(Chunk::Failed(EngineError::new(
                    ErrorKind::Cancelled,
                    "stop",
                )));
            } else {
                sink(Chunk::Finished { truncated: false });
            }
        });
        Ok(reuse)
    }

    fn cancel(&mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    fn finish(&mut self) {}
}

/// Writes one byte at a time, so that characters arrive cut in the middle.
struct Bytewise<W>(W);

impl<W: Write> Write for Bytewise<W> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let n = buffer.len().min(1);
        self.0.write_all(&buffer[..n])?;
        self.0.flush()?;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// Never reports the end of input, as a worker stuck elsewhere would not.
struct NoEnd<R>(R);

impl<R: Read> Read for NoEnd<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self.0.read(buffer)? {
            0 => loop {
                thread::sleep(Duration::from_secs(1));
            },
            n => Ok(n),
        }
    }
}

/// Stands in for the app in the test of what happens when it is killed.
fn parent() -> ! {
    let load = LoadOptions {
        model: String::new(),
        cache_dir: String::new(),
        backend: Backend::Cpu,
        context_tokens: 4096,
        library: None,
    };
    let program = std::env::current_exe().expect("own path");
    let ai = Ai::new(Config::new(program, vec!["--ignore-eof".into()], load));
    ai.warm_up(&CancelToken::new()).expect("warm up");
    println!("{}", ai.worker_pid().expect("a worker"));
    loop {
        thread::sleep(Duration::from_secs(1));
    }
}

fn main() {
    let flags: Vec<String> = std::env::args().skip(1).collect();
    let engine = Fake {
        flags,
        ..Fake::default()
    };
    if engine.has("--parent") {
        parent();
    }
    let input: Box<dyn Read + Send> = if engine.has("--ignore-eof") {
        Box::new(NoEnd(io::stdin()))
    } else {
        Box::new(io::stdin())
    };
    let bytewise = engine.has("--bytewise");
    let code = if bytewise {
        run_worker(engine, input, Bytewise(io::stdout()))
    } else {
        run_worker(engine, input, io::stdout())
    };
    std::process::exit(code);
}
