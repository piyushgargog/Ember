//! The icon beside the clock and the shortcut that works everywhere.
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState, hotkey::{Code, HotKey, Modifiers}};
use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};

use crate::home::{Event, Tell};

pub struct Tray {
    _icon: TrayIcon,
    keys: Option<GlobalHotKeyManager>,
    shortcut: HotKey,
    on: bool,
}

/// A small flame, drawn here so that no picture decoder is needed.
fn flame() -> Option<Icon> {
    const SIZE: i32 = 32;
    let mut pixels = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    let inside = |x: f32, y: f32, scale: f32| {
        // A drop: a circle below, narrowing to a tip above.
        let (x, y) = ((x - 16.) / scale, (y - 20.) / scale);
        if y > 0. { x * x + y * y < 100. } else { x.abs() < 10. * (1. + y / 18.).max(0.).powf(0.75) }
    };
    for y in 0..SIZE {
        for x in 0..SIZE {
            let part = |scale: f32, down: f32| (0..16).filter(|n| inside(x as f32 + (n % 4) as f32 / 4. + 0.125, y as f32 - down + (n / 4) as f32 / 4. + 0.125, scale)).count() as f32 / 16.;
            let (outer, inner) = (part(1., 0.), part(0.5, 4.));
            let mix = |a: f32, b: f32| (a + (b - a) * inner) as u8;
            pixels.extend([mix(255., 255.), mix(122., 224.), mix(26., 170.), (outer * 255.) as u8]);
        }
    }
    Icon::from_rgba(pixels, SIZE as u32, SIZE as u32).ok()
}

impl Tray {
    pub fn new(tell: Tell, shortcut_on: bool) -> Option<Self> {
        let menu = Menu::new();
        let items = [("show", "Open Ember"), ("quick", "Quick add\tCtrl+Alt+E"), ("lock", "Lock now"), ("quit", "Quit")].map(|(id, word)| MenuItem::with_id(id, word, true, None));
        let line = PredefinedMenuItem::separator();
        menu.append_items(&[&items[0], &items[1], &items[2], &line, &items[3]]).ok()?;
        let icon = TrayIconBuilder::new().with_menu(Box::new(menu)).with_menu_on_left_click(false).with_tooltip("Ember").with_icon(flame()?).build();
        let icon = icon.inspect_err(|error| eprintln!("tray: {error}")).ok()?;
        let clicked = tell.clone();
        TrayIconEvent::set_event_handler(Some(move |event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                clicked.unbounded_send(Event::Show).ok();
            }
        }));
        let chosen = tell.clone();
        MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
            chosen.unbounded_send(match event.id.as_ref() {
                "quick" => Event::QuickAdd,
                "lock" => Event::Lock,
                "quit" => Event::Quit,
                _ => Event::Show,
            }).ok();
        })));
        GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
            if event.state() == HotKeyState::Pressed {
                tell.unbounded_send(Event::QuickAdd).ok();
            }
        }));
        let mut tray = Self { _icon: icon, keys: GlobalHotKeyManager::new().ok(), shortcut: HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyE), on: false };
        tray.shortcut(shortcut_on);
        Some(tray)
    }

    pub fn shortcut(&mut self, on: bool) {
        let Some(keys) = &self.keys else { return };
        if on && !self.on {
            self.on = keys.register(self.shortcut).inspect_err(|error| eprintln!("shortcut: {error}")).is_ok();
        } else if !on && self.on {
            keys.unregister(self.shortcut).ok();
            self.on = false;
        }
    }

    pub fn has_shortcut(&self) -> bool {
        self.on
    }
}
