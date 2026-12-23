//! Ember's offline AI. Gemma runs through the LiteRT-LM C library in a separate
//! worker process, so a crash in the engine or the GPU driver ends only that
//! process. Prompts and answers are never logged or written to disk here.
//!
//! The app calls [`worker_main`] when started with its worker argument, and uses
//! [`Ai`] everywhere else.

mod app;
mod ffi;
mod litert;
mod model;
pub mod protocol;
mod worker;

pub use app::{Ai, AiError, Answer, Config};
pub use model::{MODEL, ModelError, Pinned, check_file, check_model, download, fetch_small};
pub use protocol::{Backend, ErrorKind, LoadOptions, Message, Request, Role};
pub use worker::{CancelToken, worker_main};

/// Lets tests run the real worker loop around a fake engine.
#[doc(hidden)]
pub mod testing {
    pub use crate::worker::{Chunk, Engine, EngineError, Sink, run_worker};
}
