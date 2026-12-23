//! Today: the day as one line. What is past has gone to ash, the next thing glows.
use ember_core::{Record, now_ms, today::{Today, date_occurrence, local, number, text}};
use gpui_kit::{prelude::FluentBuilder as _, *};
use jiff::tz::TimeZone;

use crate::{Ember, Page, theme::*, ui::*};

const TIME: f32 = 74.;
const RAIL: f32 = 28.;

/// ₹ in the Indian style: 1,86,000.
fn rupees(amount: f64) -> String {
    let whole = format!("{:.0}", amount.abs());
    let (head, tail) = whole.split_at(whole.len().saturating_sub(3));
    let mut groups: Vec<&str> = head.as_bytes().rchunks(2).rev().map(|pair| std::str::from_utf8(pair).unwrap_or("")).collect();
    groups.push(tail);
    format!("₹{}", groups.join(","))
}

fn until(ms: i64) -> String {
    match ms / 60_000 {
        0 => "now".into(),
        minutes if minutes < 60 => format!("in {minutes} min"),
        minutes if minutes < 24 * 60 => match (minutes / 60, minutes % 60) {
            (hours, 0) => format!("in {hours} h"),
            (hours, left) => format!("in {hours} h {left} min"),
        },
        minutes => format!("in {} days", minutes / 1440),
    }
}

impl Ember {
    pub(crate) fn opened(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (now, zone) = (now_ms(), TimeZone::system());
        let today = self.with(|vault| Today::of(vault, now, &zone)).unwrap_or_default();
        let width = window.viewport_size().width;
        let whole = self.editor.is_some() && width < px(1100.);
        let page = match self.page {
            _ if whole => None,
            Page::Today => Some(div().id("day").flex_1().min_w_0().overflow_y_scroll().px(px(28.)).pb_6().child(self.day_line(&today, now, &zone, cx)).into_any_element()),
            Page::Tasks => Some(self.tasks_page(cx).into_any_element()),
            Page::Money => Some(self.money_page(cx).into_any_element()),
            Page::Calendar => Some(self.calendar_page(cx).into_any_element()),
            Page::Notes => Some(self.notes_page(cx).into_any_element()),
            Page::Dates => Some(self.dates_page(cx).into_any_element()),
            Page::Meds => Some(self.meds_page(cx).into_any_element()),
            Page::Items => Some(self.items_page(cx).into_any_element()),
            Page::Vault => Some(self.vault_page(cx).into_any_element()),
            Page::Trash => Some(self.trash_page(cx).into_any_element()),
            Page::Settings => Some(self.settings_page(cx).into_any_element()),
        };
        let beside = if self.editor.is_some() || width <= px(1020.) {
            None
        } else {
            match self.page {
                Page::Today => Some(week(&today, now, &zone).into_any_element()),
                Page::Money => Some(self.money_side(cx).into_any_element()),
                _ => None,
            }
        };
        let main = div().flex_1().min_h_0().flex().children(page)
            .when_some(beside, |row, beside| row.child(div().id("beside").w(px(272.)).flex_none().overflow_y_scroll().pr(px(28.)).pb_6().child(beside)));
        div().flex_1().min_h_0().flex().pt_2()
            .child(self.side(today.open_tasks, cx))
            .when(!whole, |row| row.child(div().flex_1().min_w_0().flex().flex_col().child(main).child(self.ask_bar(cx))))
            .children(self.editor_panel(whole, cx))
    }

    fn day_line(&self, today: &Today, now: i64, zone: &TimeZone, cx: &mut Context<Self>) -> impl IntoElement {
        let next = today.next.as_ref().map(|task| text(task, "id").to_owned());
        let later = today.next.as_ref().filter(|next| !today.tasks.iter().any(|task| text(task, "id") == text(next, "id")));
        let rows: Vec<&Record> = today.overdue.iter().chain(&today.tasks).chain(later).map(|task| &**task).collect();
        let last = rows.len().saturating_sub(1);
        let mut moments = Vec::with_capacity(rows.len());
        for (n, task) in rows.iter().enumerate() {
            let is_next = next.as_deref() == Some(text(task, "id"));
            moments.push(self.moment(task, is_next, n == 0, n == last, now, zone, cx).into_any_element());
        }
        div().max_w(px(700.)).flex().flex_col()
            .child(heading(local(now, zone).strftime("%A, %-d %B").to_string()))
            .child(div().mt_1().mb_6().text_color(rgb(ASH)).child(match (today.overdue.len(), today.tasks.len()) {
                (0, 0) => "Nothing timed for today.".to_owned(),
                (0, n) => format!("{n} for today."),
                (late, n) => format!("{n} for today, {late} left from before."),
            }))
            .children(moments)
            .child(self.brief_line(cx))
    }

