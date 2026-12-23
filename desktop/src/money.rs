//! Money: this month, what is lent and borrowed, and bills.
use std::collections::HashMap;

use ember_core::{
    Record,
    format::money,
    now_ms,
    today::{local, number, text},
    udhaar::{balances, is_udhaar, remaining},
};
use gpui_kit::{component::input::Input, prelude::FluentBuilder as _, *};
use jiff::{ToSpan as _, tz::TimeZone};
use serde_json::{Value, json};

use crate::{Ember, theme::*, ui::*};

#[derive(Clone, Copy, PartialEq, Default)]
pub enum MoneyTab {
    #[default]
    Month,
    Udhaar,
    Bills,
}

/// A repayment being typed: who, whether they owe you, the open amount and the entries it is for.
#[derive(Clone)]
pub struct Repaying {
    pub person: String,
    pub owed: bool,
    pub open: f64,
    pub ids: Vec<String>,
}

#[derive(Default, Debug, PartialEq)]
pub struct Month {
    pub spent: f64,
    pub income: f64,
    /// Spent in the same number of days of last month, so the comparison is fair in the middle of a month.
    pub before: f64,
    pub categories: Vec<(String, f64)>,
}

/// The first moment of the month `ms` is in, and of the month before.
fn months(ms: i64, zone: &TimeZone) -> (i64, i64) {
    let first = local(ms, zone).date().first_of_month();
    let start = |date: jiff::civil::Date| date.to_zoned_datetime(zone.clone()).map_or(ms, |at| at.timestamp().as_millisecond());
    (start(first), first.checked_sub(1.month()).map_or(ms, start))
}

pub fn month<'a>(entries: impl IntoIterator<Item = &'a Record>, now: i64, zone: &TimeZone) -> Month {
    let (start, previous) = months(now, zone);
    let same_day = (previous + (now - start)).min(start);
    let (mut out, mut by_category) = (Month::default(), HashMap::<String, f64>::new());
    for entry in entries {
        let (at, value) = (time_of(entry, "at"), amount(entry, "amount"));
        match text(entry, "kind") {
            "spent" if at >= start => {
                out.spent += value;
                *by_category.entry(text(entry, "category").to_owned()).or_default() += value;
            }
            "spent" if (previous..same_day).contains(&at) => out.before += value,
            "income" if at >= start => out.income += value,
            _ => {}
        }
    }
    out.categories = by_category.into_iter().collect();
    out.categories.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    out
}

fn entry_line(entry: &Record, zone: &TimeZone) -> Line {
    let kind = text(entry, "kind");
    let settled = flag(entry, "settled");
    let sign = match kind {
        "income" => "+",
        "lent" => "→ ",
        "borrowed" => "← ",
        _ => "−",
    };
    let mut about = vec![ember_core::parse::category_name(text(entry, "category")).to_owned(), day(time_of(entry, "at"), zone)];
    match text(entry, "source") {
        "sms" => about.push("from SMS".into()),
        "mail" => about.push("from email".into()),
        _ => {}
    }
    if is_udhaar(entry) && !settled && count(entry, "repaid") > 0 {
        about.push(format!("{} left", money(remaining(entry))));
    }
    if settled {
        about.push("settled".into());
    }
    about.retain(|part| !part.is_empty());
    Line {
        note: about.join(", ").into(),
        value: format!("{sign}{}", money(amount(entry, "amount"))).into(),
        value_color: (kind == "income").then_some(SAGE),
        faded: settled,
        ..Line::of(entry)
    }
}

fn big(name: &'static str, value: f64, color: u32) -> Div {
    div().flex().flex_col()
        .child(div().text_color(rgb(ASH)).child(name))
        .child(div().font_family(DISPLAY).font_weight(FontWeight::BOLD).text_size(px(30.)).line_height(px(38.)).text_color(rgb(color)).child(money(value)))
}

fn block() -> Div {
    div().flex().flex_col().pt_5().border_t_1().border_color(rgb(LINE))
}

fn bar(share: f64, color: u32) -> Div {
    div().h(px(6.)).rounded_full().bg(rgb(LINE)).child(div().h_full().rounded_full().bg(rgb(color)).w(relative(share.clamp(0., 1.) as f32)))
}

