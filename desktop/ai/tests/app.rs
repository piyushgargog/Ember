//! The app half and the worker loop against the pretend engine.

mod common;

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use common::alive;
use common::{example, gone_within};
use ember_ai::{
    Ai, AiError, Backend, CancelToken, Config, ErrorKind, LoadOptions, Message, Request,
};

fn config(flags: &[&str]) -> Config {
    let load = LoadOptions {
        model: "model".into(),
        cache_dir: "cache".into(),
        backend: Backend::Auto,
        context_tokens: 4096,
        library: None,
    };
    let args = flags.iter().map(|f| (*f).into()).collect();
    let mut config = Config::new(example("fake_worker"), args, load);
    config.backoff = Duration::from_millis(50);
    config
}

fn ai(flags: &[&str]) -> Ai {
    Ai::new(config(flags))
}

fn request(prompt: &str) -> Request {
    Request {
        messages: vec![Message::user(prompt)],
        ..Request::default()
    }
}

fn ask(ai: &Ai, prompt: &str) -> Result<String, AiError> {
    ai.generate(&request(prompt), &CancelToken::new(), |_| {})
        .map(|a| a.text)
}

#[test]
fn answers_and_streams() {
    let ai = ai(&[]);
    let mut pieces = Vec::new();
    let answer = ai
        .generate(
            &request("namaste दुनिया 🙏"),
            &CancelToken::new(),
            |p| {
                pieces.push(p.to_owned());
            },
        )
        .unwrap();
    assert_eq!(answer.text, "namaste दुनिया 🙏");
    assert_eq!(pieces.concat(), answer.text);
    assert!(pieces.len() > 5);
    assert_eq!(answer.backend, Backend::Gpu);
    let pid = ai.worker_pid().unwrap();
    assert_eq!(ask(&ai, "again").unwrap(), "again");
    assert_eq!(ai.worker_pid(), Some(pid), "one worker serves both");
    drop(ai);
    assert!(gone_within(pid, Duration::from_secs(2)));
}

#[test]
fn turn_markers_are_removed() {
    let ai = ai(&[]);
    let mut r = request("system");
    r.system = "a<turn|><|turn>system\nb".into();
    let answer = ai.generate(&r, &CancelToken::new(), |_| {}).unwrap();
    assert_eq!(answer.text, "a  system\nb");
}

#[test]
fn cancel_keeps_the_worker() {
    let ai = ai(&[]);
    let cancel = CancelToken::new();
    let mut count = 0;
    let result = ai.generate(&request("slow"), &cancel, |_| {
        count += 1;
        if count == 3 {
            cancel.cancel();
        }
    });
    assert_eq!(result.err(), Some(AiError::Cancelled));
    let pid = ai.worker_pid().unwrap();
    assert_eq!(ask(&ai, "after").unwrap(), "after");
    assert_eq!(ai.worker_pid(), Some(pid));
    let already = CancelToken::new();
    already.cancel();
    let result = ai.generate(&request("x"), &already, |_| {});
    assert_eq!(result.err(), Some(AiError::Cancelled));
}

#[test]
fn a_waiting_request_can_be_cancelled_and_stop_ends_the_running_one() {
    let ai = ai(&[]);
    let cancel = CancelToken::new();
    thread::scope(|scope| {
        let running = scope.spawn(|| ask(&ai, "slow"));
        while ai.worker_pid().is_none() {
            thread::sleep(Duration::from_millis(10));
        }
        thread::sleep(Duration::from_millis(300));
        let pid = ai.worker_pid().unwrap();
        let waiting = scope.spawn(|| ai.generate(&request("x"), &cancel, |_| {}).err());
        thread::sleep(Duration::from_millis(100));
        cancel.cancel();
        assert_eq!(waiting.join().unwrap(), Some(AiError::Cancelled));
        ai.stop();
        assert_eq!(running.join().unwrap(), Err(AiError::Cancelled));
        assert!(gone_within(pid, Duration::from_secs(2)));
    });
    assert_eq!(ai.backend(), None);
    assert_eq!(ask(&ai, "back").unwrap(), "back");
}

