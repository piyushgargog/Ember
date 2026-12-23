//! Pieces that every screen shares: headings, choices, buttons and the one kind of list row.
use std::ops::Range;

use ember_core::{Record, today::{local, number, text}};
use gpui_kit::{prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;

use crate::{Ember, theme::*};

pub const ROW: f32 = 58.;

pub fn heading(title: impl Into<SharedString>) -> Div {
    div().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(28.)).line_height(px(36.)).text_color(rgb(BRIGHT)).child(title.into())
}

pub fn small_title(title: impl Into<SharedString>) -> Div {
    div().mb_2().font_weight(FontWeight::SEMIBOLD).text_color(rgb(SOFT)).child(title.into())
}

pub fn label(text: impl Into<SharedString>) -> Div {
    div().mt_4().mb(px(6.)).text_size(px(13.)).text_color(rgb(ASH)).child(text.into())
}

pub fn empty(text: impl Into<SharedString>) -> Div {
    div().max_w(px(440.)).pt_4().line_height(px(24.)).text_color(rgb(ASH)).child(text.into())
}

pub fn clock(ms: i64, zone: &TimeZone) -> String {
    local(ms, zone).strftime("%-I:%M %P").to_string()
}

pub fn day(ms: i64, zone: &TimeZone) -> String {
    local(ms, zone).strftime("%-d %b").to_string()
}

/// "21:00" as "9 pm".
pub fn short_time(time: &str) -> String {
    let Ok(time) = time.parse::<jiff::civil::Time>() else { return time.to_owned() };
    time.strftime(if time.minute() == 0 { "%-I %P" } else { "%-I:%M %P" }).to_string()
}

/// The time alone for today, "Tomorrow, 9:00 am", then the date.
pub fn due_label(ms: i64, now: i64, zone: &TimeZone) -> String {
    let (then, today) = (local(ms, zone), local(now, zone));
    let days = today.date().until(then.date()).map_or(0, |span| span.get_days());
    match days {
        0 => clock(ms, zone),
        1 => format!("Tomorrow, {}", clock(ms, zone)),
        _ if then.year() == today.year() => then.strftime("%a, %-d %b, %-I:%M %P").to_string(),
        _ => then.strftime("%a, %-d %b %Y, %-I:%M %P").to_string(),
    }
}

pub fn name_of(record: &Record) -> &str {
    let title = text(record, "title");
    if title.is_empty() { text(record, "name") } else { title }
}

pub fn flag(record: &Record, field: &str) -> bool {
    record.get(field).and_then(|value| value.as_bool()).unwrap_or(false)
}

pub fn amount(record: &Record, field: &str) -> f64 {
    record.get(field).and_then(|value| value.as_f64()).unwrap_or(0.)
}

pub fn count(record: &Record, field: &str) -> usize {
    record.get(field).and_then(|value| value.as_array()).map_or(0, Vec::len)
}

pub fn time_of(record: &Record, field: &str) -> i64 {
    number(record, field).unwrap_or(0)
}

/// A quiet button with an icon, a word or both.
pub fn quiet(id: impl Into<ElementId>, symbol: Option<&'static str>, word: impl Into<SharedString>) -> Stateful<Div> {
    let word: SharedString = word.into();
    div().id(id).flex_none().flex().items_center().justify_center().gap_2().h(px(32.)).px(px(if word.is_empty() { 8. } else { 12. })).rounded(px(9.))
        .bg(rgb(SURFACE)).text_size(px(13.)).text_color(rgb(SOFT)).cursor_pointer()
        .hover(|button| button.bg(rgb(LINE)).text_color(rgb(BRIGHT)))
        .when_some(symbol, |button, symbol| button.child(icon(symbol, 15., ASH)))
        .when(!word.is_empty(), |button| button.child(word))
}

/// The one orange button of a form.
pub fn primary(id: impl Into<ElementId>, word: impl Into<SharedString>) -> Stateful<Div> {
    div().id(id).flex().items_center().justify_center().h(px(40.)).px_4().rounded(px(10.)).bg(rgb(EMBER)).text_color(rgb(COAL))
        .font_weight(FontWeight::SEMIBOLD).cursor_pointer().hover(|button| button.bg(rgb(0xffa05c))).child(word.into())
}