impl Ember {
    pub(crate) fn money_page(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let mut form = None;
        let (lines, nothing, add) = match self.money_tab {
            MoneyTab::Month => {
                let start = months(now, &zone).0;
                let mut list = self.all("expense");
                list.retain(|entry| time_of(entry, "at") >= start && matches!(text(entry, "kind"), "spent" | "income"));
                list.sort_by_key(|entry| -time_of(entry, "at"));
                (list.iter().map(|entry| entry_line(entry, &zone)).collect::<Vec<_>>(), "No entries this month. Type “250 chai” in the bar below.", ("expense", "New entry"))
            }
            MoneyTab::Udhaar => {
                let all = self.all("expense");
                let people = balances(all.iter().map(|entry| &**entry));
                let mut lines = Vec::new();
                if !people.is_empty() {
                    lines.push(Line::group("Who owes whom"));
                }
                for person in &people {
                    let owed = person.owes_you >= person.you_owe;
                    let mut note = if owed { format!("Owes you {}", money(person.owes_you)) } else { format!("You owe {}", money(person.you_owe)) };
                    if person.owes_you > 0. && person.you_owe > 0. {
                        note += &format!(", and you owe {}", money(person.owes_you.min(person.you_owe)));
                    }
                    lines.push(Line { id: format!("person/{}", person.person), title: person.person.clone().into(), note: note.into(), fixed: true, ..Line::default() }.act(Act::Repay, None, if owed { "Got money back" } else { "Paid back" }));
                }
                let mut entries: Vec<_> = all.iter().filter(|entry| is_udhaar(entry)).collect();
                entries.sort_by_key(|entry| (flag(entry, "settled"), -time_of(entry, "at")));
                if !entries.is_empty() {
                    lines.push(Line::group("All entries"));
                    lines.extend(entries.iter().map(|entry| entry_line(entry, &zone)));
                }
                form = self.repaying.as_ref().map(|repaying| self.repay_form(repaying, cx));
                (lines, "Nothing lent or borrowed. Try “lent Rahul 500”.", ("expense", "New entry"))
            }
            MoneyTab::Bills => {
                let mut bills = self.all("bill");
                bills.sort_by_key(|bill| time_of(bill, "due"));
                let lines = bills.iter().map(|bill| {
                    let due = time_of(bill, "due");
                    // The web app marks a paid one-time bill this way.
                    let paid = number(bill, "remindDaysBefore").is_some_and(|days| days < 0);
                    let repeat = text(bill, "repeat");
                    let mut note = if paid { "Paid".to_owned() } else { format!("Due {}", due_label(due, now, &zone)) };
                    if !repeat.is_empty() && repeat != "none" {
                        note += &format!(", {repeat}");
                    }
                    let line = Line {
                        note: note.into(),
                        note_color: (!paid && due < now + 3 * crate::lists::DAY).then_some(if due < now { KILN } else { GLOW }),
                        value: bill.get("amount").and_then(Value::as_f64).map(money).unwrap_or_default().into(),
                        faded: paid,
                        ..Line::of(bill)
                    };
                    if paid { line } else { line.act(Act::Pay, None, "Paid") }
                }).collect();
                (lines, "No bills yet. Add rent, recharge or insurance and Ember reminds you before the due date.", ("bill", "New bill"))
            }
        };
        self.page("Money", "", self.add_button(add.0, add.1, cx))
            .child(choices("money-tab", &[(MoneyTab::Month, "This month"), (MoneyTab::Udhaar, "Lent and borrowed"), (MoneyTab::Bills, "Bills")], self.money_tab, cx, |this, tab, _, _| {
                this.money_tab = tab;
                this.repaying = None;
            }).flex_none().mb_2())
            .children(form)
            .map(|page| if lines.is_empty() { page.child(empty(nothing)) } else { page.child(self.lines("money", lines, cx)) })
    }

    fn amount_box(&self) -> Div {
        div().flex_1().min_w_0().rounded(px(10.)).bg(rgb(SURFACE)).border_1().border_color(rgb(EDGE)).child(Input::new(&self.amount).appearance(false))
    }

