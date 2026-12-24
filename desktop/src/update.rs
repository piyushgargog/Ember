//! New versions. Ember asks GitHub once a day, downloads only when told to, and starts an installer only when the
//! release key signed it and it is newer than this one.
use std::{path::{Path, PathBuf}, time::Duration};

use ember_ai::{CancelToken, Pinned, check_file, download};
use ember_core::{Error, Result, update::{RELEASE_KEY, Release, ReleaseFile, is_newer, read_release}};
use gpui_kit::*;

use crate::{home::{self, Home}, system, theme::*, ui::*};

const HERE: &str = env!("EMBER_VERSION");
const LATEST: &str = "https://github.com/piyushgargog/Ember/releases/latest/download";
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Default)]
pub enum Update {
    #[default]
    Unknown,
    Looking,
    /// Also when the newer one has no installer for this kind of computer.
    Newest,
    There(String, ReleaseFile),
    Coming(String, u8),
    /// Linux and Mac: checked and saved; the system's own installer does the rest.
    #[cfg_attr(windows, allow(dead_code))]
    Saved(PathBuf),
    Failed(SharedString),
}

/// The installer for this computer.
fn installer(release: &Release) -> Option<&ReleaseFile> {
    let name = if cfg!(windows) {
        format!("ember-windows-{}-setup.exe", release.version)
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        format!("ember-linux-{}-amd64.deb", release.version)
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        format!("ember-mac-{}-arm64.dmg", release.version)
    } else {
        return None;
    };
    release.files.iter().find(|file| file.name == name)
}

/// What to offer from a published `SIGNATURES.json`.
fn offer(signatures: &[u8], key: &str, have: &str) -> Result<Option<(String, ReleaseFile)>> {
    let release = read_release(signatures, key).ok_or_else(|| Error::invalid("The new version's signature is not right. Nothing was installed."))?;
    Ok(installer(&release).filter(|_| is_newer(&release.version, have)).map(|file| (release.version.clone(), file.clone())))
}

fn look() -> Result<Option<(String, ReleaseFile)>> {
    let signatures = ember_ai::fetch_small(&format!("{LATEST}/SIGNATURES.json"), 1 << 20).map_err(|_| Error::Network("GitHub could not be reached.".into()))?;
    offer(&signatures, RELEASE_KEY, HERE)
}

fn set(update: Update, cx: &mut App) {
    cx.global_mut::<Home>().update = update;
    home::redraw(cx);
}

pub fn keep_looking(cx: &mut App) {
    // Installers of earlier updates.
    std::thread::spawn(|| system::folder().map(|folder| std::fs::remove_dir_all(folder.join("updates")).ok()));
    cx.spawn(async move |cx| {
        // Starting comes first.
        cx.background_executor().timer(Duration::from_secs(60)).await;
        loop {
            cx.update(|cx| {
                let home = cx.global::<Home>();
                if home.choices.updates && !matches!(home.update, Update::Coming(..) | Update::There(..) | Update::Saved(..)) {
                    start_looking(cx);
                }
            });
            cx.background_executor().timer(DAY).await;
        }
    })
    .detach();
}

fn start_looking(cx: &mut App) {
    set(Update::Looking, cx);
    cx.spawn(async move |cx| {
        let found = cx.background_executor().spawn(async { look() }).await;
        cx.update(|cx| set(match found {
            Ok(Some((version, file))) => Update::There(version, file),
            Ok(None) => Update::Newest,
            Err(error) => Update::Failed(error.to_string().into()),
        }, cx));
    })
    .detach();
}

fn pinned(file: &ReleaseFile) -> Pinned {
    // Kept until Ember ends, which an update does anyway.
    Pinned { size: file.size, sha256: file.sha256.clone().leak() }
}

fn bring(file: &ReleaseFile, tell: impl FnMut(u64, u64)) -> Result<PathBuf> {
    let folder = if cfg!(windows) { system::folder()?.join("updates") } else { std::env::home_dir().ok_or_else(|| Error::Storage("No home folder".into()))?.join("Downloads") };
    let to = folder.join(&file.name);
    download(&format!("{LATEST}/{}", file.name), &to, &pinned(file), &CancelToken::new(), tell).map_err(|error| Error::Network(error.to_string()))?;
    Ok(to)
}

/// Starts the installer. It waits until this Ember is gone, replaces it and starts the new one.
fn run(installer: &Path, file: &ReleaseFile) -> Result<()> {
    // Once more, right before it runs: something else may have changed the file since.
    check_file(installer, &pinned(file), &CancelToken::new(), |_, _| {}).map_err(|error| Error::invalid(error.to_string()))?;
    std::process::Command::new(installer).arg("/S").arg("/UPDATE").spawn().map_err(|error| Error::Storage(format!("The installer did not start: {error}")))?;
    Ok(())
}

