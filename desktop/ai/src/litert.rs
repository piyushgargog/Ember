//! The real engine, on top of the thin wrappers in `ffi`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::ffi::{
    Chunk as RawChunk, Conversation, Engine as RawEngine, Library, Setup, Status, readable_folder,
};
use crate::protocol::{Backend, ErrorKind, LoadOptions, Message, Request, Role};
use crate::worker::{Chunk, Engine, EngineError, Sink};

/// The turn that makes the engine process a system prompt ahead of the clones.
/// The C API cannot do it otherwise with Gemma's template.
const WARM_UP: &str = "Reply with OK only.";

#[derive(PartialEq)]
struct Key {
    system: String,
    constrained: bool,
    top_k: u32,
    temperature: f32,
}

/// A conversation that holds only the processed system prompt, and a clone of it
/// made ahead of time because creating a constrained one takes over a second.
struct Base {
    key: Key,
    conversation: Conversation,
    spare: Option<Conversation>,
    /// Messages that clones of this base have already read.
    seen: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct LiteRt {
    // Conversations are declared first so that they are dropped before the engine.
    active: Option<Conversation>,
    base: Option<Base>,
    engine: Option<RawEngine>,
}

fn library_path(given: Option<&str>) -> Option<PathBuf> {
    let name = libloading::library_filename("litert-lm");
    let path = match given {
        Some(given) => {
            let given = PathBuf::from(given);
            if given.is_dir() {
                given.join(name)
            } else {
                given
            }
        }
        None => std::env::current_exe().ok()?.parent()?.join(name),
    };
    // Never a bare name, which the system would search for.
    std::path::absolute(path).ok().filter(|p| p.is_file())
}

fn failed(what: &str, status: Status) -> EngineError {
    // The engine's own message can quote the prompt, so only the code is passed on.
    let kind = if status.is_too_long() {
        ErrorKind::TooLong
    } else {
        ErrorKind::Engine
    };
    EngineError::new(kind, format!("{what} failed: {}", status.name()))
}

/// The last message, with what was recorded in front of its words.
fn last_json(last: &Message, audio: Option<&str>) -> Value {
    let mut message = message_json(last.role, &last.content);
    if let (Some(audio), Some(parts)) = (audio, message["content"].as_array_mut()) {
        parts.insert(0, json!({"type": "audio", "blob": audio}));
    }
    message
}

fn message_json(role: Role, content: &str) -> Value {
    let role = match role {
        Role::User => "user",
        Role::Assistant => "assistant",
    };
    json!({"role": role, "content": [{"type": "text", "text": content}]})
}

/// The text inside one streamed message.
fn piece(message: &[u8]) -> String {
    let Ok(value) = serde_json::from_str::<Value>(&String::from_utf8_lossy(message)) else {
        return String::new();
    };
    match &value["content"] {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect(),
        _ => String::new(),
    }
}

/// Without this a model can fill the whole answer with blank lines. The text is
/// edited in place because parsing it would lose the order of the properties.
fn tighten(schema: &str) -> String {
    let body = schema.trim_start().strip_prefix('{');
    match body {
        Some(body) if !schema.contains("\"x-guidance\"") => {
            let comma = if body.trim_start().starts_with('}') {
                ""
            } else {
                ","
            };
            format!("{{\"x-guidance\":{{\"whitespace_flexible\":false}}{comma}{body}")
        }
        _ => schema.to_owned(),
    }
}

fn key_of(request: &Request) -> Key {
    let constrained = request.schema.is_some();
    Key {
        system: request.system.clone(),
        constrained,
        top_k: request
            .top_k
            .unwrap_or(if constrained { 1 } else { 40 })
            .max(1),
        temperature: request
            .temperature
            .unwrap_or(if constrained { 0.1 } else { 0.3 })
            .max(0.0),
    }
}

fn create(engine: &RawEngine, key: &Key, history: &[Message]) -> Result<Conversation, EngineError> {
    let system =
        (!key.system.is_empty()).then(|| json!([{"type": "text", "text": key.system}]).to_string());
    let history = (!history.is_empty()).then(|| {
        let turns: Vec<Value> = history
            .iter()
            .map(|m| message_json(m.role, &m.content))
            .collect();
        Value::from(turns).to_string()
    });
    engine
        .conversation(&Setup {
            system: system.as_deref(),
            history: history.as_deref(),
            constrained: key.constrained,
            top_k: key.top_k,
            temperature: key.temperature,
        })
        .map_err(|s| failed("creating the conversation", s))
}

impl LiteRt {
    fn base(&mut self, key: Key) -> Result<Conversation, EngineError> {
        let engine = self.engine.as_ref().ok_or_else(not_loaded)?;
        if self.base.as_ref().is_none_or(|b| b.key != key) {
            self.base = None;
            let conversation = create(engine, &key, &[])?;
            conversation
                .send_and_wait(&message_json(Role::User, WARM_UP).to_string(), 4)
                .map_err(|s| failed("reading the system prompt", s))?;
            self.base = Some(Base {
                key,
                conversation,
                spare: None,
                seen: HashSet::from([WARM_UP.to_owned()]),
            });
        }
        let base = self.base.as_mut().ok_or_else(not_loaded)?;
        match base.spare.take() {
            Some(spare) => Ok(spare),
            None => base
                .conversation
                .duplicate()
                .map_err(|s| failed("copying the conversation", s)),
        }
    }
}

fn not_loaded() -> EngineError {
    EngineError::new(ErrorKind::NotLoaded, "the model is not loaded")
}

impl Engine for LiteRt {
    fn load(&mut self, options: &LoadOptions) -> Result<(), EngineError> {
        self.close();
        if !Path::new(&options.model).is_file() {
            return Err(EngineError::new(
                ErrorKind::ModelMissing,
                "the model file is not there",
            ));
        }
        let path = library_path(options.library.as_deref()).ok_or_else(|| {
            EngineError::new(ErrorKind::LibraryMissing, "LiteRT-LM is not installed")
        })?;
        let library =
            Library::open(&path).map_err(|e| EngineError::new(ErrorKind::LibraryMissing, e))?;
        let backend = if options.backend == Backend::Cpu {
            "cpu"
        } else {
            "gpu"
        };
        let _ = std::fs::create_dir_all(&options.cache_dir);
        // Only the folders: the file name decides the cache's file names.
        let model = Path::new(&options.model);
        let model = match (model.parent(), model.file_name()) {
            (Some(folder), Some(name)) if !folder.as_os_str().is_empty() => {
                Path::new(&readable_folder(folder))
                    .join(name)
                    .to_string_lossy()
                    .into_owned()
            }
            _ => options.model.clone(),
        };
        let engine = library
            .engine(
                &model,
                backend,
                &readable_folder(Path::new(&options.cache_dir)),
                options.context_tokens,
            )
            .map_err(|(status, detail)| {
                // Nothing private has been given to the library yet.
                let detail: String = detail.chars().take(300).collect();
                EngineError::new(
                    ErrorKind::Load,
                    format!("loading on {backend} failed: {} {detail}", status.name()),
                )
            })?;
        self.engine = Some(engine);
        Ok(())
    }

