//! One JSON object per line in both directions.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Backend {
    Gpu,
    Cpu,
    /// GPU first, CPU if the GPU cannot be used.
    #[default]
    Auto,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
}

impl Message {
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LoadOptions {
    pub model: String,
    /// Holds compiled model data only.
    pub cache_dir: String,
    pub backend: Backend,
    /// Prompt and answer together.
    pub context_tokens: u32,
    /// The LiteRT-LM library file or its folder; the program's own folder if absent.
    pub library: Option<String>,
}

/// What to generate. It holds private text, so it has no `Debug`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub system: String,
    /// Oldest first; the last one must be from the user.
    pub messages: Vec<Message>,
    /// JSON schema the answer is held to, as text: the model writes the
    /// properties in the order they appear here, which affects the answer.
    pub schema: Option<String>,
    pub max_tokens: u32,
    /// 0.1 with a schema and 0.3 without, if absent.
    pub temperature: Option<f32>,
    /// 1 with a schema and 40 without, if absent.
    pub top_k: Option<u32>,
    /// Keep the processed system prompt for the next request with the same one.
    /// Worth it for a long prompt that does not change; ignored when there is history.
    pub reuse_system: bool,
    /// A WAV recording (16 kHz, one channel) as Base64 that belongs to the last message. It never touches the disk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<String>,
}

impl Default for Request {
    fn default() -> Self {
        Self {
            system: String::new(),
            messages: Vec::new(),
            schema: None,
            max_tokens: 512,
            temperature: None,
            top_k: None,
            reuse_system: false,
            audio: None,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToWorker {
    Load(LoadOptions),
    Generate { id: u64, request: Request },
    Cancel { id: u64 },
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    BadRequest,
    LibraryMissing,
    ModelMissing,
    Load,
    NotLoaded,
    /// The prompt does not fit the context window.
    TooLong,
    Engine,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Timings {
    pub first_piece_ms: u64,
    pub total_ms: u64,
    pub reused_system: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FromWorker {
    /// Sent before each backend is tried, so a crash can be blamed on it.
    Loading {
        backend: Backend,
    },
    Ready {
        backend: Backend,
        load_ms: u64,
    },
    Text {
        id: u64,
        piece: String,
    },
    Done {
        id: u64,
        text: String,
        timings: Timings,
        /// The context window filled up and the answer stops short.
        truncated: bool,
    },
    /// `id` is absent for errors that are not about one request.
    Error {
        id: Option<u64>,
        kind: ErrorKind,
        message: String,
    },
}
