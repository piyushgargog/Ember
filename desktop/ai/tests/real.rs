//! Against the real model. Run with the three paths set and one test thread:
//!
//! EMBER_AI_MODEL=.../gemma-4-E2B-it.litertlm EMBER_AI_LIB=.../litert
//! EMBER_AI_CACHE=.../cache cargo test --test real -- --ignored --nocapture
//!
//! All sentences are made up. Set EMBER_AI_BACKEND to gpu or cpu to run one.

mod common;

use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use common::{example, gone_within};
use ember_ai::{Ai, AiError, Answer, Backend, CancelToken, Config, LoadOptions, Message, Request};
use serde_json::Value;

const CANARY: &str = "ZEBRAQUARTZ7731";
const SENTENCES: [&str; 6] = [
    "300 chai pe kharch",
    "kal subah 7 baje doodh lana hai",
    "wifi password router ke peeche likha hai",
    "spent 80 on auto",
    "मंगलवार को बैंक जाना है",
    "Ramesh ko 500 dene hain friday tak",
];

fn var(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("set {name}"))
}

/// About 1500 tokens, like the app's longer prompts.
fn system() -> String {
    let mut text = String::from(
        "You turn one sentence (Hindi, English or Hinglish) into JSON for a personal organiser. \
         type is task, expense or note. Keep the title in the user's words, without the amount \
         or time. amount is a number or null. when is the time words as the user said them, or \
         null. Answer with JSON only.\nExamples of words and what they mean:\n",
    );
    for (i, word) in [
        "chai", "doodh", "kiraya", "bijli", "dawai", "petrol", "sabzi", "recharge",
    ]
    .iter()
    .cycle()
    .take(64)
    .enumerate()
    {
        text.push_str(&format!(
            "{}. \"{word} {}\" is about {word}; money words make it an expense.\n",
            i + 1,
            (i + 2) * 10
        ));
    }
    text
}

const SCHEMA: &str = r#"{"type":"object","properties":{
"type":{"type":"string","enum":["task","expense","note"]},
"title":{"type":"string"},
"amount":{"type":["number","null"]},
"when":{"type":["string","null"]}},
"required":["type","title","amount","when"],"additionalProperties":false}"#;

fn sentence(q: &str, reuse: bool) -> Request {
    Request {
        system: system(),
        messages: vec![Message::user(q)],
        schema: Some(SCHEMA.into()),
        max_tokens: 128,
        reuse_system: reuse,
        ..Request::default()
    }
}

fn run(ai: &Ai, request: &Request) -> (Answer, Duration, Duration) {
    let started = Instant::now();
    let mut first = None;
    let answer = ai
        .generate(request, &CancelToken::new(), |_| {
            first.get_or_insert_with(|| started.elapsed());
        })
        .unwrap_or_else(|e| panic!("{e}"));
    (answer, first.unwrap_or_default(), started.elapsed())
}

fn peak_mb(pid: u32) -> u64 {
    let script = if cfg!(windows) {
        format!("(Get-Process -Id {pid}).PeakWorkingSet64")
    } else {
        return 0;
    };
    let out = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .output()
        .expect("powershell");
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<u64>()
        .unwrap_or(0)
        >> 20
}

