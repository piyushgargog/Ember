//! JSON as the web app writes it.
use std::borrow::Cow;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{Error, Result};

/// Reads JSON written by JavaScript. A text cut in the middle of an emoji leaves half a character (`"\ud83d"`),
/// which JavaScript accepts and Rust does not. It is read as U+FFFD so the record still opens.
pub fn parse<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes)
        .or_else(|error| match mend_half_characters(bytes) {
            Cow::Borrowed(_) => Err(error),
            Cow::Owned(mended) => serde_json::from_slice(&mended),
        })
        // The parser's own message can quote the text, so it is not passed on.
        .map_err(|_| Error::invalid("Unreadable data"))
}

pub fn text(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::invalid("Data could not be written"))
}

pub fn value(value: &impl Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|_| Error::invalid("Data could not be written"))
}

fn mend_half_characters(bytes: &[u8]) -> Cow<'_, [u8]> {
    let unit = |at: usize| -> Option<u16> {
        let escape = bytes.get(at..at + 6)?;
        if &escape[..2] != b"\\u" {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(&escape[2..]).ok()?, 16).ok()
    };
    let mut out: Option<Vec<u8>> = None;
    let mut at = 0;
    while at < bytes.len() {
        let (take, broken) = match (bytes[at], unit(at)) {
            (b'\\', Some(0xD800..=0xDBFF)) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => {
                (12, false)
            }
            (b'\\', Some(0xD800..=0xDFFF)) => (6, true),
            (b'\\', _) => (2.min(bytes.len() - at), false),
            _ => (1, false),
        };
        if broken {
            out.get_or_insert_with(|| bytes[..at].to_vec())
                .extend_from_slice(b"\\ufffd");
        } else if let Some(out) = &mut out {
            out.extend_from_slice(&bytes[at..at + take]);
        }
        at += take;
    }
    out.map_or(Cow::Borrowed(bytes), Cow::Owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_an_emoji_does_not_make_a_record_unreadable() {
        let read = |text: &str| {
            parse::<Value>(text.as_bytes()).unwrap()["t"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        assert_eq!(read(r#"{"t":"chai \ud83d"}"#), "chai \u{fffd}");
        assert_eq!(read(r#"{"t":"\udc00 x \ud83d\ude00"}"#), "\u{fffd} x 😀");
        assert_eq!(
            read(r#"{"t":"a \\ud83d b \ud83d"}"#),
            "a \\ud83d b \u{fffd}"
        );
        assert!(parse::<Value>(b"{\"t\":").is_err());
    }

    #[test]
    fn numbers_survive_a_round_trip() {
        for number in ["80", "80.55", "0.1", "1766485800000", "123456.789", "2.675"] {
            assert_eq!(
                text(&parse::<Value>(number.as_bytes()).unwrap()).unwrap(),
                number
            );
        }
    }
}