    fn start(&mut self, request: &Request, mut sink: Sink) -> Result<bool, EngineError> {
        let (last, history) = request.messages.split_last().ok_or_else(not_loaded)?;
        let key = key_of(request);
        // With a schema the engine fails when a clone reads a message that an
        // earlier clone of the same base already read (seen with 0.21.0).
        let repeated = key.constrained
            && self
                .base
                .as_ref()
                .is_some_and(|b| b.key == key && b.seen.contains(last.content.trim()));
        let reuse =
            request.reuse_system && history.is_empty() && !request.system.is_empty() && !repeated;
        let mut reused = false;
        let conversation = if reuse {
            reused = self.base.as_ref().is_some_and(|b| b.key == key);
            let conversation = self.base(key)?;
            if let Some(base) = &mut self.base {
                base.seen.insert(last.content.trim().to_owned());
            }
            conversation
        } else {
            create(self.engine.as_ref().ok_or_else(not_loaded)?, &key, history)?
        };
        let schema = request.schema.as_deref().map(tighten);
        let message = last_json(last, request.audio.as_deref()).to_string();
        let conversation = self.active.insert(conversation);
        conversation
            .send_streaming(
                &message,
                schema.as_deref(),
                request.max_tokens,
                move |chunk| match chunk {
                    RawChunk::Message(bytes) => sink(Chunk::Text(piece(bytes))),
                    RawChunk::End { truncated } => sink(Chunk::Finished { truncated }),
                    RawChunk::Error(status) => sink(Chunk::Failed(failed("generation", status))),
                },
            )
            .map_err(|s| failed("sending the message", s))?;
        Ok(reused)
    }

    fn cancel(&mut self) {
        if let Some(active) = &self.active {
            active.cancel();
        }
    }

    fn finish(&mut self) {
        if let Some(active) = self.active.take() {
            active.wait();
        }
    }

    fn forget(&mut self) {
        self.base = None;
    }

    fn prepare(&mut self) {
        // Unconstrained clones are instant; only constrained ones are worth making early.
        if let Some(base) = &mut self.base
            && base.key.constrained
            && base.spare.is_none()
        {
            base.spare = base.conversation.duplicate().ok();
        }
    }

    fn close(&mut self) {
        self.finish();
        self.base = None;
        self.engine = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_shapes_of_content() {
        assert_eq!(
            piece(r#"{"content":[{"type":"text","text":"नम"}]}"#.as_bytes()),
            "नम"
        );
        assert_eq!(piece(br#"{"content":"hi"}"#), "hi");
        assert_eq!(piece(b"not json"), "");
    }

    #[test]
    fn schema_gets_the_whitespace_rule_once_and_keeps_its_order() {
        let tight = tighten(r#"{"z":1,"a":2}"#);
        assert_eq!(
            tight,
            r#"{"x-guidance":{"whitespace_flexible":false},"z":1,"a":2}"#
        );
        assert_eq!(tighten(&tight), tight);
        assert!(serde_json::from_str::<Value>(&tighten("{}")).is_ok());
    }
}
