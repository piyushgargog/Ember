//! What to ring while the laptop app sits in the tray, also after the vault has locked and freed the records.
//!
//! While unlocked, `plan` turns the records into times and keyed hashes only, safe to keep on disk unencrypted.
//! `due` then needs nothing but that plan, the clock and what was already rung.
use std::collections::{BTreeMap, BTreeSet};

use ember_vault::DataKey;
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    Record, crypto,
    jsval::DAY,
    reminders::{Alert, MAX_PINGS, NAG_COUNT, NAG_MIN, WINDOW_DAYS, alerts_for},
};

const NAG: i64 = NAG_MIN * 60_000;
const PURPOSE: &str = "ember-ring-plan";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ring {
    pub at: i64,
    pub key: String,
    /// The period of an interval reminder, which rings once and is stale after one period.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<i64>,
    /// The same for all pings of one interval series, so that all of them can be stopped while locked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Plan {
    /// When it was made. `alert_for` needs it.
    pub made: i64,
    /// After this some reminders are no longer planned: ask the user to unlock.
    pub until: i64,
    pub rings: Vec<Ring>,
}

/// What has happened since, kept next to the plan. It holds only the plan's opaque keys.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// Key to the latest of its ring times that has rung.
    pub rung: BTreeMap<String, i64>,
    /// Keys and series answered (Done or Stop).
    pub silenced: BTreeSet<String>,
    /// Keys snoozed while locked, with the time to ring once more.
    pub snoozed: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ringing {
    pub key: String,
    /// The ring time that is being served.
    pub slot: i64,
    pub every: Option<i64>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Due {
    /// Ring these now, as one notification when there are several.
    pub ring: Vec<Ringing>,
    /// When to look again.
    pub next: Option<i64>,
    /// The plan has run out; see `Plan::until`.
    pub expired: bool,
}

fn opaque(key: &DataKey, text: &str) -> String {
    crypto::keyed_id(key, text.as_bytes())
}

/// The alerts a plan made at `made` covers. Interval series start one period back instead of a day, so that
/// pings long past do not use up the ping limit.
fn planned<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    made: i64,
    zone: &TimeZone,
) -> Vec<Alert> {
    let end = made + WINDOW_DAYS * DAY;
    let mut alerts = Vec::new();
    for record in records {
        let minutes = record
            .get("every")
            .and_then(|every| every.get("minutes"))
            .and_then(Value::as_f64);
        let back = minutes.map_or(DAY, |minutes| ((minutes * 60_000.0) as i64).min(DAY));
        alerts.extend(alerts_for([record], made - back, end, zone));
    }
    alerts.sort_by_key(|alert| alert.at);
    alerts
}

/// The next 10 days of reminders, without titles or record content.
pub fn plan<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    vault_key: &DataKey,
    now: i64,
    zone: &TimeZone,
) -> Plan {
    let key = crypto::purpose_key(PURPOSE, vault_key);
    let end = now + WINDOW_DAYS * DAY;
    let alerts = planned(records, now, zone);
    let mut pings: BTreeMap<&str, (usize, i64)> = BTreeMap::new();
    for alert in alerts.iter().filter(|alert| alert.every.is_some()) {
        let series = pings.entry(&alert.rec_id).or_default();
        *series = (series.0 + 1, series.1.max(alert.at));
    }
    // A series cut off at the ping limit ends before the window does.
    let until = pings
        .values()
        .filter(|(count, last)| *count >= MAX_PINGS && *last > now)
        .map(|(_, last)| *last)
        .fold(end, i64::min);
    let rings = alerts
        .iter()
        .filter(|alert| alert.at + alert.every.unwrap_or(DAY) > now)
        .map(|alert| Ring {
            at: alert.at,
            key: opaque(&key, &alert.key),
            every: alert.every,
            series: alert.every.map(|_| opaque(&key, &alert.rec_id)),
        })
        .collect();
    Plan {
        made: now,
        until,
        rings,
    }
}

/// The alert behind a key of the plan made at `made`, for acting on it after the next unlock.
pub fn alert_for<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    vault_key: &DataKey,
    ring_key: &str,
    made: i64,
    zone: &TimeZone,
) -> Option<Alert> {
    let key = crypto::purpose_key(PURPOSE, vault_key);
    planned(records, made, zone)
        .into_iter()
        .find(|alert| opaque(&key, &alert.key) == ring_key)
}

/// What to ring now and when to wake next. A reminder that is not answered rings every 15 minutes, 8 times in
/// all; whatever was missed (asleep, switched off) for less than a day rings once.
pub fn due(plan: &Plan, now: i64, state: &State) -> Due {
    let mut out = Due {
        expired: now >= plan.until,
        next: (plan.until > now).then_some(plan.until),
        ..Due::default()
    };
    let mut wake = |at: i64| out.next = Some(out.next.map_or(at, |next| next.min(at)));
    for ring in &plan.rings {
        let stopped = |key: &String| state.silenced.contains(key);
        if stopped(&ring.key) || ring.series.as_ref().is_some_and(stopped) {
            continue;
        }
        // A snooze taken while locked replaces the repeats until the plan itself has moved past it.
        let snooze = state
            .snoozed
            .get(&ring.key)
            .filter(|until| **until > ring.at);
        let start = snooze.copied().unwrap_or(ring.at);
        let count = if snooze.is_some() || ring.every.is_some() {
            1
        } else {
            NAG_COUNT
        };
        let rung = state.rung.get(&ring.key).copied();
        let mut slots = (0..count).map(|repeat| start + repeat * NAG);
        let passed = slots.clone().take_while(|slot| *slot <= now).last();
        if let Some(slot) = passed
            && now - start < ring.every.unwrap_or(DAY)
            && rung.is_none_or(|rung| slot > rung)
        {
            out.ring.push(Ringing {
                key: ring.key.clone(),
                slot,
                every: ring.every,
            });
        }
        if let Some(slot) = slots.find(|slot| *slot > now && rung.is_none_or(|rung| *slot > rung)) {
            wake(slot);
        }
    }
    out
}

impl State {
    /// Notes that these have rung.
    pub fn rang(&mut self, due: &Due) {
        for ringing in &due.ring {
            self.rung.insert(ringing.key.clone(), ringing.slot);
        }
    }

    /// Done or Stop: pass a ring's key, or its series to stop every ping.
    pub fn silence(&mut self, key: &str) {
        self.silenced.insert(key.to_owned());
    }

    pub fn snooze(&mut self, key: &str, until: i64) {
        self.snoozed.insert(key.to_owned(), until);
    }

    /// Forgets an answer once it has been saved into the record, so that the new plan decides.
    pub fn applied(&mut self, key: &str) {
        self.silenced.remove(key);
        self.snoozed.remove(key);
    }

    /// Drops what no longer appears in a new plan.
    pub fn prune(&mut self, plan: &Plan) {
        let keys: BTreeSet<&String> = plan
            .rings
            .iter()
            .flat_map(|ring| std::iter::once(&ring.key).chain(&ring.series))
            .collect();
        self.rung.retain(|key, _| keys.contains(key));
        self.snoozed.retain(|key, _| keys.contains(key));
        self.silenced.retain(|key| keys.contains(key));
    }
}
