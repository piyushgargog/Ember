//! What the Today screen shows (`facts` in `app/src/ai/assistant.ts`) and marking a task done (`app/src/lib/actions.ts`).
use std::sync::Arc;

use jiff::{
    Span, Timestamp, ZonedDateTime,
    civil::{Date, DateTime},
    tz::TimeZone,
};
use serde_json::Value;

use crate::{Error, Record, Result, Vault, now_ms};

const DAY: i64 = 86_400_000;

type Entry = Arc<Record>;

#[derive(Default)]
pub struct Today {
    /// Tasks from earlier days that are not done, oldest first.
    pub overdue: Vec<Entry>,
    /// Today's open tasks with a time, in order.
    pub tasks: Vec<Entry>,
    /// The next timed task from now on, today or later.
    pub next: Option<Entry>,
    pub bills: Vec<Entry>,
    /// Important dates in the coming week, with the day each one falls on.
    pub dates: Vec<(i64, Entry)>,
    pub meds: Vec<Entry>,
    pub spent_today: f64,
    pub spent_month: f64,
    pub open_tasks: usize,
}

pub fn number(record: &Record, field: &str) -> Option<i64> {
    record.get(field).and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_f64().map(|value| value as i64))
    })
}

pub fn text<'a>(record: &'a Record, field: &str) -> &'a str {
    record
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
}

fn is(record: &Record, field: &str) -> bool {
    record.get(field) == Some(&Value::Bool(true))
}

pub fn local(ms: i64, zone: &TimeZone) -> ZonedDateTime {
    Timestamp::from_millisecond(ms)
        .unwrap_or_default()
        .to_zoned_datetime(zone.clone())
}

fn at(when: DateTime, zone: &TimeZone) -> Option<i64> {
    Some(
        zone.to_ambiguous_zoned_datetime(when)
            .compatible()
            .ok()?
            .timestamp()
            .as_millisecond(),
    )
}

/// Midnight at the start of the local day that `ms` falls in.
pub fn day_start(ms: i64, zone: &TimeZone) -> i64 {
    at(local(ms, zone).date().to_datetime(Default::default()), zone).unwrap_or(ms)
}

/// The next yearly occurrence (or the date itself) of an important date, at midnight.
pub fn date_occurrence(record: &Record, now: i64, zone: &TimeZone) -> i64 {
    let date = local(number(record, "date").unwrap_or(0), zone).date();
    let midnight = |date: Date| at(date.to_datetime(Default::default()), zone).unwrap_or(now);
    if !is(record, "yearly") {
        return midnight(date);
    }
    let today = local(now, zone).date();
    // 29 February falls on 1 March in other years, as in the web app.
    let in_year = |year: i16| {
        Date::new(year, date.month(), date.day())
            .or_else(|_| Date::new(year, 3, 1))
            .unwrap_or(today)
    };
    let this_year = in_year(today.year());
    midnight(if this_year < today {
        in_year(today.year() + 1)
    } else {
        this_year
    })
}

impl Today {
    pub fn of(vault: &Vault, now: i64, zone: &TimeZone) -> Result<Self> {
        let start = day_start(now, zone);
        let end = at(
            local(now, zone)
                .date()
                .tomorrow()
                .unwrap_or_default()
                .to_datetime(Default::default()),
            zone,
        )
        .unwrap_or(start + DAY);
        let month = at(
            local(now, zone)
                .date()
                .first_of_month()
                .to_datetime(Default::default()),
            zone,
        )
        .unwrap_or(start);
        let week = now + 7 * DAY;
        let mut today = Self::default();
        let live = vault.records()?.values().filter(|record| {
            number(record, "deletedAt").unwrap_or(0) == 0 && !is(record, "secret")
        });
        for record in live {
            let due = number(record, "due").filter(|due| *due != 0);
            match text(record, "type") {
                "task" if !is(record, "done") => {
                    today.open_tasks += 1;
                    let Some(due) = due else { continue };
                    if due < start {
                        today.overdue.push(record.clone());
                    } else if due < end {
                        today.tasks.push(record.clone());
                    }
                    let sooner = |next: &Entry| number(next, "due").is_none_or(|have| due < have);
                    if due >= now && today.next.as_ref().is_none_or(sooner) {
                        today.next = Some(record.clone());
                    }
                }
                "bill"
                    if number(record, "remindDaysBefore").unwrap_or(0) >= 0
                        && due.is_some_and(|due| due < week) =>
                {
                    today.bills.push(record.clone());
                }
                "date" => {
                    let day = date_occurrence(record, now, zone);
                    if day < week {
                        today.dates.push((day, record.clone()));
                    }
                }
                "med" if is(record, "active") => today.meds.push(record.clone()),
                "expense" if text(record, "kind") == "spent" => {
                    let when = number(record, "at").unwrap_or(0);
                    let amount = record.get("amount").and_then(Value::as_f64).unwrap_or(0.0);
                    if when >= month {
                        today.spent_month += amount;
                    }
                    if when >= start {
                        today.spent_today += amount;
                    }
                }
                _ => {}
            }
        }
        for list in [&mut today.overdue, &mut today.tasks, &mut today.bills] {
            list.sort_by_key(|record| number(record, "due"));
        }
        today.dates.sort_by_key(|(day, _)| *day);
        Ok(today)
    }
}