fn gpu_mb() -> Option<u64> {
    let out = Command::new("nvidia-smi")
        .args(["--query-gpu=memory.used", "--format=csv,noheader,nounits"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

/// No file in the cache may hold anything that was said.
fn assert_cache_is_private(cache: &Path) {
    let needles: Vec<Vec<u8>> = [CANARY, "doodh lana", "मंगलवार को बैंक", "Ramesh ko"]
        .iter()
        .flat_map(|s| {
            [
                s.as_bytes().to_vec(),
                s.encode_utf16().flat_map(u16::to_le_bytes).collect(),
            ]
        })
        .collect();
    for entry in std::fs::read_dir(cache).expect("cache folder") {
        let entry = entry.expect("entry");
        if !entry.file_type().expect("type").is_file() {
            continue;
        }
        let bytes = std::fs::read(entry.path()).expect("cache file");
        println!(
            "  cache file {} ({} MB)",
            entry.file_name().to_string_lossy(),
            bytes.len() >> 20
        );
        for needle in &needles {
            let mut from = 0;
            while let Some(at) = bytes[from..].iter().position(|&b| b == needle[0]) {
                let at = from + at;
                assert!(
                    !bytes[at..].starts_with(needle),
                    "prompt text in {}",
                    entry.path().display()
                );
                from = at + 1;
            }
        }
    }
}

fn exercise(backend: Backend) {
    println!("=== {backend:?}");
    let cache = var("EMBER_AI_CACHE");
    let load = LoadOptions {
        model: var("EMBER_AI_MODEL"),
        cache_dir: cache.clone(),
        backend,
        context_tokens: 4096,
        library: Some(var("EMBER_AI_LIB")),
    };
    let mut config = Config::new(example("worker"), Vec::new(), load);
    config.idle_stop = Duration::from_secs(8);
    let before = gpu_mb();
    let ai = Ai::new(config);
    let started = Instant::now();
    let used = ai
        .warm_up(&CancelToken::new())
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(used, backend);
    println!(
        "load {:.1}s (in the worker {:.1}s)",
        started.elapsed().as_secs_f32(),
        ai.load_time().unwrap().as_secs_f32()
    );
    let pid = ai.worker_pid().unwrap();

    let mut valid = 0;
    let mut runs = 0;
    // A sentence already read through the kept prompt takes the slow path, so
    // the second reuse round says each one a little differently.
    for (name, reuse, pause, ending) in [
        ("no reuse", false, 0, ""),
        ("reuse, 4 s between", true, 4, ""),
        ("reuse, back to back", true, 0, " aaj"),
    ] {
        println!("-- system prompt: {name}");
        for q in SENTENCES {
            thread::sleep(Duration::from_secs(pause));
            let q = format!("{q}{ending}");
            let (answer, first, total) = run(&ai, &sentence(&q, reuse));
            let ok = serde_json::from_str::<Value>(&answer.text)
                .is_ok_and(|v| v.as_object().is_some_and(|o| o.len() == 4));
            valid += u32::from(ok);
            runs += 1;
            println!(
                "first {:>5.2}s total {:>5.2}s reused={} {q}\n      {}",
                first.as_secs_f32(),
                total.as_secs_f32(),
                answer.reused_system,
                answer.text
            );
        }
    }
    println!("-- the same sentence again");
    for q in [SENTENCES[0], SENTENCES[0], SENTENCES[1]] {
        let (answer, _, total) = run(&ai, &sentence(q, true));
        println!(
            "total {:>5.2}s reused={} {}",
            total.as_secs_f32(),
            answer.reused_system,
            answer.text
        );
    }
    println!("valid JSON {valid}/{runs}");
    assert_eq!(valid, runs);

    println!("-- free text");
    let mut free = Request {
        system: format!("You are a warm helper. Code word: {CANARY}. Reply in Hindi."),
        messages: vec![Message::user(
            "Subah ki sair ke teen fayde batao, emoji ke saath 🌅",
        )],
        max_tokens: 200,
        ..Request::default()
    };
    let mut pieces = 0;
    let mut streamed = String::new();
    let started = Instant::now();
    let mut first = None;
    let answer = ai
        .generate(&free, &CancelToken::new(), |p| {
            first.get_or_insert_with(|| started.elapsed());
            pieces += 1;
            streamed.push_str(p);
        })
        .unwrap_or_else(|e| panic!("{e}"));
    println!(
        "first {:.2}s total {:.2}s, {pieces} pieces\n{}",
        first.unwrap_or_default().as_secs_f32(),
        started.elapsed().as_secs_f32(),
        answer.text
    );
    assert_eq!(streamed, answer.text);
    assert!(pieces > 5 && !streamed.contains('\u{fffd}'));
    assert!(!streamed.contains("<turn|>") && !streamed.contains("<|"));

    println!("-- history");
    let history = Request {
        system: "Answer in one short Hinglish line.".into(),
        messages: vec![
            Message::user("mere billi ka naam Tofu hai"),
            Message::assistant("Theek hai, yaad rakhunga."),
            Message::user("meri billi ka naam kya hai?"),
        ],
        max_tokens: 40,
        ..Request::default()
    };
    let (answer, _, total) = run(&ai, &history);
    println!("{:.2}s {}", total.as_secs_f32(), answer.text);
    assert!(answer.text.contains("Tofu") || answer.text.contains("टोफू"));

    println!("-- cancel");
    free.messages = vec![Message::user("Ek lambi kahani sunao.")];
    free.max_tokens = 600;
    let cancel = CancelToken::new();
    let mut count = 0;
    let mut cancelled_at = Instant::now();
    let result = ai.generate(&free, &cancel, |_| {
        count += 1;
        if count == 5 {
            cancelled_at = Instant::now();
            cancel.cancel();
        }
    });
    assert_eq!(result.err(), Some(AiError::Cancelled));
    println!(
        "stopped {:.2}s after the cancel",
        cancelled_at.elapsed().as_secs_f32()
    );
    assert_eq!(ai.worker_pid(), Some(pid), "the worker survives a cancel");
    let (answer, _, total) = run(&ai, &sentence(SENTENCES[0], true));
    println!("next request {:.2}s {}", total.as_secs_f32(), answer.text);

    println!("-- too long");
    free.messages = vec![Message::user("lambi baat ".repeat(4000))];
    let result = ai.generate(&free, &CancelToken::new(), |_| {});
    println!("{}", result.err().expect("an error"));

    println!(
        "peak RAM of the worker {} MB; GPU memory in use {:?} MB (before {before:?})",
        peak_mb(pid),
        gpu_mb()
    );
    let idle = Instant::now();
    assert!(gone_within(pid, Duration::from_secs(20)), "still running");
    thread::sleep(Duration::from_secs(1));
    println!(
        "idle worker gone after {:.1}s; GPU memory in use {:?} MB",
        idle.elapsed().as_secs_f32(),
        gpu_mb()
    );
    assert_cache_is_private(Path::new(&cache));
}

#[test]
#[ignore = "needs the model and LiteRT-LM"]
fn real_model() {
    let only = std::env::var("EMBER_AI_BACKEND").ok();
    for (name, backend) in [("gpu", Backend::Gpu), ("cpu", Backend::Cpu)] {
        if only.as_deref().is_none_or(|o| o == name) {
            exercise(backend);
        }
    }
}
