//! Hearth: warm coal and ash, the same colours as `app/src/index.css`. Orange is kept for the one thing that needs
//! action.
use std::borrow::Cow;

use gpui_kit::{component::theme::{Theme, ThemeMode}, *};

pub const COAL: u32 = 0x16130f;
pub const SURFACE: u32 = 0x201b16;
/// The editor panel: between the page and the boxes on it.
pub const PANEL: u32 = 0x1a1612;
pub const LINE: u32 = 0x2e2822;
pub const EDGE: u32 = 0x463f38;
pub const DIM: u32 = 0x8c8378;
pub const ASH: u32 = 0xa89f94;
pub const SOFT: u32 = 0xc9bfb3;
pub const TEXT: u32 = 0xf2ece4;
pub const BRIGHT: u32 = 0xfbf8f4;
pub const EMBER: u32 = 0xff7a1a;
pub const GLOW: u32 = 0xffb168;
pub const SAGE: u32 = 0x7fb48e;
pub const KILN: u32 = 0xe5533d;

pub const BODY: &str = "Instrument Sans";
pub const DISPLAY: &str = "Bricolage Grotesque";

macro_rules! asset {
    ($path:literal) => {
        Cow::Borrowed(include_bytes!(concat!("../assets/", $path)).as_slice())
    };
}

/// Ember's own icons, then the ones the UI kit draws.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        Ok(Some(match path {
            "ember/box.svg" => asset!("icons/box.svg"),
            "ember/cake.svg" => asset!("icons/cake.svg"),
            "ember/calendar.svg" => asset!("icons/calendar.svg"),
            "ember/check.svg" => asset!("icons/check.svg"),
            "ember/clip.svg" => asset!("icons/clip.svg"),
            "ember/close.svg" => asset!("icons/close.svg"),
            "ember/copy.svg" => asset!("icons/copy.svg"),
            "ember/download.svg" => asset!("icons/download.svg"),
            "ember/ember.svg" => asset!("icons/ember.svg"),
            "ember/eye.svg" => asset!("icons/eye.svg"),
            "ember/fingerprint.svg" => asset!("icons/fingerprint.svg"),
            "ember/heart.svg" => asset!("icons/heart.svg"),
            "ember/hide.svg" => asset!("icons/hide.svg"),
            "ember/hourglass.svg" => asset!("icons/hourglass.svg"),
            "ember/left.svg" => asset!("icons/left.svg"),
            "ember/lock.svg" => asset!("icons/lock.svg"),
            "ember/money.svg" => asset!("icons/money.svg"),
            "ember/notes.svg" => asset!("icons/notes.svg"),
            "ember/pill.svg" => asset!("icons/pill.svg"),
            "ember/pin.svg" => asset!("icons/pin.svg"),
            "ember/place.svg" => asset!("icons/place.svg"),
            "ember/plus.svg" => asset!("icons/plus.svg"),
            "ember/receipt.svg" => asset!("icons/receipt.svg"),
            "ember/repeat.svg" => asset!("icons/repeat.svg"),
            "ember/restore.svg" => asset!("icons/restore.svg"),
            "ember/right.svg" => asset!("icons/right.svg"),
            "ember/search.svg" => asset!("icons/search.svg"),
            "ember/settings.svg" => asset!("icons/settings.svg"),
            "ember/space.svg" => asset!("icons/space.svg"),
            "ember/sun.svg" => asset!("icons/sun.svg"),
            "ember/mic.svg" => asset!("icons/mic.svg"),
            "ember/stop.svg" => asset!("icons/stop.svg"),
            "ember/sync.svg" => asset!("icons/sync.svg"),
            "ember/synced.svg" => asset!("icons/synced.svg"),
            "ember/tasks.svg" => asset!("icons/tasks.svg"),
            "ember/trash.svg" => asset!("icons/trash.svg"),
            "ember/vault.svg" => asset!("icons/vault.svg"),
            "ember/wand.svg" => asset!("icons/wand.svg"),
            "ember/warning.svg" => asset!("icons/warning.svg"),
            _ => return gpui_kit::assets::Assets.load(path),
        }))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        gpui_kit::assets::Assets.list(path)
    }
}

pub fn icon(name: &'static str, size: f32, color: u32) -> impl IntoElement {
    svg().path(SharedString::from(format!("ember/{name}.svg"))).size(px(size)).flex_none().text_color(rgb(color))
}

pub fn init(cx: &mut App) {
    let fonts = vec![
        asset!("fonts/instrument-sans-400.ttf"),
        asset!("fonts/instrument-sans-500.ttf"),
        asset!("fonts/instrument-sans-600.ttf"),
        asset!("fonts/bricolage-grotesque-600.ttf"),
        asset!("fonts/bricolage-grotesque-700.ttf"),
    ];
    if let Err(error) = cx.text_system().add_fonts(fonts) {
        eprintln!("Ember's fonts could not be loaded: {error}");
    }
    Theme::change(ThemeMode::Dark, None, cx);
    Theme::update(cx, |theme| {
        theme.font_family = BODY.into();
        theme.font_size = px(15.);
        let colors = &mut theme.colors;
        for (slot, color) in [
            (&mut colors.background, COAL),
            (&mut colors.foreground, TEXT),
            (&mut colors.border, LINE),
            (&mut colors.input, EDGE),
            (&mut colors.ring, GLOW),
            (&mut colors.caret, EMBER),
            (&mut colors.primary, EMBER),
            (&mut colors.primary_hover, 0xffa05c),
            (&mut colors.primary_active, 0xe8650a),
            (&mut colors.primary_foreground, COAL),
            (&mut colors.button_primary, EMBER),
            (&mut colors.button_primary_hover, 0xffa05c),
            (&mut colors.button_primary_active, 0xe8650a),
            (&mut colors.button_primary_foreground, COAL),
            (&mut colors.secondary, SURFACE),
            (&mut colors.muted, SURFACE),
            (&mut colors.muted_foreground, DIM),
            (&mut colors.title_bar, COAL),
            (&mut colors.title_bar_border, COAL),
        ] {
            *slot = rgb(color).into();
        }
        colors.selection = rgba(0xff7a1a59).into();
    });
}