/// The next time a repeating record is due after `after`. Steps from the first date each time, so "the 31st" stays the
/// 31st (or the month's last day) instead of drifting.
pub fn next_occurrence(
    ms: i64,
    repeat: &str,
    after: i64,
    anchor_day: Option<i64>,
    zone: &TimeZone,
) -> i64 {
    let base = local(ms, zone).datetime();
    let now = local(after, zone).datetime();
    let clock = jiff::civil::time(base.hour(), base.minute(), 0, 0);
    let months_between = (i64::from(now.year()) - i64::from(base.year())) * 12
        + i64::from(now.month())
        - i64::from(base.month());
    let (first, step) = match repeat {
        "daily" => ((after - ms) / DAY, 1),
        "weekly" => ((after - ms) / (7 * DAY), 7),
        "monthly" => (months_between, 1),
        "yearly" => (i64::from(now.year()) - i64::from(base.year()), 12),
        _ => return ms,
    };
    let nth = |n: i64| -> Option<i64> {
        let date = if matches!(repeat, "daily" | "weekly") {
            base.date()
                .checked_add(Span::new().try_days(n * step).ok()?)
                .ok()?
        } else {
            let month = base
                .date()
                .first_of_month()
                .checked_add(Span::new().try_months(n * step).ok()?)
                .ok()?;
            let day = anchor_day
                .unwrap_or(i64::from(base.day()))
                .clamp(1, i64::from(month.days_in_month()));
            Date::new(month.year(), month.month(), day as i8).ok()?
        };
        at(date.to_datetime(clock), zone)
    };
    // One step short of the jump, for clock changes and month lengths.
    ((first - 1).max(1)..)
        .map_while(nth)
        .find(|when| *when > after)
        .unwrap_or(ms)
}

impl Vault {
    /// Marks a task done, or moves a repeating one to its next time.
    pub fn complete_task(&mut self, id: &str, zone: &TimeZone) -> Result<()> {
        self.complete_task_at(id, now_ms(), zone)
    }

    /// `complete_task` as of `now`.
    pub fn complete_task_at(&mut self, id: &str, now: i64, zone: &TimeZone) -> Result<()> {
        let record = self
            .records()?
            .get(id)
            .filter(|record| text(record, "type") == "task");
        let mut task = (**record.ok_or_else(|| Error::invalid("This task is gone"))?).clone();
        let repeat = Some(text(&task, "repeat").to_owned())
            .filter(|repeat| !repeat.is_empty() && repeat != "none");
        match (repeat, number(&task, "due").filter(|due| *due != 0)) {
            (Some(repeat), Some(due)) => {
                let anchor =
                    number(&task, "anchorDay").unwrap_or_else(|| i64::from(local(due, zone).day()));
                task.insert("anchorDay".into(), anchor.into());
                task.insert(
                    "due".into(),
                    next_occurrence(due, &repeat, now, Some(anchor), zone).into(),
                );
            }
            _ => {
                task.insert("done".into(), true.into());
                task.insert("doneAt".into(), now.into());
            }
        }
        task.shift_remove("snoozedUntil");
        self.save(task).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeats_keep_their_day() {
        let zone = TimeZone::get("Asia/Kolkata").unwrap();
        let ms = |text: &str| {
            text.parse::<DateTime>()
                .unwrap()
                .to_zoned_datetime(zone.clone())
                .unwrap()
                .timestamp()
                .as_millisecond()
        };
        let next = |from: &str, repeat, after: &str, anchor| {
            local(
                next_occurrence(ms(from), repeat, ms(after), anchor, &zone),
                &zone,
            )
            .datetime()
            .to_string()
        };
        assert_eq!(
            next("2026-01-31T09:30", "monthly", "2026-01-31T10:00", Some(31)),
            "2026-02-28T09:30:00"
        );
        assert_eq!(
            next("2026-02-28T09:30", "monthly", "2026-02-28T10:00", Some(31)),
            "2026-03-31T09:30:00"
        );
        assert_eq!(
            next("2026-12-20T07:00", "daily", "2026-12-23T14:00", None),
            "2026-12-24T07:00:00"
        );
        assert_eq!(
            next("2026-12-24T07:00", "daily", "2026-12-23T14:00", None),
            "2026-12-25T07:00:00"
        );
        assert_eq!(
            next("2026-12-01T07:00", "weekly", "2026-12-23T14:00", None),
            "2026-12-29T07:00:00"
        );
        assert_eq!(
            next("2024-02-29T07:00", "yearly", "2026-12-23T14:00", Some(29)),
            "2027-02-28T07:00:00"
        );
        assert_eq!(
            next("1970-01-01T07:00", "daily", "2026-12-23T14:00", None),
            "2026-12-24T07:00:00"
        );
    }

    #[test]
    fn birthdays_come_round() {
        let zone = TimeZone::get("Asia/Kolkata").unwrap();
        let ms = |text: &str| {
            text.parse::<DateTime>()
                .unwrap()
                .to_zoned_datetime(zone.clone())
                .unwrap()
                .timestamp()
                .as_millisecond()
        };
        let record = |date: &str| {
            Record::from_iter([
                ("date".into(), ms(date).into()),
                ("yearly".into(), true.into()),
            ])
        };
        let now = ms("2026-12-23T14:00");
        assert_eq!(
            date_occurrence(&record("1990-12-23T00:00"), now, &zone),
            ms("2026-12-23T00:00")
        );
        assert_eq!(
            date_occurrence(&record("1990-01-02T00:00"), now, &zone),
            ms("2027-01-02T00:00")
        );
        assert_eq!(
            date_occurrence(&record("2000-02-29T00:00"), now, &zone),
            ms("2027-03-01T00:00")
        );
    }
}
