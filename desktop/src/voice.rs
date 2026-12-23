//! Speaking instead of typing. The recording stays in memory, Gemma writes it down on this laptop, and the words land
//! in the bar, where they can be read before Enter.
use std::{
    sync::{Arc, Mutex, mpsc},
    time::Duration,
};

use base64::{Engine as _, prelude::BASE64_STANDARD};
use cpal::traits::{DeviceTrait as _, HostTrait as _, StreamTrait as _};
use gpui_kit::*;

use crate::{Ember, Stage, theme::*};

/// Gemma hears at most half a minute at once.
const LONGEST: Duration = Duration::from_secs(29);
const RATE: u32 = 16_000;

#[derive(Default)]
pub enum Voice {
    #[default]
    Quiet,
    /// Dropping the sender ends the recording. A microphone can need a second to wake up: `open` once it hears.
    Listening { stop: mpsc::Sender<()>, open: bool },
    Writing,
}

enum News {
    Open,
    /// The recording is over; Gemma is writing.
    Over,
    Words(String),
}

/// Calls `open` at the first sound and records until `stop` says so or its other end is gone. The microphone is closed when this returns.
fn record(stop: &mpsc::Receiver<()>, open: impl FnOnce() + Send + 'static) -> Result<Vec<f32>, String> {
    const NONE: &str = "No microphone was found.";
    let device = cpal::default_host().default_input_device().ok_or(NONE)?;
    let about = device.default_input_config().map_err(|_| NONE)?;
    let (rate, channels) = (about.sample_rate(), usize::from(about.channels()).max(1));
    let heard = Arc::new(Mutex::new(Vec::<f32>::new()));
    let keep = heard.clone();
    let most = rate as usize * LONGEST.as_secs() as usize;
    let mut open = Some(open);
    let stream = device.build_input_stream(
        about.config(),
        move |sound: &[f32], _: &_| {
            if let Some(open) = open.take() {
                open();
            }
            let mut heard = keep.lock().unwrap_or_else(|broken| broken.into_inner());
            if heard.len() < most {
                heard.extend(sound.chunks(channels).map(|frame| frame.iter().sum::<f32>() / channels as f32));
            }
        },
        |error| eprintln!("microphone: {error}"),
        None,
    ).map_err(|_| "Windows does not let Ember use the microphone. Allow it in Windows Settings, Privacy, Microphone.")?;
    stream.play().map_err(|_| NONE)?;
    stop.recv_timeout(LONGEST).ok();
    drop(stream);
    let heard = std::mem::take(&mut *heard.lock().unwrap_or_else(|broken| broken.into_inner()));
    Ok(resample(&heard, rate))
}

/// To 16 kHz: each new sample is the mean of what it covers.
fn resample(sound: &[f32], rate: u32) -> Vec<f32> {
    if rate == RATE || sound.is_empty() {
        return sound.to_vec();
    }
    let step = f64::from(rate) / f64::from(RATE);
    let count = (sound.len() as f64 / step) as usize;
    (0..count).map(|n| {
        let from = ((n as f64 * step) as usize).min(sound.len() - 1);
        let to = (((n + 1) as f64 * step) as usize).clamp(from + 1, sound.len());
        sound[from..to].iter().sum::<f32>() / (to - from) as f32
    }).collect()
}

/// Louder if it was quiet; `None` when nobody spoke.
fn level(mut sound: Vec<f32>) -> Option<Vec<f32>> {
    let loudest = sound.iter().fold(0f32, |most, sample| most.max(sample.abs()));
    if loudest < 0.01 || sound.len() < RATE as usize / 3 {
        return None;
    }
    let gain = (0.9 / loudest).min(8.);
    sound.iter_mut().for_each(|sample| *sample *= gain);
    Some(sound)
}

fn wav(sound: &[f32]) -> Vec<u8> {
    let bytes = sound.len() as u32 * 2;
    let mut file = Vec::with_capacity(44 + bytes as usize);
    file.extend(b"RIFF");
    file.extend((36 + bytes).to_le_bytes());
    file.extend(b"WAVEfmt ");
    file.extend(16u32.to_le_bytes());
    file.extend([1u16, 1].iter().flat_map(|n| n.to_le_bytes()));
    file.extend([RATE, RATE * 2].iter().flat_map(|n| n.to_le_bytes()));
    file.extend([2u16, 16].iter().flat_map(|n| n.to_le_bytes()));
    file.extend(b"data");
    file.extend(bytes.to_le_bytes());
    file.extend(sound.iter().flat_map(|sample| ((sample.clamp(-1., 1.) * 32767.) as i16).to_le_bytes()));
    file
}

