//! The language model behind a small trait; the engine that runs it lives elsewhere.
use serde_json::Value;

use crate::Result;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    User,
    Model,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub role: Role,
    pub text: String,
}

pub struct Request<'a> {
    pub system: &'a str,
    pub messages: &'a [Message],
    /// A JSON schema to hold the answer to.
    pub schema: Option<&'a Value>,
    pub max_tokens: u32,
    pub temperature: f32,
    pub top_k: u32,
    /// Called with each piece of the answer as it is written.
    pub on_token: Option<&'a mut dyn FnMut(&str)>,
}

/// One answer at a time: an implementation shared between tasks has to queue them itself. With no model on the
/// device, answer with an empty string (or an error): the rules then answer alone.
pub trait Model {
    fn generate(&self, request: Request<'_>) -> Result<String>;
}

/// Removes the model's own turn markers, so that text inside a record can never open a new turn.
pub fn strip_turn_markers(text: &str) -> String {
    super::text::js!(i r"<\|[^<>\s]{0,32}>|<[^<>\s]{0,32}\|>|<\/?(?:start|end)_of_\w{1,16}>|<\/?(?:bos|eos|pad|mask|unk|unused\d{1,3})>")
        .replace_all(text, " ")
}

/// One question, one answer. The sampling is what the phone's engine uses with and without a schema.
pub(super) fn generate(
    model: &dyn Model,
    system: &str,
    prompt: &str,
    max_tokens: u32,
    schema: Option<&Value>,
) -> Result<String> {
    let messages = [Message {
        role: Role::User,
        text: strip_turn_markers(prompt),
    }];
    let (temperature, top_k) = if schema.is_some() {
        (0.1, 1)
    } else {
        (0.3, 40)
    };
    model.generate(Request {
        system: &strip_turn_markers(system),
        messages: &messages,
        schema,
        max_tokens,
        temperature,
        top_k,
        on_token: None,
    })
}
