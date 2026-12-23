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

impl Tray {
    pub fn new(tell: Tell, shortcut_on: bool) -> Option<Self> {
        let menu = Menu::new();
        let items = [("show", "Open Ember"), ("quick", "Quick add\tCtrl+Alt+E"), ("lock", "Lock now"), ("quit", "Quit")].map(|(id, word)| MenuItem::with_id(id, word, true, None));
        let line = PredefinedMenuItem::separator();
        menu.append_items(&[&items[0], &items[1], &items[2], &line, &items[3]]).ok()?;
        let icon = TrayIconBuilder::new().with_menu(Box::new(menu)).with_menu_on_left_click(false).with_tooltip("Ember").with_icon(Icon::from_rgba(crate::ui::flame(), crate::ui::FLAME as u32, crate::ui::FLAME as u32).ok()?).build();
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
