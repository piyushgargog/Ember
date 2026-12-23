//! The ring plan: what a locked laptop rings, from made-up records.
use ember_core::{
    Record,
    reminders::Action,
    ring::{self, Due, Plan, State},
};
use jiff::{civil::DateTime, tz::TimeZone};
use serde_json::{Value, json};
use zeroize::Zeroizing;

const MIN: i64 = 60_000;
const HOUR: i64 = 60 * MIN;
const DAY: i64 = 24 * HOUR;

fn zone(name: &str) -> TimeZone {
    TimeZone::get(name).unwrap()
}

fn ist() -> TimeZone {
    zone("Asia/Kolkata")
}

fn ms(text: &str, zone: &TimeZone) -> i64 {
    let when: DateTime = text.parse().unwrap();
    when.to_zoned_datetime(zone.clone())
        .unwrap()
        .timestamp()
        .as_millisecond()
}

fn key() -> ember_vault::DataKey {
    Zeroizing::new([9; 32])
}

fn record(value: Value) -> Record {
    value.as_object().unwrap().clone()
}

fn task(id: &str, due: i64) -> Record {
    record(json!({
        "id": id, "type": "task", "title": "Secret title", "due": due, "remind": true,
        "repeat": "none", "priority": "normal", "done": false, "createdAt": 0, "updatedAt": 0,
    }))
}

fn water(created: i64) -> Record {
    record(json!({
        "id": "water-record", "type": "task", "title": "Paani", "repeat": "none", "done": false,
        "every": { "minutes": 60, "from": "09:00", "to": "21:00" }, "createdAt": created,
    }))
}

fn plan(records: &[Record], now: i64) -> Plan {
    ring::plan(records, &key(), now, &ist())
}

/// Rings what is due and remembers it.
fn tick(plan: &Plan, now: i64, state: &mut State) -> Due {
    let due = ring::due(plan, now, state);
    state.rang(&due);
    due
}

/// Every time something rings when the app wakes exactly when asked to, up to `end`.
fn run(plan: &Plan, mut now: i64, end: i64, state: &mut State) -> Vec<(i64, usize)> {
    let mut rang = Vec::new();
    while now <= end {
        let due = tick(plan, now, state);
        if !due.ring.is_empty() {
            rang.push((now, due.ring.len()));
        }
        match due.next {
            Some(next) => {
                assert!(next > now, "the next wake must be later");
                now = next;
            }
            None => break,
        }
    }
    rang
}

#[test]
fn an_unanswered_reminder_rings_eight_times() {
    let due = ms("2026-12-23T15:00", &ist());
    let plan = plan(&[task("a", due)], due - HOUR);
    let rang = run(&plan, due - HOUR, due + DAY, &mut State::default());
    let want: Vec<_> = (0..8).map(|k| (due + k * 15 * MIN, 1)).collect();
    assert_eq!(rang, want);
}

#[test]
fn the_plan_holds_nothing_from_the_records() {
    let now = ms("2026-12-23T08:00", &ist());
    let bill = record(json!({
        "id": "bill-record", "type": "bill", "title": "Secret title", "amount": 4321, "due": now + DAY,
        "repeat": "monthly", "remindDaysBefore": 0, "history": [],
    }));
    let records = [bill, water(0), task("task-record", now + HOUR)];
    let made = plan(&records, now);
    let text = serde_json::to_string(&made).unwrap();
    for private in [
        "Secret", "Paani", "record", "4321", "task:", "bill", "water",
    ] {
        assert!(!text.contains(private), "{private} is in the plan");
    }
    assert_eq!(serde_json::from_str::<Plan>(&text).unwrap(), made);
    assert!(made.rings.iter().all(|ring| ring.key.len() == 24));
    // Another vault's key gives other names for the same reminders.
    let other = ring::plan(&records, &Zeroizing::new([1; 32]), now, &ist());
    assert_ne!(other.rings[0].key, made.rings[0].key);
    // And the same key gives the same names again.
    assert_eq!(plan(&records, now), made);
}

