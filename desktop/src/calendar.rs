//! Calendar: one month, and what the chosen day holds.
use std::sync::Arc;

use ember_core::{
    Record,
    agenda::{AgendaKind, month_agenda},
    now_ms,
    today::{local, text},
};
use gpui_kit::{prelude::FluentBuilder as _, *};
use jiff::{ToSpan as _, civil::Date, tz::TimeZone};

use crate::{Ember, theme::*, ui::*};

const BILL: u32 = 0x7fa7c9;
const DATE: u32 = 0xd98fb0;

fn look(kind: AgendaKind) -> (u32, &'static str) {
    match kind {
        AgendaKind::Task => (EMBER, "Task"),
        AgendaKind::Bill => (BILL, "Bill"),
        AgendaKind::Date => (DATE, "Date"),
        AgendaKind::Expiry => (GLOW, "Renewal"),
        AgendaKind::Udhaar => (SAGE, "Lent or borrowed"),
    }
}

impl Ember {
    fn move_month(&mut self, by: i32, cx: &mut Context<Self>) {
        let today = local(now_ms(), &TimeZone::system()).date();
        self.day = if by == 0 { today } else { self.day.first_of_month().checked_add(by.months()).unwrap_or(today) };
        if by != 0 && (self.day.year(), self.day.month()) == (today.year(), today.month()) {
            self.day = today;
        }
        cx.notify();
    }

    pub(crate) fn calendar_page(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let today = local(now, &zone).date();
        let chosen = self.day;
        let records: Vec<Arc<Record>> = self.with(|vault| vault.records().map(|records| records.values().cloned().collect())).unwrap_or_default();
        let agenda = month_agenda(records.iter().map(|record| &**record), chosen.year(), chosen.month(), &zone);
        let first = chosen.first_of_month();
        let blank = i32::from(first.weekday().to_sunday_zero_offset());
        let days = i32::from(first.days_in_month());
        let weeks = (blank + days + 6) / 7;
        let step = |id: &'static str, symbol, by| quiet(id, Some(symbol), "").on_click(cx.listener(move |this, _, _, cx| this.move_month(by, cx)));
        let controls = div().mt_1().flex().gap_2().child(step("month-back", "left", -1))
            .child(quiet("month-now", None, "Today").on_click(cx.listener(|this, _, _, cx| this.move_month(0, cx))))
            .child(step("month-on", "right", 1));

        let cell = |n: i32| -> AnyElement {
            let Some(date) = i8::try_from(n).ok().filter(|n| *n >= 1 && i32::from(*n) <= days).and_then(|n| Date::new(first.year(), first.month(), n).ok()) else {
                return div().flex_1().into_any_element();
            };
            let mut kinds: Vec<u32> = Vec::new();
            for item in agenda.get(&date.day()).into_iter().flatten().filter(|item| !item.done) {
                let color = look(item.kind).0;
                if !kinds.contains(&color) {
                    kinds.push(color);
                }
            }
            let on = date == chosen;
            div().id(("day", n as usize)).flex_1().h(px(46.)).rounded(px(10.)).cursor_pointer().flex().flex_col().items_center().justify_center().gap(px(3.))
                .when(on, |cell| cell.bg(rgb(TEXT)).text_color(rgb(COAL)).font_weight(FontWeight::SEMIBOLD))
                .when(!on, |cell| cell.hover(|cell| cell.bg(rgb(SURFACE))))
                .when(!on && date == today, |cell| cell.text_color(rgb(GLOW)).font_weight(FontWeight::SEMIBOLD))
                .child(n.to_string())
                .child(div().h(px(5.)).flex().gap(px(3.)).children(kinds.iter().take(4).map(|color| div().size(px(5.)).rounded_full().bg(rgb(*color)))))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.day = date;
                    cx.notify();
                }))
                .into_any_element()
        };
        let grid = div().flex_none().max_w(px(560.)).flex().flex_col().gap(px(2.))
            .child(div().flex().children(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(|name| div().flex_1().flex().justify_center().pb_1().text_size(px(12.)).text_color(rgb(DIM)).child(name))))
            .children((0..weeks).map(|week| div().flex().gap(px(2.)).children((0..7).map(|n| cell(week * 7 + n - blank + 1)))));

        let mut lines: Vec<Line> = agenda.get(&chosen.day()).into_iter().flatten().map(|item| {
            let (color, name) = look(item.kind);
            let timed = matches!(item.kind, AgendaKind::Task | AgendaKind::Bill);
            Line {
                id: text(item.record, "id").to_owned(),
                title: item.label.clone().into(),
                note: if timed { format!("{name}, {}", clock(item.at, &zone)) } else { name.to_owned() }.into(),
                lead: Lead::Dot(color),
                struck: item.done,
                ..Line::default()
            }
        }).collect();
        let meds: Vec<String> = self.all("med").iter().filter(|med| flag(med, "active")).map(|med| text(med, "name").to_owned()).collect();
        if !meds.is_empty() {
            lines.push(Line { id: "meds".into(), title: "Daily medicines".into(), note: meds.join(", ").into(), lead: Lead::Dot(DIM), fixed: true, ..Line::default() });
        }
        self.page("Calendar", first.strftime("%B %Y").to_string(), controls)
            .child(grid)
            .child(div().flex_none().mt_5().mb_1().font_weight(FontWeight::SEMIBOLD).text_color(rgb(SOFT)).child(chosen.strftime("%A, %-d %B").to_string()))
            .map(|page| if lines.is_empty() { page.child(empty("Nothing on this day.")) } else { page.child(self.lines("agenda", lines, cx)) })
    }
}
