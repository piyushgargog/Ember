//! What stays when the window is closed: the vault until it locks, the reminders, the tray icon and the shortcut.
use std::{path::PathBuf, sync::{Arc, atomic::{AtomicBool, Ordering::Relaxed}}, time::Duration};

use ember_core::{Error, SharedVault, Vault, server::Server, sync::Syncer};
use futures::{StreamExt as _, channel::mpsc::UnboundedSender};
use gpui_kit::{component::TitleBar, *};
use serde::{Deserialize, Serialize};

use crate::{Ember, Stage, bell::Bell, demo, quick, system, toast};

/// A closed window leaves the vault open this long, for coming back quickly.
const LOCK_AFTER: Duration = Duration::from_secs(5 * 60);

pub enum Event {
    /// Bring the window up.
    Show,
    QuickAdd,
    /// A reminder was marked done or put off.
    Changed,
    Lock,
    Quit,
}

/// Choices for this laptop only. They are not secret and work while locked.
#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Choices {
    pub ring: bool,
    pub quick_add: bool,
    /// Looking for a new version once a day.
    pub updates: bool,
}

impl Default for Choices {
    fn default() -> Self {
        Self { ring: true, quick_add: true, updates: true }
    }
}

static RINGS: AtomicBool = AtomicBool::new(true);

pub fn rings_here() -> bool {
    RINGS.load(Relaxed)
}

fn choices_file() -> ember_core::Result<PathBuf> {
    Ok(system::folder()?.join("laptop.json"))
}

pub fn choices() -> Choices {
    choices_file().ok().and_then(|file| std::fs::read(file).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

pub struct Home {
    pub vault: SharedVault,
    pub server: Option<Arc<Server>>,
    pub demo: bool,
    pub problem: Option<SharedString>,
    pub bell: Option<Bell>,
    pub choices: Choices,
    window: Option<(AnyWindowHandle, WeakEntity<Ember>)>,
    /// Counts closed windows, so that an old lock timer does nothing after coming back.
    closed: u64,
    pub update: crate::update::Update,
    #[cfg(not(target_os = "macos"))]
    tray: Option<crate::tray::Tray>,
}

impl Global for Home {}

pub fn start(demo: bool, hidden: bool, cx: &mut App) {
    let (vault, server, problem) = match crate::begin(demo) {
        Ok((vault, server)) => (vault, server, None),
        // Shown on the locked screen; the damaged or newer file itself is left alone.
        Err(error) => (demo::vault().expect("an empty vault in memory"), None, Some(error.to_string().into())),
    };
    let (tell, mut events) = futures::channel::mpsc::unbounded();
    let vault = vault.shared();
    let stays = !demo && cfg!(not(target_os = "macos"));
    let choices = choices();
    RINGS.store(choices.ring, Relaxed);
    if stays {
        toast::register();
    }
    let bell = stays.then(|| Bell::start(vault.clone(), tell.clone()));
    #[cfg(not(target_os = "macos"))]
    let tray = stays.then(|| crate::tray::Tray::new(tell.clone(), choices.quick_add)).flatten();
    #[cfg(not(target_os = "macos"))]
    let stays = tray.is_some();
    cx.set_quit_mode(if stays { QuitMode::Explicit } else { QuitMode::LastWindowClosed });
    system::listen(tell);
    cx.set_global(Home {
        vault, server, demo, problem, bell, choices, window: None, closed: 0, update: Default::default(),
        #[cfg(not(target_os = "macos"))]
        tray,
    });
    if !demo {
        crate::update::keep_looking(cx);
    }
    cx.on_window_closed(|cx, _| closed(cx)).detach();
    cx.spawn(async move |cx| {
        while let Some(event) = events.next().await {
            cx.update(|cx| match event {
                Event::Show => show(cx),
                Event::QuickAdd => quick::open(cx),
                Event::Changed => changed(cx),
                Event::Lock => lock(cx),
                Event::Quit => {
                    lock(cx);
                    cx.quit();
                }
            });
        }
    })
    .detach();
    if !(hidden && stays) {
        show(cx);
    }
}

/// Opens the window, or brings it to the front.
pub fn show(cx: &mut App) {
    if let Some((window, _)) = &cx.global::<Home>().window
        && window.update(cx, |_, window, _| window.activate_window()).is_ok()
    {
        return;
    }
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::centered(None, size(px(1180.), px(780.)), cx)),
        window_min_size: Some(size(px(900.), px(600.))),
        titlebar: Some(TitleBar::title_bar_options()),
        ..Default::default()
    };
    let opening = gpui_kit::open_window(options, cx, move |window, cx| {
        window.set_window_title("Ember");
        cx.new(|cx| Ember::new(window, cx))
    });
    cx.spawn(async move |cx| {
        if let Ok((window, ember)) = opening.await {
            cx.update(|cx| {
                let home = cx.global_mut::<Home>();
                home.window = Some((window, ember.downgrade()));
                home.closed += 1;
                window.update(cx, |_, window, _| window.activate_window()).ok();
            });
        }
    })
    .detach();
}