#[test]
fn after_sleep_missed_things_ring_once_and_together() {
    let start = ms("2026-12-23T08:00", &ist());
    let records = [
        task("a", start + HOUR),
        task("b", start + 2 * HOUR),
        task("old", start - 2 * DAY),
        water(0),
    ];
    let made = plan(&records, start);
    let mut state = State::default();
    let wake = ms("2026-12-23T18:30", &ist());
    let due = tick(&made, wake, &mut state);
    // Both tasks, and only the current water ping out of the nine that passed.
    assert_eq!(due.ring.len(), 3);
    assert_eq!(due.ring.iter().filter(|r| r.every.is_some()).count(), 1);
    assert!(tick(&made, wake, &mut state).ring.is_empty());
    assert_eq!(due.next, Some(ms("2026-12-23T19:00", &ist())));
}

#[test]
fn waking_within_the_repeats_carries_on_with_them() {
    let due = ms("2026-12-23T15:00", &ist());
    let made = plan(&[task("a", due)], due - HOUR);
    let mut state = State::default();
    let first = tick(&made, due + 40 * MIN, &mut state);
    assert_eq!(first.ring.len(), 1);
    assert_eq!(first.next, Some(due + 45 * MIN));
}

#[test]
fn more_than_a_day_late_stays_quiet() {
    let due = ms("2026-12-23T15:00", &ist());
    let made = plan(&[task("a", due)], due - HOUR);
    assert_eq!(
        ring::due(&made, due + DAY - MIN, &State::default())
            .ring
            .len(),
        1
    );
    assert!(
        ring::due(&made, due + DAY, &State::default())
            .ring
            .is_empty()
    );
}

#[test]
fn a_clock_moved_back_does_not_ring_again() {
    let due = ms("2026-12-23T15:00", &ist());
    let made = plan(&[task("a", due)], due - HOUR);
    let mut state = State::default();
    assert_eq!(tick(&made, due + 31 * MIN, &mut state).ring.len(), 1);
    for back in [due + 16 * MIN, due, due - 30 * MIN, due - DAY] {
        let again = tick(&made, back, &mut state);
        assert!(again.ring.is_empty());
        assert_eq!(again.next, Some(due + 45 * MIN));
    }
    assert_eq!(tick(&made, due + 45 * MIN, &mut state).ring.len(), 1);
}

#[test]
fn answered_and_snoozed_reminders() {
    let at = ms("2026-12-23T15:00", &ist());
    let made = plan(&[task("a", at), water(0)], at - HOUR);
    let task_ring = made
        .rings
        .iter()
        .find(|r| r.every.is_none())
        .unwrap()
        .clone();
    let ping = made
        .rings
        .iter()
        .find(|r| r.every.is_some())
        .unwrap()
        .clone();

    let mut state = State::default();
    state.silence(&task_ring.key);
    state.silence(ping.series.as_ref().unwrap());
    assert!(run(&made, at - HOUR, at + DAY, &mut state).is_empty());

    let mut state = State::default();
    state.silence(ping.series.as_ref().unwrap());
    tick(&made, at, &mut state);
    state.snooze(&task_ring.key, at + 20 * MIN);
    let rang = run(&made, at + MIN, at + DAY, &mut state);
    assert_eq!(rang, [(at + 20 * MIN, 1)]);
    state.applied(&task_ring.key);
    assert!(state.snoozed.is_empty());
}

#[test]
fn a_snooze_saved_while_unlocked_rings_again_from_its_new_time() {
    let at = ms("2026-12-23T15:00", &ist());
    let mut record = task("a", at);
    let before = plan(std::slice::from_ref(&record), at - HOUR);
    let mut state = State::default();
    tick(&before, at, &mut state);
    record.insert("snoozedUntil".into(), (at + HOUR).into());
    let after = plan(&[record], at + MIN);
    assert_eq!(after.rings[0].key, before.rings[0].key);
    state.prune(&after);
    let rang = run(&after, at + MIN, at + DAY, &mut state);
    assert_eq!(rang.len(), 8);
    assert_eq!(rang[0].0, at + HOUR);
}