impl Ember {
    /// The first press listens, the second one writes it down.
    fn speak(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match std::mem::take(&mut self.voice) {
            Voice::Listening { stop, .. } => {
                stop.send(()).ok();
                self.voice = Voice::Writing;
                return cx.notify();
            }
            Voice::Writing => {
                self.voice = Voice::Writing;
                return;
            }
            Voice::Quiet => {}
        }
        let Some(gemma) = self.gemma.clone() else { return };
        let (stop, stopped) = mpsc::channel();
        self.voice = Voice::Listening { stop, open: false };
        self.problem = None;
        let (tell, mut news) = futures::channel::mpsc::unbounded();
        std::thread::spawn(move || {
            let first = tell.clone();
            let sound = match record(&stopped, move || drop(first.unbounded_send(Ok(News::Open)))) {
                Ok(sound) => sound,
                Err(problem) => return drop(tell.unbounded_send(Err(problem))),
            };
            // Locked while listening: nobody hears it.
            if gemma.cancelled() {
                return;
            }
            tell.unbounded_send(Ok(News::Over)).ok();
            let words = match level(sound) {
                None => Err("Nothing was heard. Check the microphone and try again.".to_owned()),
                Some(sound) => gemma.hear(BASE64_STANDARD.encode(wav(&sound))).map(News::Words).map_err(|error| error.to_string()),
            };
            tell.unbounded_send(words).ok();
        });
        cx.spawn_in(window, async move |this, cx| {
            use futures::StreamExt as _;
            while let Some(heard) = news.next().await {
                this.update_in(cx, |this, window, cx| {
                    if this.stage != Stage::Open || matches!(this.voice, Voice::Quiet) {
                        return;
                    }
                    match heard {
                        Ok(News::Open) => {
                            if let Voice::Listening { open, .. } = &mut this.voice {
                                *open = true;
                            }
                        }
                        Ok(News::Over) => this.voice = Voice::Writing,
                        Ok(News::Words(words)) => {
                            this.voice = Voice::Quiet;
                            let before = this.fields.ask.read(cx).value().trim().to_owned();
                            let all = if before.is_empty() { words } else { format!("{before} {words}") };
                            this.fields.ask.update(cx, |ask, cx| {
                                ask.set_value(all, window, cx);
                                ask.focus(window, cx);
                            });
                            this.think(cx);
                        }
                        Err(problem) => {
                            this.voice = Voice::Quiet;
                            this.tell(problem, cx);
                        }
                    }
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
        cx.notify();
    }

    /// The microphone in the bar. Without Gemma nobody could write the words down, so it is not there.
    pub(crate) fn mic(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        self.gemma.as_ref()?;
        let (symbol, color, word) = match self.voice {
            Voice::Quiet => ("mic", ASH, ""),
            Voice::Listening { open: false, .. } => ("hourglass", DIM, "One moment…"),
            Voice::Listening { .. } => ("stop", EMBER, "Listening. Press to finish"),
            Voice::Writing => ("hourglass", DIM, "Writing it down…"),
        };
        Some(
            div().id("mic").flex_none().flex().items_center().gap_2().h(px(34.)).px_2().mr_2().rounded(px(9.)).cursor_pointer()
                .text_size(px(13.)).text_color(rgb(SOFT)).hover(|button| button.bg(rgb(LINE)))
                .child(word).child(icon(symbol, 18., color))
                .on_click(cx.listener(|this, _, window, cx| this.speak(window, cx))),
        )
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn a_recording_becomes_a_small_sound_file() {
        let second: Vec<f32> = (0..48_000).map(|n| (n as f32 * 0.02).sin() * 0.2).collect();
        let small = resample(&second, 48_000);
        assert_eq!(small.len(), 16_000);
        let loud = level(small).unwrap();
        assert!(loud.iter().any(|sample| sample.abs() > 0.85) && loud.iter().all(|sample| sample.abs() <= 1.));
        let file = wav(&loud);
        assert_eq!((&file[..4], &file[8..16], file.len()), (&b"RIFF"[..], &b"WAVEfmt "[..], 44 + 32_000));
        assert_eq!(resample(&second[..44_100], 44_100).len(), 16_000);
    }

    /// Needs EMBER_TEST_APP, EMBER_AI_MODEL, EMBER_AI_LIB, EMBER_AI_CACHE and EMBER_HEAR, a folder with .wav files
    /// (16 kHz, one channel, 16 bit).
    #[test]
    #[ignore = "needs the model and recordings"]
    fn gemma_writes_down_recordings() {
        let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
        let load = ember_ai::LoadOptions { model: var("EMBER_AI_MODEL"), cache_dir: var("EMBER_AI_CACHE"), backend: ember_ai::Backend::Auto, context_tokens: 4096, library: Some(var("EMBER_AI_LIB")) };
        let gemma = crate::gemma::Gemma::new(ember_ai::Ai::new(ember_ai::Config::new(var("EMBER_TEST_APP").into(), vec![crate::gemma::WORKER.into()], load)));
        let mut files: Vec<_> = std::fs::read_dir(var("EMBER_HEAR")).unwrap().map(|file| file.unwrap().path()).filter(|path| path.extension().is_some_and(|end| end == "wav")).collect();
        files.sort();
        for path in files {
            let file = std::fs::read(&path).unwrap();
            // Through the same steps as a recording, behind the usual 44 bytes.
            let sound = file[44..].chunks_exact(2).map(|two| f32::from(i16::from_le_bytes([two[0], two[1]])) / 32768.).collect();
            let start = std::time::Instant::now();
            let words = gemma.hear(BASE64_STANDARD.encode(wav(&level(sound).unwrap()))).unwrap();
            println!("{}: {words:?}, {:.1} s", path.file_name().unwrap().display(), start.elapsed().as_secs_f32());
            assert!(!words.is_empty());
        }
    }

    /// Opens the real microphone, waits until it hears, and says only how long that took and how much came in.
    #[test]
    #[ignore = "needs a microphone"]
    fn the_microphone_opens() {
        let (stop, stopped) = mpsc::channel();
        let start = std::time::Instant::now();
        let sound = record(&stopped, move || {
            println!("open after {:?}", start.elapsed());
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                stop.send(()).ok();
            });
        }).unwrap();
        println!("{} samples at {RATE}", sound.len());
        assert!((14_000..20_000).contains(&sound.len()) && sound.iter().all(|sample| sample.is_finite()));
    }

    #[test]
    fn silence_is_not_written_down() {
        assert!(level(vec![0.001; 32_000]).is_none());
        assert!(level(vec![0.5; 100]).is_none());
        assert!(resample(&[], 48_000).is_empty());
    }
}