/// Where the user left off.
pub fn stage(home: &Home) -> Stage {
    let vault = home.vault.lock().unwrap_or_else(|broken| broken.into_inner());
    if home.demo || vault.has_password().unwrap_or(true) {
        if vault.is_open() { Stage::Open } else { Stage::Locked }
    } else if home.server.is_some() {
        Stage::Recovery
    } else {
        Stage::Connect
    }
}

fn closed(cx: &mut App) {
    let home = cx.global_mut::<Home>();
    let Some((window, _)) = home.window else { return };
    if cx.windows().contains(&window) {
        return;
    }
    let home = cx.global_mut::<Home>();
    home.window = None;
    home.closed += 1;
    let (closed, half) = (home.closed, stage(home) != Stage::Open);
    // Closed in the middle of setting up: nothing to come back to quickly.
    if half {
        return lock(cx);
    }
    cx.spawn(async move |cx| {
        let wait = std::env::var("EMBER_LOCK_AFTER").ok().filter(|_| cfg!(debug_assertions)).and_then(|seconds| seconds.parse().ok());
        cx.background_executor().timer(wait.map_or(LOCK_AFTER, Duration::from_secs)).await;
        cx.update(|cx| if cx.global::<Home>().closed == closed { lock(cx) });
    })
    .detach();
}

fn ember(cx: &App) -> Option<(AnyWindowHandle, Entity<Ember>)> {
    let (window, ember) = cx.global::<Home>().window.as_ref()?;
    Some((*window, ember.upgrade()?))
}

pub fn lock(cx: &mut App) {
    if let Some((window, ember)) = ember(cx) {
        window.update(cx, |_, window, cx| ember.update(cx, |ember, cx| ember.lock(&crate::Lock, window, cx))).ok();
    }
    let home = cx.global::<Home>();
    home.vault.lock().unwrap_or_else(|broken| broken.into_inner()).lock();
    locked(cx);
}

/// The vault has just locked: nothing with a name in it may stay on the screen.
pub fn locked(cx: &App) {
    if let Some(bell) = &cx.global::<Home>().bell {
        toast::clear();
        bell.look();
    }
}

/// Draws the window again, if there is one.
pub fn redraw(cx: &mut App) {
    if let Some((_, ember)) = ember(cx) {
        ember.update(cx, |_, cx| cx.notify());
    }
}

/// Something changed while no list was being touched: show it, plan again and send it.
pub fn changed(cx: &mut App) {
    if let Some(bell) = &cx.global::<Home>().bell {
        bell.look();
    }
    if let Some((_, ember)) = ember(cx) {
        return ember.update(cx, |ember, cx| {
            if let Some(live) = &ember.live {
                live.changed();
            }
            cx.notify();
        });
    }
    let home = cx.global::<Home>();
    if let Some(server) = home.server.clone() {
        let vault = home.vault.clone();
        std::thread::spawn(move || match Syncer::new(vault).run(&*server) {
            Ok(_) | Err(Error::Locked) => {}
            // It is saved here and goes out with the next sync.
            Err(error) => eprintln!("sync: {error}"),
        });
    }
}

impl Home {
    pub fn with<T>(&self, step: impl FnOnce(&mut Vault) -> T) -> T {
        step(&mut self.vault.lock().unwrap_or_else(|broken| broken.into_inner()))
    }

    pub fn choose(&mut self, change: impl FnOnce(&mut Choices)) -> ember_core::Result<()> {
        let mut choices = self.choices.clone();
        change(&mut choices);
        let bytes = serde_json::to_vec(&choices).map_err(|error| Error::Storage(error.to_string()))?;
        std::fs::write(choices_file()?, bytes).map_err(|error| Error::Storage(error.to_string()))?;
        RINGS.store(choices.ring, Relaxed);
        #[cfg(not(target_os = "macos"))]
        if let Some(tray) = &mut self.tray {
            tray.shortcut(choices.quick_add);
        }
        self.choices = choices;
        if let Some(bell) = &self.bell {
            bell.look();
        }
        Ok(())
    }

    /// Whether the shortcut could be taken; another program may own it.
    pub fn shortcut_works(&self) -> bool {
        #[cfg(not(target_os = "macos"))]
        return self.tray.as_ref().is_some_and(|tray| tray.has_shortcut());
        #[cfg(target_os = "macos")]
        false
    }
}

pub type Tell = UnboundedSender<Event>;