#[test]
fn a_key_leads_back_to_its_alert_after_unlock() {
    let now = ms("2026-12-23T08:00", &ist());
    let records = [task("a", now + HOUR), water(0)];
    let made = plan(&records, now);
    let ping = made.rings.iter().find(|r| r.every.is_some()).unwrap();
    let alert = ring::alert_for(&records, &key(), &ping.key, made.made, &ist()).unwrap();
    assert_eq!((alert.rec_id.as_str(), alert.at), ("water-record", ping.at));
    assert!(ring::alert_for(&records, &key(), "no such key", made.made, &ist()).is_none());
    // Acting on it is the same as acting on the alert in the open app.
    let outcome = ember_core::reminders::outcome(&records[1], &alert, Action::Done, now, &ist());
    assert!(matches!(outcome, ember_core::reminders::Outcome::Save(_)));
}

#[test]
fn daylight_saving_changes() {
    let new_york = zone("America/New_York");
    let medicine = |times: Value| {
        record(
            json!({ "id": "m", "type": "med", "name": "x", "times": times, "active": true,
            "taken": {}, "createdAt": 0 }),
        )
    };
    // 02:30 does not exist on 14 March 2027: it rings at 03:30, once, and the next day at 02:30 again.
    let now = ms("2027-03-14T00:00", &new_york);
    let made = ring::plan(&[medicine(json!(["02:30"]))], &key(), now, &new_york);
    let times: Vec<i64> = made.rings.iter().map(|r| r.at).collect();
    assert!(times.contains(&ms("2027-03-14T03:30", &new_york)));
    assert!(times.contains(&ms("2027-03-15T02:30", &new_york)));
    // The repeats are 15 real minutes apart across the jump.
    let now = ms("2027-03-14T01:00", &new_york);
    let at = ms("2027-03-14T01:30", &new_york);
    let made = ring::plan(&[task("a", at)], &key(), now, &new_york);
    let rang = run(&made, now, at + 3 * HOUR, &mut State::default());
    let want: Vec<_> = (0..8).map(|k| (at + k * 15 * MIN, 1)).collect();
    assert_eq!(rang, want);
    // In autumn 01:30 happens twice; it rings the first time only.
    let now = ms("2026-11-01T00:00", &new_york);
    let made = ring::plan(&[medicine(json!(["01:30"]))], &key(), now, &new_york);
    let day = made
        .rings
        .iter()
        .filter(|r| r.at >= now && r.at < now + 12 * HOUR)
        .count();
    assert_eq!(day, 1);
}

#[test]
fn an_empty_plan_and_an_old_one() {
    let now = ms("2026-12-23T08:00", &ist());
    let empty = plan(&[], now);
    assert!(empty.rings.is_empty());
    let due = ring::due(&empty, now, &State::default());
    assert_eq!((due.next, due.expired), (Some(now + 10 * DAY), false));
    let due = ring::due(&empty, now + 11 * DAY, &State::default());
    assert_eq!(
        due,
        Due {
            ring: Vec::new(),
            next: None,
            expired: true
        }
    );
    let made = plan(&[task("a", now + HOUR), water(0)], now);
    let late = ring::due(&made, now + 30 * DAY, &State::default());
    assert!(late.ring.is_empty() && late.expired && late.next.is_none());
    assert_eq!(
        ring::due(&Plan::default(), now, &State::default()).next,
        None
    );
}

#[test]
fn a_frequent_series_ends_the_plan_early() {
    let now = ms("2026-12-23T08:00", &ist());
    let mut often = water(0);
    often["every"] = json!({ "minutes": 15, "from": "00:00", "to": "24:00" });
    let made = plan(&[often], now);
    // 150 pings of 15 minutes, none of them spent on the day before.
    assert!(made.until > now + 36 * HOUR && made.until < now + 2 * DAY);
    assert_eq!(made.until, made.rings.last().unwrap().at);
}

#[test]
fn ten_days_ahead_and_state_survives_saving() {
    let now = ms("2026-12-23T08:00", &ist());
    let made = plan(
        &[task("in", now + 9 * DAY), task("out", now + 11 * DAY)],
        now,
    );
    assert_eq!(made.rings.len(), 1);
    let mut state = State::default();
    tick(&made, now + 9 * DAY, &mut state);
    let text = serde_json::to_string(&state).unwrap();
    assert_eq!(serde_json::from_str::<State>(&text).unwrap(), state);
    state.prune(&Plan::default());
    assert_eq!(state, State::default());
}
