//! Hindi script as the Hinglish people type (`spokenHinglish` in `app/src/ai/voice.ts`).
use super::{
    hinglish_tables::{Kind, TOKENS, WORDS},
    text::js,
};

/// Devanagari to ITRANS, with the last "a" of a word left out as in Hindi.
fn transliterate(word: &str) -> String {
    let mut out = String::new();
    let mut rest = word;
    let mut consonant = false;
    while !rest.is_empty() {
        let token = TOKENS.iter().find(|(token, ..)| rest.starts_with(token));
        let (length, kind, value) = match token {
            Some((token, value, kind)) => (token.len(), Some(*kind), *value),
            None => {
                let length = rest.chars().next().map_or(1, char::len_utf8);
                (length, None, &rest[..length])
            }
        };
        if kind == Some(Kind::Mark) {
            consonant = false;
        } else {
            // Before a letter the consonant keeps its "a"; before a digit or a stop it does not.
            if consonant && matches!(kind, Some(Kind::Letter | Kind::Consonant)) {
                out.push('a');
            }
            consonant = kind == Some(Kind::Consonant);
        }
        out.push_str(value);
        rest = &rest[length..];
    }
    out
}

/// Names and other words the list does not know, spelled plainly ("raahul" → "rahul").
fn tidy(word: &str) -> String {
    // `aa(?=[^aeiou\s])`
    let chars: Vec<char> = word.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        let next = chars.get(at + 2);
        if chars[at] == 'a'
            && chars.get(at + 1) == Some(&'a')
            && next.is_some_and(|c| !"aeiou".contains(*c) && !crate::jsval::space(*c))
        {
            out.push('a');
            at += 2;
        } else {
            out.push(chars[at]);
            at += 1;
        }
    }
    let out = js!(r"aa$").replace_first(&out, "a");
    let out = js!(r"ie$").replace_first(&out, "iye");
    let out = js!(r"ae$").replace_first(&out, "aye");
    out.replace("ii", "i").replace("uu", "u")
}

fn roman_word(word: &str) -> String {
    if let Some((_, roman)) = WORDS.iter().find(|(spoken, _)| *spoken == word) {
        return (*roman).to_owned();
    }
    let text = transliterate(&word.replace('ऑ', "ओ"))
        .replace(".n", "n")
        .replace(".N", "n");
    let letters = text.chars().map(|c| match c {
        'A' => "aa".to_owned(),
        'I' => "i".to_owned(),
        'U' => "u".to_owned(),
        'T' => "t".to_owned(),
        'D' => "d".to_owned(),
        'N' | 'M' => "n".to_owned(),
        'ॉ' => "o".to_owned(),
        other => other.to_string(),
    });
    tidy(&letters.collect::<String>())
}

fn number_word(word: &str) -> Option<u8> {
    Some(match word {
        "ek" => 1,
        "do" => 2,
        "teen" => 3,
        "tin" => 3,
        "chaar" | "chaarh" => 4,
        "paanch" | "paanchh" => 5,
        "chhah" | "chhe" => 6,
        "saat" => 7,
        "aath" => 8,
        "nau" => 9,
        "das" => 10,
        "gyaarah" => 11,
        "baarah" => 12,
        "pandrah" => 15,
        "bees" | "bis" => 20,
        "tis" | "tees" => 30,
        _ => return None,
    })
}

/// Reads Devanagari in its Roman form.
pub fn spoken_hinglish(input: &str) -> String {
    let romanized = js!("[\u{900}-\u{97f}]+").replace_with(input, roman_word);
    // A number word before a unit of time becomes a figure: "आठ बजे" is "8 baje".
    let unit = js!(i r"^\s+(?:baje|bje|minat|min|minute|ghanta|ghante|din)\b");
    let mut out = String::new();
    let mut end = 0;
    let words = js!(i r"\b[a-z]+\b");
    let mut start = 0;
    for word in words.matches(&romanized) {
        let at = start + romanized[start..].find(word).unwrap_or(0);
        start = at + word.len();
        if let Some(number) = number_word(&word.to_lowercase())
            && unit.test(&romanized[start..])
        {
            out.push_str(&romanized[end..at]);
            out.push_str(&number.to_string());
            end = start;
        }
    }
    out.push_str(&romanized[end..]);
    crate::jsval::trim(&out).to_owned()
}