/// Pick one of a few.
pub fn choices<T: PartialEq + Copy + 'static>(
    id: &'static str,
    options: &[(T, &'static str)],
    now: T,
    cx: &mut Context<Ember>,
    pick: impl Fn(&mut Ember, T, &mut Window, &mut Context<Ember>) + Clone + 'static,
) -> Div {
    div().flex().flex_wrap().gap(px(6.)).children(options.iter().enumerate().map(|(n, (value, name))| {
        let (value, on, pick) = (*value, *value == now, pick.clone());
        div().id((id, n)).flex().items_center().h(px(30.)).px_3().rounded_full().border_1().text_size(px(13.)).cursor_pointer()
            .border_color(rgb(if on { TEXT } else { EDGE }))
            .when(on, |chip| chip.bg(rgb(TEXT)).text_color(rgb(COAL)).font_weight(FontWeight::MEDIUM))
            .when(!on, |chip| chip.text_color(rgb(ASH)).hover(|chip| chip.text_color(rgb(BRIGHT))))
            .child(*name)
            .on_click(cx.listener(move |this, _, window, cx| {
                pick(this, value, window, cx);
                cx.notify();
            }))
    }))
}

#[derive(Clone, Default)]
pub enum Lead {
    #[default]
    None,
    /// The round tick of a task.
    Tick { done: bool, high: bool },
    Icon(&'static str, u32),
    Dot(u32),
}

/// What a row's button does. `Ember::act` carries it out.
#[derive(Clone, PartialEq)]
pub enum Act {
    /// Only shows something.
    None,
    Toggle,
    Pay,
    Repay,
    Reveal,
    Copy,
    Dose(String),
    Restore,
    /// Asks before `Purge`.
    AskPurge,
    Keep,
    Purge,
    OpenSecret,
    CopySecret,
}

#[derive(Clone, Default)]
pub struct Line {
    pub id: String,
    pub title: SharedString,
    pub note: SharedString,
    pub note_color: Option<u32>,
    pub value: SharedString,
    pub value_color: Option<u32>,
    pub lead: Lead,
    /// Buttons: what it does, its icon, its word.
    pub acts: Vec<(Act, Option<&'static str>, SharedString)>,
    pub faded: bool,
    pub struck: bool,
    /// A click on the row opens nothing.
    pub fixed: bool,
    /// A group's title instead of a record.
    pub group: bool,
}

impl Line {
    pub fn group(title: impl Into<SharedString>) -> Self {
        Self { title: title.into(), group: true, ..Self::default() }
    }

    pub fn of(record: &Record) -> Self {
        Self { id: text(record, "id").to_owned(), title: name_of(record).to_owned().into(), ..Self::default() }
    }

    pub fn act(mut self, act: Act, symbol: Option<&'static str>, word: impl Into<SharedString>) -> Self {
        self.acts.push((act, symbol, word.into()));
        self
    }
}

impl Ember {
    /// A list of any length: only the rows on the screen are built.
    pub(crate) fn lines(&self, id: &'static str, lines: Vec<Line>, cx: &mut Context<Self>) -> impl IntoElement {
        let count = lines.len();
        let rows = cx.processor(move |this: &mut Self, range: Range<usize>, _: &mut Window, cx: &mut Context<Self>| {
            range.filter_map(|n| lines.get(n)).map(|line| this.line(line, cx).into_any_element()).collect::<Vec<_>>()
        });
        uniform_list(id, count, rows).flex_1().min_h_0().w_full().pb_4()
    }

    fn line(&self, line: &Line, cx: &mut Context<Self>) -> AnyElement {
        if line.group {
            return div().h(px(ROW)).flex().items_end().pb(px(10.)).font_weight(FontWeight::SEMIBOLD).text_color(rgb(SOFT)).child(line.title.clone()).into_any_element();
        }
        let id = line.id.clone();
        let open = self.editor.as_ref().is_some_and(|editor| editor.id() == line.id);
        let lead = match line.lead {
            Lead::None => None,
            Lead::Icon(symbol, color) => Some(div().w(px(28.)).flex_none().flex().justify_center().child(icon(symbol, 17., color)).into_any_element()),
            Lead::Dot(color) => Some(div().size(px(9.)).mx_2().flex_none().rounded_full().bg(rgb(color)).into_any_element()),
            Lead::Tick { done, high } => {
                let id = id.clone();
                Some(
                    div().id("tick").group("tick").size(px(26.)).flex_none().rounded_full().border_2().flex().items_center().justify_center().cursor_pointer()
                        .border_color(rgb(if done { SAGE } else if high { EMBER } else { EDGE }))
                        .when(done, |tick| tick.bg(rgb(SAGE)).child(icon("check", 14., COAL)))
                        .when(!done, |tick| tick.hover(|tick| tick.border_color(rgb(SAGE))).child(div().invisible().group_hover("tick", |mark| mark.visible()).child(icon("check", 14., SAGE))))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.act(&id, &Act::Toggle, window, cx);
                        }))
                        .into_any_element(),
                )
            }
        };
        let acts = line.acts.iter().enumerate().map(|(n, (act, symbol, word))| {
            let (id, act) = (id.clone(), act.clone());
            let still = act == Act::None;
            quiet(("act", n), *symbol, word.clone()).when(still, |button| button.text_color(rgb(SAGE)).cursor_default()).on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.act(&id, &act, window, cx);
            }))
        });
        div().h(px(ROW)).py(px(2.)).child(
            div().id(SharedString::from(line.id.clone())).size_full().px(px(10.)).mx(px(-10.)).flex().items_center().gap_3().rounded(px(10.))
                .when(!line.fixed, |row| row.cursor_pointer())
                .when(open, |row| row.bg(rgb(SURFACE)))
                .when(!open && !line.fixed, |row| row.hover(|row| row.bg(rgba(0x201b1699))))
                .when(line.faded, |row| row.opacity(0.55))
                .children(lead)
                .child(
                    div().flex_1().min_w_0().flex().flex_col()
                        .child(div().truncate().when(line.struck, |title| title.line_through().text_color(rgb(DIM))).child(line.title.clone()))
                        .when(!line.note.is_empty(), |text| text.child(div().truncate().text_size(px(13.)).text_color(rgb(line.note_color.unwrap_or(ASH))).child(line.note.clone()))),
                )
                .when(!line.value.is_empty(), |row| row.child(div().flex_none().text_color(rgb(line.value_color.unwrap_or(SOFT))).child(line.value.clone())))
                .children(acts)
                .when(!line.fixed, |row| row.on_click(cx.listener(move |this, _, window, cx| this.open_record(&id, window, cx)))),
        )
        .into_any_element()
    }
}

/// The side of the tray picture, in pixels.
#[cfg(not(target_os = "macos"))]
pub const FLAME: i32 = 32;

/// A small flame, red, green, blue and alpha, drawn here so that no picture decoder is needed.
#[cfg(not(target_os = "macos"))]
pub fn flame() -> Vec<u8> {
    const SIZE: i32 = FLAME;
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
    pixels
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn times_read_like_speech() {
        assert_eq!(["21:00", "09:30", "00:00", "x"].map(short_time), ["9 pm", "9:30 am", "12 am", "x"]);
        let zone = TimeZone::get("Asia/Kolkata").unwrap();
        let at = |text: &str| text.parse::<jiff::civil::DateTime>().unwrap().to_zoned_datetime(zone.clone()).unwrap().timestamp().as_millisecond();
        let now = at("2026-12-23T15:00");
        assert_eq!(due_label(at("2026-12-23T18:00"), now, &zone), "6:00 pm");
        assert_eq!(due_label(at("2026-12-24T09:00"), now, &zone), "Tomorrow, 9:00 am");
        assert_eq!(due_label(at("2027-01-02T09:00"), now, &zone), "Sat, 2 Jan 2027, 9:00 am");
    }
}
