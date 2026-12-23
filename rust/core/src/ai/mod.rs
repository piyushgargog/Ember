//! The offline assistant's logic (`app/src/ai`), without the model's engine.
//!
//! [`ask`] reads a request and answers with what it understood; [`carry_out`] does it, with one Undo. The model is
//! whatever implements [`Model`], and the parser of typed text is given in [`Env`].
pub mod agent;
pub mod app_actions;
pub mod assistant;
pub mod carry_out;
pub mod facts;
pub mod fields;
pub mod hinglish;
mod hinglish_tables;
pub mod model;
pub mod proactive;
pub mod record_actions;
pub mod task_commands;
mod text;

use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Record;

pub use assistant::{ChatMessage, Repayment, Reply, ask, second_opinion};
pub use carry_out::{Done, carry_out};
pub use model::{Message, Model, Request, Role};
pub use text::record_name;

/// A new thing read from words, to be shown as a card and saved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Proposal {
    #[serde(rename = "type")]
    pub kind: String,
    pub fields: Record,
    pub summary: String,
}

/// The parser of typed text (`parseQuick` in `app/src/lib/parse.ts`).
pub type Parser<'a> = &'a dyn Fn(&str, i64, &TimeZone) -> Proposal;

/// The time, the place and the parser the assistant works with.
pub struct Env<'a> {
    pub now: i64,
    pub zone: &'a TimeZone,
    pub parse: Parser<'a>,
}

impl Env<'_> {
    fn proposal(&self, text: &str) -> Proposal {
        (self.parse)(text, self.now, self.zone)
    }

    /// The time the parser reads in `text`.
    fn due(&self, text: &str) -> Option<i64> {
        let due = self
            .proposal(text)
            .fields
            .get("due")
            .and_then(Value::as_f64);
        due.map(|due| due as i64)
    }
}