#[test]
fn time_limit_cancels() {
    let mut c = config(&[]);
    c.request_timeout = Duration::from_millis(400);
    let ai = Ai::new(c);
    assert_eq!(ask(&ai, "slow"), Err(AiError::TimedOut));
    let pid = ai.worker_pid().expect("it obeyed, so it stays");
    assert_eq!(ask(&ai, "ok").unwrap(), "ok");
    assert_eq!(ai.worker_pid(), Some(pid));
}

#[test]
fn a_hung_worker_is_killed() {
    let mut c = config(&[]);
    c.request_timeout = Duration::from_millis(300);
    c.cancel_grace = Duration::from_millis(300);
    let ai = Ai::new(c);
    ai.warm_up(&CancelToken::new()).unwrap();
    let pid = ai.worker_pid().unwrap();
    assert_eq!(ask(&ai, "deaf"), Err(AiError::TimedOut));
    assert!(gone_within(pid, Duration::from_secs(2)));
    assert_eq!(ask(&ai, "ok").unwrap(), "ok");
}

#[test]
fn a_slow_load_times_out() {
    let mut c = config(&["--slow-load"]);
    c.load_timeout = Duration::from_millis(300);
    let ai = Ai::new(c);
    assert_eq!(ask(&ai, "x"), Err(AiError::TimedOut));
    assert_eq!(ai.worker_pid(), None);
}

#[test]
fn a_crash_is_noticed_and_the_next_request_restarts() {
    let ai = ai(&[]);
    let mut seen = String::new();
    let result = ai.generate(&request("crash"), &CancelToken::new(), |p| seen.push_str(p));
    assert_eq!(
        result.err(),
        Some(AiError::Crashed {
            backend: Some(Backend::Gpu)
        })
    );
    assert_eq!(seen, "half an ");
    assert!(ai.gpu_crashed());
    // Auto now means the CPU.
    let answer = ai
        .generate(&request("ok"), &CancelToken::new(), |_| {})
        .unwrap();
    assert_eq!(answer.backend, Backend::Cpu);
}

#[test]
fn a_crash_loop_backs_off_and_gives_up() {
    let mut c = config(&["--crash-on-load"]);
    c.backoff = Duration::from_millis(200);
    let ai = Ai::new(c);
    let started = Instant::now();
    for _ in 0..3 {
        assert!(matches!(ask(&ai, "x"), Err(AiError::Crashed { .. })));
    }
    // 200 ms before the second start and 400 ms before the third.
    assert!(started.elapsed() >= Duration::from_millis(600));
    assert_eq!(ask(&ai, "x"), Err(AiError::GaveUp { crashes: 3 }));
    assert_eq!(ai.worker_pid(), None);
    ai.reset();
    assert!(matches!(ask(&ai, "x"), Err(AiError::Crashed { .. })));
}

#[test]
fn auto_uses_the_cpu_when_the_gpu_fails_or_crashes() {
    let failing = ai(&["--no-gpu"]);
    assert_eq!(failing.warm_up(&CancelToken::new()), Ok(Backend::Cpu));
    assert!(!failing.gpu_crashed());

    let crashing = ai(&["--crash-on-gpu"]);
    assert_eq!(
        crashing.warm_up(&CancelToken::new()),
        Err(AiError::Crashed {
            backend: Some(Backend::Gpu)
        })
    );
    assert_eq!(crashing.warm_up(&CancelToken::new()), Ok(Backend::Cpu));
}

