//! Rings reminders, also after the vault has locked. While it is open the next ten days are written down as times and
//! keyed hashes (`ember_core::ring`); a locked Ember knows only that something is due, never what.
use std::{path::Path, sync::{Arc, mpsc::{RecvTimeoutError, Sender, channel}}, thread, time::Duration};

use ember_core::{
    Record, SharedVault, Vault,
    now_ms,
    reminders::Alert,
    ring::{self, Due, Plan, State},
};
use futures::channel::mpsc::UnboundedSender;
use jiff::tz::TimeZone;
use serde::{Serialize, de::DeserializeOwned};

use crate::{home, system, toast};

const LATER_MIN: i64 = 15;
/// After sleep the clock has jumped, so never wait longer than this before looking again.
const LOOK: Duration = Duration::from_secs(45);

/// What the user did with a notification.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    Open,
    Done(String),
    Later(String),
}

pub enum Nudge {
    /// Records changed, or the vault was opened or locked.
    Look,
    Answer(Answer),
}

#[derive(Clone)]
pub struct Bell(Sender<Nudge>);

fn read<T: DeserializeOwned + Default>(path: &Path) -> T {
    std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

/// Written beside and renamed, so that a crash never leaves half a file.
fn write(path: &Path, value: &impl Serialize) {
    let fresh = path.with_extension("new");
    let done = serde_json::to_vec(value).map_err(std::io::Error::other).and_then(|bytes| std::fs::write(&fresh, bytes)).and_then(|()| std::fs::rename(&fresh, path));
    if let Err(error) = done {
        eprintln!("reminders were not written down: {error}");
    }
}

/// What a notification says and whether Done makes sense for it.
#[derive(Debug, PartialEq)]
pub struct Words {
    pub title: String,
    pub body: String,
    /// The word on the button that finishes it.
    pub done: Option<&'static str>,
}

fn words(alert: Option<&Alert>) -> Words {
    let Some(alert) = alert else {
        return Words { title: "Ember reminder".into(), body: "Open Ember to see it.".into(), done: None };
    };
    let done = match alert.key.split(':').next().unwrap_or_default() {
        "task" => Some("Done"),
        "every" => Some("Stop"),
        "med" => Some("Taken"),
        _ => None,
    };
    Words { title: alert.title.clone(), body: alert.body.clone(), done }
}

/// Saves "done" into the record behind a notification.
fn finish(vault: &mut Vault, alert: &Alert, now: i64, zone: &TimeZone) -> ember_core::Result<()> {
    match &alert.slot {
        Some(slot) => vault.take_med(&alert.rec_id, slot, now),
        None => vault.complete_task(&alert.rec_id, zone),
    }
}

struct Keeper {
    vault: SharedVault,
    plan: Plan,
    state: State,
}

impl Keeper {
    fn with<T>(&self, step: impl FnOnce(&mut Vault) -> T) -> T {
        step(&mut self.vault.lock().unwrap_or_else(|broken| broken.into_inner()))
    }

    /// With the vault open, plans the next ten days again. Returns the alerts behind the plan's keys.
    fn plan_again(&mut self, now: i64, zone: &TimeZone) -> bool {
        let plan = self.with(|vault| {
            let key = vault.key().ok()?;
            Some(ring::plan(vault.records().ok()?.values().map(|record| &**record), &key, now, zone))
        });
        let Some(plan) = plan else { return false };
        self.state.prune(&plan);
        self.plan = plan;
        true
    }

    fn alert(&self, key: &str, zone: &TimeZone) -> Option<Alert> {
        self.with(|vault| {
            let vault_key = vault.key().ok()?;
            let records: Vec<Arc<Record>> = vault.records().ok()?.values().cloned().collect();
            ring::alert_for(records.iter().map(|record| &**record), &vault_key, key, self.plan.made, zone)
        })
    }

    /// Returns whether a record was changed.
    fn answer(&mut self, answer: &Answer, now: i64, zone: &TimeZone) -> bool {
        match answer {
            Answer::Open => false,
            Answer::Later(key) => {
                // An interval reminder comes again by itself. Everything else is told to the other devices too.
                match self.alert(key, zone).filter(|alert| alert.every.is_none() && alert.slot.is_none()) {
                    Some(alert) => self.with(|vault| vault.snooze(&alert.rec_id, LATER_MIN, now)).is_ok(),
                    None => {
                        self.state.snooze(key, now + LATER_MIN * 60_000);
                        false
                    }
                }
            }
            Answer::Done(key) => {
                let Some(alert) = self.alert(key, zone) else { return false };
                match self.with(|vault| finish(vault, &alert, now, zone)) {
                    Ok(()) => true,
                    Err(error) => {
                        eprintln!("a reminder was not marked done: {error}");
                        false
                    }
                }
            }
        }
    }

    fn ring(&mut self, due: &Due, zone: &TimeZone, bell: &Bell) {
        match due.ring.as_slice() {
            [] => return,
            [one] => {
                let words = words(self.alert(&one.key, zone).as_ref());
                toast::show(&words, Some(&one.key), bell);
            }
            many => {
                let titles: Vec<String> = many.iter().filter_map(|ringing| self.alert(&ringing.key, zone)).map(|alert| alert.title).collect();
                let body = if titles.is_empty() { "Open Ember to see them.".into() } else { titles.join(", ") };
                toast::show(&Words { title: format!("{} reminders", many.len()), body, done: None }, None, bell);
            }
        }
        self.state.rang(due);
    }
}

impl Bell {
    pub fn start(vault: SharedVault, tell: UnboundedSender<home::Event>) -> Self {
        let (send, nudges) = channel();
        let bell = Self(send);
        let mine = bell.clone();
        thread::spawn(move || {
            let Ok(folder) = system::folder() else { return };
            let (plan_file, state_file) = (folder.join("reminders.json"), folder.join("reminders-state.json"));
            let mut keeper = Keeper { vault, plan: read(&plan_file), state: read(&state_file) };
            let mut told = 0;
            loop {
                let (now, zone) = (now_ms(), TimeZone::system());
                let (old_plan, old_state) = (keeper.plan.rings.clone(), keeper.state.clone());
                let open = keeper.plan_again(now, &zone);
                // Made new at every look, but written only when something else than the time changed, or once an hour.
                if open && (old_plan != keeper.plan.rings || now % 3_600_000 < LOOK.as_millis() as i64) {
                    write(&plan_file, &keeper.plan);
                }
                let mut wait = LOOK;
                if home::rings_here() {
                    let due = ring::due(&keeper.plan, now, &keeper.state);
                    keeper.ring(&due, &zone, &mine);
                    if due.expired && !open && keeper.plan.made > told {
                        told = keeper.plan.made;
                        toast::show(&Words { title: "Ember needs to be opened".into(), body: "It has no reminders planned after today.".into(), done: None }, None, &mine);
                    }
                    if let Some(next) = due.next {
                        wait = wait.min(Duration::from_millis((next - now).max(200) as u64));
                    }
                }
                if keeper.state != old_state {
                    write(&state_file, &keeper.state);
                }
                match nudges.recv_timeout(wait) {
                    Ok(Nudge::Answer(answer)) => {
                        let zone = TimeZone::system();
                        if keeper.answer(&answer, now_ms(), &zone) {
                            tell.unbounded_send(home::Event::Changed).ok();
                        }
                        if answer == Answer::Open {
                            tell.unbounded_send(home::Event::Show).ok();
                        }
                        write(&state_file, &keeper.state);
                    }
                    Ok(Nudge::Look) => while nudges.recv_timeout(Duration::from_millis(300)).is_ok_and(|nudge| matches!(nudge, Nudge::Look)) {},
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        bell
    }

    pub fn look(&self) {
        self.0.send(Nudge::Look).ok();
    }

    pub fn answer(&self, answer: Answer) {
        self.0.send(Nudge::Answer(answer)).ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_798_000_000_000;

    fn keeper() -> Keeper {
        let mut vault = crate::demo::vault().unwrap();
        vault.unlock([7; 32].into()).unwrap();
        for (id, title) in [("a", "Dentist"), ("b", "Bank")] {
            let record = serde_json::json!({ "id": id, "type": "task", "title": title, "due": NOW - 1000, "remind": true, "repeat": "none", "priority": "normal", "done": false, "createdAt": 1 });
            vault.save(record.as_object().unwrap().clone()).unwrap();
        }
        Keeper { vault: vault.shared(), plan: Plan::default(), state: State::default() }
    }

    #[test]
    fn a_locked_ember_says_nothing_about_the_reminder() {
        let mut keeper = keeper();
        assert!(keeper.plan_again(NOW, &TimeZone::UTC));
        let due = ring::due(&keeper.plan, NOW, &keeper.state);
        let titles: Vec<String> = due.ring.iter().map(|ringing| words(keeper.alert(&ringing.key, &TimeZone::UTC).as_ref()).title).collect();
        assert!(titles.contains(&"Dentist".to_owned()) && titles.len() == 2, "{titles:?}");
        let written = serde_json::to_string(&keeper.plan).unwrap();
        assert!(!written.contains("Dentist") && !written.contains("task"));

        keeper.with(Vault::lock);
        assert!(!keeper.plan_again(NOW, &TimeZone::UTC));
        assert_eq!(ring::due(&keeper.plan, NOW, &keeper.state).ring.len(), 2);
        assert_eq!(words(keeper.alert(&due.ring[0].key, &TimeZone::UTC).as_ref()).title, "Ember reminder");
    }

    #[test]
    fn done_and_later_reach_the_record() {
        let mut keeper = keeper();
        let zone = TimeZone::UTC;
        keeper.plan_again(NOW, &zone);
        let due = ring::due(&keeper.plan, NOW, &keeper.state);
        assert!(keeper.answer(&Answer::Done(due.ring[0].key.clone()), NOW, &zone));
        assert!(keeper.answer(&Answer::Later(due.ring[1].key.clone()), NOW, &zone));
        keeper.state.rang(&due);
        keeper.plan_again(NOW, &zone);
        assert!(ring::due(&keeper.plan, NOW + 60_000, &keeper.state).ring.is_empty());
        assert_eq!(ring::due(&keeper.plan, NOW + LATER_MIN * 60_000, &keeper.state).ring.len(), 1);
        // Locked, "later" is remembered beside the plan.
        keeper.with(Vault::lock);
        let key = ring::due(&keeper.plan, NOW + LATER_MIN * 60_000, &keeper.state).ring[0].key.clone();
        assert!(!keeper.answer(&Answer::Later(key), NOW + LATER_MIN * 60_000, &zone));
        assert!(ring::due(&keeper.plan, NOW + 20 * 60_000, &keeper.state).ring.is_empty());
        assert_eq!(ring::due(&keeper.plan, NOW + 31 * 60_000, &keeper.state).ring.len(), 1);
    }
}
