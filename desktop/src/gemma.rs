//! Gemma on this laptop: the model file, the worker process and the bridge to the assistant's logic.
//!
//! The model runs in a second process (`ember --ai-worker`), so a crash of the engine or the graphics driver leaves
//! the app alone, and all of its memory comes back when it stops.
use std::{path::{Path, PathBuf}, sync::Arc, time::UNIX_EPOCH};

use ember_ai::{Ai, Backend, CancelToken, Config, LoadOptions, MODEL};
use ember_core::{Error, ai::{self, Role}};
use gpui_kit::{prelude::FluentBuilder as _, *};

use crate::{Ember, system, theme::*, ui::*};

pub const WORKER: &str = "--ai-worker";
const FILE: &str = "gemma-4-E2B-it.litertlm";
/// The same file and revision as in the Android app.
const URL: &str = "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/0cf3bf1bda4b23e529296ca85ea8ba97807e027c/gemma-4-E2B-it.litertlm";

const HEAR: &str = "Write down exactly what is said, in Roman letters (Hinglish). The speaker is Indian and mixes Hindi and English: numbers and times like das baje, paanch sau; things like doodh, sabzi, kiraya, dawai. Write numbers as digits. Only the words that were said.";

/// With no model here the rules answer alone.
pub struct NoModel;

impl ai::Model for NoModel {
    fn generate(&self, _: ai::Request<'_>) -> ember_core::Result<String> {
        Ok(String::new())
    }
}

/// Gemma for as long as the vault is open. Locking cancels whatever it was asked.
#[derive(Clone)]
pub struct Gemma {
    ai: Arc<Ai>,
    cancel: CancelToken,
}

impl Gemma {
    pub fn new(ai: Ai) -> Self {
        Self { ai: Arc::new(ai), cancel: CancelToken::new() }
    }

    pub fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Writes down what was said. `sound` is a WAV recording as Base64.
    pub fn hear(&self, sound: String) -> ember_core::Result<String> {
        let ask = ember_ai::Request {
            messages: vec![ember_ai::Message::user(HEAR)],
            max_tokens: 200,
            temperature: Some(0.1),
            top_k: Some(1),
            audio: Some(sound),
            ..Default::default()
        };
        let heard = self.ai.generate(&ask, &self.cancel, |_| {}).map_err(|error| Error::invalid(error.to_string()))?;
        Ok(heard.text.split_whitespace().collect::<Vec<_>>().join(" ").trim_matches('"').to_owned())
    }

    /// Ends the worker process and gives its memory back.
    pub fn stop(self) {
        self.cancel.cancel();
        std::thread::spawn(move || self.ai.stop());
    }
}

impl ai::Model for Gemma {
    fn generate(&self, mut request: ai::Request<'_>) -> ember_core::Result<String> {
        let ask = ember_ai::Request {
            system: request.system.to_owned(),
            messages: request.messages.iter().map(|message| match message.role {
                Role::User => ember_ai::Message::user(&*message.text),
                Role::Model => ember_ai::Message::assistant(&*message.text),
            }).collect(),
            schema: request.schema.map(|schema| schema.to_string()),
            max_tokens: request.max_tokens,
            temperature: Some(request.temperature),
            top_k: Some(request.top_k),
            reuse_system: request.system.len() > 1500,
            audio: None,
        };
        self.ai.generate(&ask, &self.cancel, |piece| if let Some(on_token) = &mut request.on_token { on_token(piece) })
            .map(|answer| answer.text)
            .map_err(|error| Error::invalid(error.to_string()))
    }
}

/// The model file on this laptop.
#[derive(Clone, PartialEq)]
pub enum File {
    Missing,
    /// Being downloaded or checked: how much of it, in percent.
    Coming(&'static str, u8),
    Ready,
    Failed(SharedString),
}

fn model_file() -> ember_core::Result<PathBuf> {
    match std::env::var_os("EMBER_AI_MODEL") {
        Some(path) => Ok(path.into()),
        None => Ok(system::folder()?.join("models").join(FILE)),
    }
}

/// The size and time of a file whose SHA-256 was right, so that 2.6 GB are not read again at every start.
fn stamp(path: &Path) -> Option<String> {
    let about = std::fs::metadata(path).ok()?;
    let changed = about.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{} {} {changed}", MODEL.sha256, about.len()))
}

fn stamp_file() -> ember_core::Result<PathBuf> {
    Ok(system::folder()?.join("model-checked.txt"))
}

fn checked(path: &Path) -> bool {
    stamp(path).is_some_and(|stamp| stamp_file().ok().and_then(|file| std::fs::read_to_string(file).ok()).is_some_and(|kept| kept == stamp))
}

impl Ember {
    /// Looks for the model when the vault opens and makes Gemma ready to be asked.
    pub(crate) fn wake_gemma(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Ok(path) = model_file() else { return };
        if matches!(self.model, File::Coming(..)) || self.gemma.is_some() {
            return;
        }
        if !path.is_file() {
            self.model = File::Missing;
        } else if checked(&path) {
            self.start_gemma(&path);
        } else {
            self.fetch(None, window, cx);
        }
        cx.notify();
    }