    fn repay_form(&self, repaying: &Repaying, cx: &mut Context<Self>) -> Div {
        div().flex_none().my_3().p_4().rounded(px(14.)).bg(rgb(PANEL)).border_1().border_color(rgb(LINE)).flex().flex_col().gap_3()
            .child(if repaying.owed { format!("How much did {} give back?", repaying.person) } else { format!("How much did you pay back to {}?", repaying.person) })
            .child(
                div().flex().items_center().gap_2().max_w(px(420.)).child(self.amount_box())
                    .child(primary("repay", "Save").on_click(cx.listener(|this, _, window, cx| this.amount_entered(window, cx))))
                    .child(quiet("no-repay", None, "Cancel").h(px(40.)).on_click(cx.listener(|this, _, _, cx| {
                        this.repaying = None;
                        cx.notify();
                    }))),
            )
    }

    pub(crate) fn start_repaying(&mut self, person: &str, window: &mut Window, cx: &mut Context<Self>) {
        let all = self.all("expense");
        let Some(balance) = balances(all.iter().map(|entry| &**entry)).into_iter().find(|balance| balance.person == person) else { return };
        let owed = balance.owes_you >= balance.you_owe;
        let kind = if owed { "lent" } else { "borrowed" };
        let ids = balance.entries.iter().filter(|entry| text(entry, "kind") == kind).map(|entry| text(entry, "id").to_owned()).collect();
        let open = if owed { balance.owes_you } else { balance.you_owe };
        self.repaying = Some(Repaying { person: person.to_owned(), owed, open, ids });
        self.budgeting = false;
        self.ask_amount(open, window, cx);
    }

    fn ask_amount(&mut self, start: f64, window: &mut Window, cx: &mut Context<Self>) {
        self.amount.update(cx, |state, cx| {
            state.set_value(if start > 0. { start.to_string() } else { String::new() }, window, cx);
            state.focus(window, cx);
        });
        cx.notify();
    }