fn install(version: String, file: ReleaseFile, cx: &mut App) {
    set(Update::Coming(version.clone(), 0), cx);
    let (send, mut progress) = futures::channel::mpsc::unbounded();
    std::thread::spawn(move || {
        let mut last = 0;
        let done = bring(&file, |have, all| {
            let percent = (have * 100 / all.max(1)) as u8;
            if percent != last {
                last = percent;
                send.unbounded_send(Ok(percent)).ok();
            }
        }).and_then(|path| if cfg!(windows) { run(&path, &file).map(|()| None) } else { Ok(Some(path)) });
        send.unbounded_send(Err(done)).ok();
    });
    cx.spawn(async move |cx| {
        use futures::StreamExt as _;
        while let Some(news) = progress.next().await {
            cx.update(|cx| match news {
                Ok(percent) => set(Update::Coming(version.clone(), percent), cx),
                Err(Ok(Some(path))) => set(Update::Saved(path), cx),
                Err(Ok(None)) => {
                    home::lock(cx);
                    cx.quit();
                }
                Err(Err(error)) => set(Update::Failed(error.to_string().into()), cx),
            });
        }
    })
    .detach();
}

/// In Settings, under About.
pub fn line(cx: &App) -> Div {
    let row = |word: String, color: u32| div().flex().items_center().gap_4().child(div().flex_1().min_w_0().text_color(rgb(color)).child(word));
    let again = |word: &'static str| quiet("look-for-update", Some("sync"), word).on_click(|_, _, cx| start_looking(cx));
    match cx.global::<Home>().update.clone() {
        Update::Unknown => row("Updates come from GitHub, signed by Ember's release key.".into(), SOFT).child(again("Check for updates")),
        Update::Looking => row("Looking for a new version…".into(), SOFT),
        Update::Newest => row("This is the newest version.".into(), SOFT).child(again("Check again")),
        Update::There(version, file) => row(format!("Ember {version} is ready to download ({} MB).{}", file.size.div_ceil(1_000_000), if cfg!(windows) { " Ember closes and starts again." } else { "" }), GLOW)
            .child(primary("install-update", if cfg!(windows) { "Install" } else { "Download" }).on_click(move |_, _, cx| install(version.clone(), file.clone(), cx))),
        Update::Coming(version, percent) => row(format!("Downloading Ember {version}: {percent}%"), SOFT),
        Update::Saved(path) => row(if cfg!(target_os = "macos") {
            "Downloaded, and its signature is right. Close Ember, open the file in Downloads and drag Ember to Applications.".into()
        } else {
            format!("Downloaded, and its signature is right. Install it with: sudo apt install \"{}\"", path.display())
        }, GLOW),
        Update::Failed(why) => row(why.to_string(), KILN).child(again("Try again")),
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn a_release_without_an_installer_for_this_computer_is_not_offered() {
        const DOC: &str = include_str!("../../server/test/fixtures/release-signatures.json");
        const KEY: &str = include_str!("../../server/test/fixtures/release-test-key.pub");
        assert_eq!(offer(DOC.as_bytes(), KEY, HERE).unwrap(), None);
        assert!(offer(DOC.as_bytes(), RELEASE_KEY, HERE).is_err());
    }

    #[test]
    fn this_version_is_one_that_updates_understand() {
        assert!(is_newer(HERE, "0.1.7.2") && is_newer("99.0", HERE));
    }

    #[cfg(any(not(target_os = "macos"), target_arch = "aarch64"))]
    #[test]
    fn the_installer_is_found_by_its_exact_name() {
        let file = |name: &str| ReleaseFile { name: name.into(), size: 1, sha256: String::new() };
        let release = Release { version: "0.1.8".into(), files: vec![file("ember-0.1.8.apk"), file("ember-windows-0.1.7-setup.exe"), file("ember-windows-0.1.8-setup.exe"), file("ember-linux-0.1.7-amd64.deb"), file("ember-linux-0.1.8-amd64.deb"), file("ember-mac-0.1.8-arm64.dmg")] };
        assert_eq!(installer(&release).unwrap().name, if cfg!(windows) { "ember-windows-0.1.8-setup.exe" } else if cfg!(target_os = "macos") { "ember-mac-0.1.8-arm64.dmg" } else { "ember-linux-0.1.8-amd64.deb" });
    }
}