    fn start_gemma(&mut self, path: &Path) {
        self.model = File::Ready;
        // A model that finished downloading after the vault was locked waits for the next unlock.
        if self.stage != crate::Stage::Open {
            return;
        }
        let (Ok(program), Ok(folder)) = (std::env::current_exe(), system::folder()) else { return };
        let load = LoadOptions {
            model: path.to_string_lossy().into_owned(),
            cache_dir: std::env::var("EMBER_AI_CACHE").unwrap_or_else(|_| folder.join("model-cache").to_string_lossy().into_owned()),
            backend: Backend::Auto,
            context_tokens: 4096,
            library: std::env::var("EMBER_AI_LIB").ok(),
        };
        self.gemma = Some(Gemma::new(Ai::new(Config::new(program, vec![WORKER.into()], load))));
    }

    pub(crate) fn sleep_gemma(&mut self) {
        if let Some(gemma) = self.gemma.take() {
            gemma.stop();
        }
    }

    /// Downloads the model, or copies it from `chosen`, and checks its SHA-256 before it is ever loaded.
    fn fetch(&mut self, chosen: Option<PathBuf>, window: &mut Window, cx: &mut Context<Self>) {
        let Ok(path) = model_file() else { return };
        if matches!(self.model, File::Coming(..)) {
            return;
        }
        let there = path.is_file();
        let word = if there || chosen.is_some() { "Checking" } else { "Downloading" };
        self.model = File::Coming(word, 0);
        let stop = CancelToken::new();
        self.fetching = Some(stop.clone());
        let (send, mut progress) = futures::channel::mpsc::unbounded();
        let (done, result) = futures::channel::oneshot::channel();
        let target = path.clone();
        std::thread::spawn(move || {
            let mut last = 0;
            let mut tell = move |have: u64, all: u64| {
                let percent = (have * 100 / all.max(1)) as u8;
                if percent != last {
                    last = percent;
                    send.unbounded_send(percent).ok();
                }
            };
            let fetch = || -> Result<(), String> {
                if let Some(chosen) = &chosen {
                    ember_ai::check_file(chosen, &MODEL, &stop, &mut tell).map_err(|error| error.to_string())?;
                    let folder = target.parent().ok_or("No folder for the model")?;
                    std::fs::create_dir_all(folder).and_then(|()| std::fs::copy(chosen, &target)).map_err(|error| error.to_string())?;
                } else if !there {
                    return ember_ai::download(URL, &target, &MODEL, &stop, &mut tell).map_err(|error| error.to_string());
                }
                ember_ai::check_file(&target, &MODEL, &stop, &mut tell).map_err(|error| error.to_string())
            };
            let mut fetch = fetch;
            done.send(fetch()).ok();
        });
        cx.spawn_in(window, async move |this, cx| {
            use futures::StreamExt as _;
            while let Some(percent) = progress.next().await {
                this.update(cx, |this, cx| {
                    this.model = File::Coming(word, percent);
                    cx.notify();
                }).ok();
            }
            let result = result.await.unwrap_or_else(|_| Err("It stopped".into()));
            this.update(cx, |this, cx| {
                this.fetching = None;
                match result {
                    Ok(()) => {
                        if let (Some(stamp), Ok(file)) = (stamp(&path), stamp_file()) {
                            std::fs::write(file, stamp).ok();
                        }
                        this.start_gemma(&path);
                    }
                    Err(_) if !path.is_file() && !matches!(this.model, File::Coming("Downloading", _)) => this.model = File::Missing,
                    Err(why) => this.model = File::Failed(why.into()),
                }
                cx.notify();
            }).ok();
        })
        .detach();
        cx.notify();
    }

    fn choose_model(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(choosing) = crate::system::Choosing::begin() else { return };
        let chosen = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: false, prompt: None });
        cx.spawn_in(window, async move |this, cx| {
            let Some(path) = chosen.await.ok().and_then(Result::ok).flatten().and_then(|paths| paths.into_iter().next()) else { return };
            drop(choosing);
            this.update_in(cx, |this, window, cx| this.fetch(Some(path), window, cx)).ok();
        })
        .detach();
    }

    /// The Gemma part of Settings.
    pub(crate) fn gemma_settings(&self, cx: &mut Context<Self>) -> Div {
        let words: SharedString = match &self.model {
            File::Missing => "Ember works without it. With it, Ember understands freer sentences. It is a 2.6 GB download.".into(),
            File::Coming(word, percent) => format!("{word}: {percent}%").into(),
            File::Ready => "Ready. It starts when you ask something and stops after 5 quiet minutes.".into(),
            File::Failed(why) => format!("That did not work: {why}").into(),
        };
        let get = matches!(self.model, File::Missing | File::Failed(_));
        div().flex().flex_col().gap_3()
            .child(div().text_color(rgb(if matches!(self.model, File::Failed(_)) { KILN } else { SOFT })).child(words))
            .when(get, |part| part.child(div().flex().gap_2()
                .child(quiet("get-model", Some("download"), "Download Gemma").on_click(cx.listener(|this, _, window, cx| this.fetch(None, window, cx))))
                .child(quiet("choose-model", Some("box"), "I have the file").on_click(cx.listener(|this, _, window, cx| this.choose_model(window, cx))))))
            .when(matches!(self.model, File::Coming("Downloading", _)), |part| part.child(div().flex().child(quiet("stop-model", Some("close"), "Stop").on_click(cx.listener(|this, _, _, _| {
                if let Some(stop) = &this.fetching {
                    stop.cancel();
                }
            })))))
    }
}