    /// Enter or Save in the amount box, for a repayment or the monthly budget.
    pub(crate) fn amount_entered(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let typed: String = self.amount.read(cx).value().chars().filter(|c| c.is_ascii_digit() || *c == '.').collect();
        let typed = typed.parse::<f64>().unwrap_or(0.);
        if let Some(repaying) = self.repaying.clone() {
            let paid = typed.min(repaying.open);
            if paid <= 0. {
                return self.say("Type an amount.", cx);
            }
            let ids: Vec<&str> = repaying.ids.iter().map(String::as_str).collect();
            match self.with(|vault| vault.with_undo(|vault| vault.repay(&ids, paid, now_ms()))) {
                Ok(undo) => {
                    let left = repaying.open - paid;
                    self.repaying = None;
                    self.saved(if left > 0. { format!("{}: {} left", repaying.person, money(left)) } else { format!("{}: all settled", repaying.person) }, undo);
                }
                Err(error) => self.tell(error.to_string(), cx),
            }
        } else if self.budgeting {
            let budget = typed.round();
            let patch = Record::from_iter([("monthlyBudget".to_owned(), if budget > 0. { json!(budget as i64) } else { Value::Null })]);
            self.budgeting = false;
            self.change_settings(patch, if budget > 0. { format!("Monthly budget set to {}", money(budget)) } else { "Budget removed".into() }, cx);
        }
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// The right side of Money: the month's sums, the budget and where the money went.
    pub(crate) fn money_side(&self, cx: &mut Context<Self>) -> Div {
        let (now, zone) = (now_ms(), TimeZone::system());
        let entries = self.all("expense");
        let month = month(entries.iter().map(|entry| &**entry), now, &zone);
        if self.money_tab == MoneyTab::Udhaar {
            let open = |kind: &str| entries.iter().filter(|entry| text(entry, "kind") == kind).map(|entry| remaining(entry)).sum::<f64>();
            return div().flex().flex_col().gap_5().pt(px(6.)).child(big("Others owe you", open("lent"), BRIGHT)).child(block().child(big("You owe", open("borrowed"), BRIGHT)));
        }
        let more = month.spent - month.before;
        let most = month.categories.first().map_or(1., |(_, value)| *value).max(1.);
        div().flex().flex_col().gap_5().pt(px(6.))
            .child(big("Spent this month", month.spent, BRIGHT).when(month.before > 0. && more != 0., |side| {
                let (word, color) = if more > 0. { ("more", KILN) } else { ("less", SAGE) };
                side.child(div().text_size(px(13.)).text_color(rgb(color)).child(format!("{} {word} than last month so far", money(more.abs()))))
            }))
            .child(self.budget(month.spent, now, &zone, cx))
            .when(month.income > 0., |side| side.child(block().child(big("Income", month.income, SAGE))))
            .when(!month.categories.is_empty(), |side| {
                side.child(block().child(small_title("Where it went")).children(month.categories.iter().map(|(name, value)| {
                    let name = ember_core::parse::category_name(name).to_owned();
                    div().flex().flex_col().gap(px(6.)).py(px(6.))
                        .child(div().flex().gap_3().child(div().flex_1().min_w_0().truncate().child(name.clone())).child(div().flex_none().text_size(px(13.)).text_color(rgb(ASH)).child(money(*value))))
                        .child(bar(value / most, DIM))
                })))
            })
    }

    fn budget(&self, spent: f64, now: i64, zone: &TimeZone, cx: &mut Context<Self>) -> Div {
        if self.budgeting {
            return block().gap_2().child(div().text_color(rgb(ASH)).child("Monthly budget (₹)")).child(self.amount_box().flex_none()).child(
                div().flex().gap_2().child(primary("set-budget", "Save").on_click(cx.listener(|this, _, window, cx| this.amount_entered(window, cx))))
                    .child(quiet("no-budget", None, "Cancel").h(px(40.)).on_click(cx.listener(|this, _, _, cx| {
                        this.budgeting = false;
                        cx.notify();
                    }))),
            );
        }
        let budget = self.with(|vault| vault.settings().ok().and_then(|settings| settings.get("monthlyBudget")?.as_f64())).filter(|budget| *budget > 0.);
        let start = cx.listener(move |this: &mut Self, _: &ClickEvent, window, cx| {
            this.budgeting = true;
            this.repaying = None;
            this.ask_amount(budget.unwrap_or(0.), window, cx);
        });
        let Some(budget) = budget else {
            return div().child(div().flex().child(quiet("budget", None, "Set a monthly budget").on_click(start)));
        };
        let today = local(now, zone);
        let (day, days) = (f64::from(today.day()), f64::from(today.days_in_month()));
        let (used, left) = (spent / budget, budget - spent);
        let color = if used > 1. { KILN } else if used > day / days { EMBER } else { SAGE };
        block().gap_2()
            .child(div().flex().items_baseline().gap_2()
                .child(div().flex_1().text_color(rgb(if left < 0. { KILN } else { SOFT })).child(if left < 0. { format!("{} over budget", money(-left)) } else { format!("{} left of {}", money(left), money(budget)) }))
                .child(div().id("edit-budget").cursor_pointer().text_size(px(13.)).text_color(rgb(DIM)).hover(|word| word.text_color(rgb(BRIGHT))).child("Change").on_click(start)))
            // The mark is where an even pace would be today.
            .child(div().relative().py_1().child(bar(used, color)).child(div().absolute().top_0().left(relative((day / days) as f32)).w(px(2.)).h(px(14.)).rounded_full().bg(rgb(SOFT))))
            .when(left > 0., |side| side.child(div().text_size(px(13.)).text_color(rgb(ASH)).child(format!("About {} a day until the month ends", money((left / (days - day + 1.)).floor())))))
    }
}

#[cfg(test)]
mod tests {
    use core::prelude::v1::test;

    use super::*;

    #[test]
    fn a_month_is_compared_with_the_same_days_before() {
        let zone = TimeZone::get("Asia/Kolkata").unwrap();
        let at = |text: &str| text.parse::<jiff::civil::DateTime>().unwrap().to_zoned_datetime(zone.clone()).unwrap().timestamp().as_millisecond();
        let entry = |kind: &str, amount: f64, category: &str, when: &str| json!({ "kind": kind, "amount": amount, "category": category, "at": at(when) }).as_object().unwrap().clone();
        let entries = [
            entry("spent", 100., "Food", "2026-12-01T00:00"),
            entry("spent", 50., "Travel", "2026-12-20T10:00"),
            entry("spent", 60., "Food", "2026-12-21T10:00"),
            entry("income", 900., "Income", "2026-12-02T10:00"),
            entry("lent", 500., "Udhaar", "2026-12-02T10:00"),
            entry("spent", 70., "Food", "2026-11-10T10:00"),
            entry("spent", 80., "Food", "2026-11-29T10:00"),
        ];
        let month = month(&entries, at("2026-12-23T15:00"), &zone);
        assert_eq!((month.spent, month.income, month.before), (210., 900., 70.));
        assert_eq!(month.categories, [("Food".to_owned(), 160.), ("Travel".to_owned(), 50.)]);
    }
}
