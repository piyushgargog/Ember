//! The icon in the panel, on desktops that have a place for one (KDE, Ubuntu and others; plain GNOME needs an
//! extension). Without it Ember ends with its window. A shortcut for the whole desktop is the desktop's own business
//! here: it runs `ember --quick-add`.
use ksni::{MenuItem, ToolTip, blocking::{Handle, TrayMethods as _}, menu::StandardItem};

use crate::home::{Event, Tell};

struct Menu(Tell);

impl Menu {
    fn item(name: &str, event: fn() -> Event) -> MenuItem<Self> {
        StandardItem { label: name.into(), activate: Box::new(move |menu: &mut Self| drop(menu.0.unbounded_send(event()))), ..Default::default() }.into()
    }
}

impl ksni::Tray for Menu {
    fn id(&self) -> String {
        crate::system::profile()
    }

    fn title(&self) -> String {
        "Ember".into()
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip { title: "Ember".into(), ..Default::default() }
    }

    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        let mut data = crate::ui::flame();
        // The panel wants alpha first.
        for pixel in data.chunks_exact_mut(4) {
            pixel.rotate_right(1);
        }
        vec![ksni::Icon { width: crate::ui::FLAME, height: crate::ui::FLAME, data }]
    }

    fn activate(&mut self, _: i32, _: i32) {
        self.0.unbounded_send(Event::Show).ok();
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        vec![Self::item("Open Ember", || Event::Show), Self::item("Quick add", || Event::QuickAdd), Self::item("Lock now", || Event::Lock), MenuItem::Separator, Self::item("Quit", || Event::Quit)]
    }
}

pub struct Tray(#[allow(dead_code)] Handle<Menu>);

impl Tray {
    pub fn new(tell: Tell, _: bool) -> Option<Self> {
        Menu(tell).spawn().inspect_err(|error| eprintln!("no icon in the panel: {error}")).ok().map(Self)
    }

    pub fn shortcut(&mut self, _: bool) {}

    pub fn has_shortcut(&self) -> bool {
        false
    }
}