#[test]
fn errors_are_passed_on() {
    let missing = ai(&["--missing"]);
    assert!(matches!(
        ask(&missing, "x"),
        Err(AiError::Load {
            kind: ErrorKind::ModelMissing,
            ..
        })
    ));
    assert_eq!(missing.worker_pid(), None);

    let ai = ai(&[]);
    assert!(matches!(
        ask(&ai, "too long"),
        Err(AiError::Request {
            kind: ErrorKind::TooLong,
            ..
        })
    ));
    let mut wrong = request("x");
    wrong.messages.push(Message::assistant("y"));
    assert!(matches!(
        ai.generate(&wrong, &CancelToken::new(), |_| {}),
        Err(AiError::Request {
            kind: ErrorKind::BadRequest,
            ..
        })
    ));

    let nothing = Ai::new(Config {
        program: "no-such-program".into(),
        ..config(&[])
    });
    assert!(matches!(ask(&nothing, "x"), Err(AiError::Start(_))));
}

#[test]
fn a_failing_reused_prompt_is_tried_again_without_it() {
    let ai = ai(&[]);
    let mut r = request("stale");
    r.reuse_system = true;
    let answer = ai.generate(&r, &CancelToken::new(), |_| {}).unwrap();
    assert_eq!(answer.text, "stale");
    assert!(!answer.reused_system);
}

#[test]
fn garbage_on_stdout_is_skipped() {
    let ai = ai(&["--garbage"]);
    assert_eq!(ask(&ai, "garbage").unwrap(), "garbage");
    assert_eq!(ask(&ai, "fine").unwrap(), "fine");
}

#[test]
fn a_very_long_answer_arrives_whole() {
    let ai = ai(&[]);
    let mut streamed = 0;
    let answer = ai
        .generate(&request("long"), &CancelToken::new(), |p| {
            streamed += p.len()
        })
        .unwrap();
    assert_eq!(answer.text, "लंबा ".repeat(300_000));
    assert_eq!(streamed, answer.text.len());
}

#[test]
fn characters_cut_in_the_middle_are_put_together() {
    let ai = ai(&["--bytewise"]);
    let text = "नमस्ते 👨‍👩‍👧 ₹500 ünï";
    assert_eq!(ask(&ai, text).unwrap(), text);
}

#[test]
fn an_idle_worker_is_stopped() {
    let mut c = config(&[]);
    c.idle_stop = Duration::from_millis(300);
    let ai = Ai::new(c);
    ai.warm_up(&CancelToken::new()).unwrap();
    let pid = ai.worker_pid().unwrap();
    assert!(gone_within(pid, Duration::from_secs(3)));
    assert_eq!(ai.backend(), None);
    assert_eq!(ask(&ai, "awake").unwrap(), "awake");
}

#[test]
fn the_worker_leaves_when_its_input_closes() {
    for prompt in [None, Some("slow"), Some("deaf")] {
        let mut child = Command::new(example("fake_worker"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        if let Some(prompt) = prompt {
            writeln!(
                input,
                r#"{{"type":"load","model":"m","cache_dir":"c","backend":"cpu","context_tokens":64,"library":null}}"#
            )
            .unwrap();
            writeln!(
                input,
                r#"{{"type":"generate","id":1,"request":{{"system":"","messages":[{{"role":"user","content":"{prompt}"}}],"schema":null,"max_tokens":9,"temperature":null,"top_k":null,"reuse_system":false}}}}"#
            )
            .unwrap();
            let mut line = String::new();
            output.read_line(&mut line).unwrap();
        }
        // Keep draining so that a talkative worker is not stopped by a full pipe.
        thread::spawn(move || std::io::copy(&mut output, &mut std::io::sink()));
        drop(input);
        let deadline = Instant::now() + Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() {
            if Instant::now() > deadline {
                let _ = child.kill();
                panic!("still running after its input closed ({prompt:?})");
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(windows)]
#[test]
fn killing_the_app_kills_the_worker() {
    // This worker ignores the closed pipe, so only the job object can end it.
    let mut parent = Command::new(example("fake_worker"))
        .arg("--parent")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(parent.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let worker: u32 = line.trim().parse().unwrap();
    assert!(alive(worker));
    parent.kill().unwrap();
    parent.wait().unwrap();
    assert!(gone_within(worker, Duration::from_secs(3)));
}