    /// One thing on the day's line.
    #[allow(clippy::too_many_arguments)]
    fn moment(&self, task: &Record, next: bool, first: bool, last: bool, now: i64, zone: &TimeZone, cx: &mut Context<Self>) -> impl IntoElement {
        let id = text(task, "id").to_owned();
        let title = SharedString::from(text(task, "title").to_owned());
        let due = number(task, "due").unwrap_or(now);
        let late = due < now;
        let same_day = local(due, zone).date() == local(now, zone).date();
        let when = if same_day { clock(due, zone) } else { day(due, zone) };
        let rail = |on: bool, color: u32| div().w(px(2.)).when(on, |line| line.bg(rgb(color)));
        let dot = if next {
            div().size(px(26.)).my(px(-6.)).rounded_full().bg(rgba(0xff7a1a33)).flex().items_center().justify_center()
                .shadow(vec![BoxShadow { color: rgba(0xff7a1a59).into(), offset: point(px(0.), px(0.)), blur_radius: px(28.), spread_radius: px(0.), inset: false }])
                .child(div().size(px(14.)).rounded_full().bg(rgb(EMBER)))
        } else {
            div().size(px(10.)).rounded_full().bg(rgb(if late { EDGE } else { COAL })).border_2().border_color(rgb(if late { EDGE } else { DIM }))
        };
        let top = if next { 23. } else { 15. };
        div().id(SharedString::from(id.clone())).group("moment").flex().cursor_pointer().on_click({
                let id = id.clone();
                cx.listener(move |this, _, window, cx| this.open_record(&id, window, cx))
            })
            .child(div().w(px(TIME)).flex_none().pt(px(if next { 19. } else { 9. })).text_right().text_size(px(13.)).text_color(rgb(if next { GLOW } else if late { KILN } else { ASH })).child(when))
            .child(
                div().w(px(RAIL + 16.)).flex_none().flex().flex_col().items_center()
                    .child(rail(!first, if late || next { EDGE } else { LINE }).h(px(top)))
                    .child(dot)
                    .child(rail(!last, if late { EDGE } else { LINE }).flex_1()),
            )
            .child(
                div().flex_1().min_w_0().flex().gap_3().pb(px(if next { 26. } else { 14. })).pt(px(if next { 8. } else { 6. }))
                    .child(
                        div().flex_1().min_w_0().flex().flex_col()
                            .when(next, |text| text.child(div().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(32.)).line_height(px(38.)).text_color(rgb(BRIGHT)).child(title.clone()))
                                .child(div().mt_1().text_color(rgb(GLOW)).child(if same_day { until(due - now) } else { format!("{}, {}", day(due, zone), clock(due, zone)) })))
                            .when(!next, |text| text.child(div().truncate().text_size(px(16.)).text_color(rgb(if late { SOFT } else { TEXT })).child(title.clone()))
                                .when(late, |text| text.child(div().text_size(px(13.)).text_color(rgb(KILN)).child(if same_day { "Not done yet" } else { "Left from before" })))),
                    )
                    .child(
                        div().id("done").flex_none().mt(px(if next { 8. } else { 0. })).size(px(28.)).rounded_full().border_2().border_color(rgb(EDGE)).flex().items_center().justify_center().cursor_pointer()
                            .child(div().invisible().group_hover("moment", |tick| tick.visible()).child(icon("check", 14., SAGE)))
                            .hover(|button| button.border_color(rgb(SAGE)).bg(rgba(0x7fb48e33)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.act(&id, &Act::Toggle, window, cx);
                            })),
                    ),
            )
    }
}

/// The quieter side: money and what is coming this week, as plain lists.
fn week(today: &Today, now: i64, zone: &TimeZone) -> impl IntoElement {
    let title = |name: &'static str| div().mb_2().font_weight(FontWeight::SEMIBOLD).text_color(rgb(SOFT)).child(name);
    let line = |name: String, note: String| {
        div().flex().items_baseline().gap_3().py(px(5.)).child(div().flex_1().min_w_0().truncate().child(name)).child(div().flex_none().text_size(px(13.)).text_color(rgb(ASH)).child(note))
    };
    let block = || div().flex().flex_col().pt_5().border_t_1().border_color(rgb(LINE));
    let name = |record: &Record, field| text(record, field).to_owned();
    div().flex().flex_col().gap_5().pt(px(6.))
        .child(
            div().flex().flex_col()
                .child(div().text_color(rgb(ASH)).child("Spent today"))
                .child(div().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(34.)).line_height(px(42.)).text_color(rgb(BRIGHT)).child(rupees(today.spent_today)))
                .child(div().text_size(px(13.)).text_color(rgb(ASH)).child(format!("{} this month", rupees(today.spent_month)))),
        )
        .when(!today.bills.is_empty(), |side| side.child(block().child(title("Bills")).children(today.bills.iter().map(|bill| {
            let amount = bill.get("amount").and_then(|amount| amount.as_f64()).map(|amount| format!("{}, ", rupees(amount)));
            line(name(bill, "title"), format!("{}{}", amount.unwrap_or_default(), day(number(bill, "due").unwrap_or(now), zone)))
        }))))
        .when(!today.dates.is_empty(), |side| side.child(block().child(title("Coming up")).children(today.dates.iter().map(|(_, date)| {
            line(name(date, "title"), day(date_occurrence(date, now, zone), zone))
        }))))
        .when(!today.meds.is_empty(), |side| side.child(block().child(title("Medicines")).children(today.meds.iter().map(|med| {
            let times = med.get("times").and_then(|times| times.as_array()).map(|times| times.iter().filter_map(|time| time.as_str()).map(short_time).collect::<Vec<_>>().join(", "));
            line(name(med, "name"), times.unwrap_or_default())
        }))))
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn indian_money_and_time_left() {
        assert_eq!([20., 799., 14000., 186000., 12345678.].map(rupees), ["₹20", "₹799", "₹14,000", "₹1,86,000", "₹1,23,45,678"]);
        assert_eq!([30_000, 300_000, 5_400_000, 7_200_000].map(until), ["now", "in 5 min", "in 1 h 30 min", "in 2 h"]);
    }
}
