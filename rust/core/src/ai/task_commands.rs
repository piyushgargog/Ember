//! "mark gym done", "bijli ka bill kal 6 baje shift karo" (`app/src/ai/taskCommands.ts`).
use super::{
    Env,
    record_actions::{current, nfkc, save_over},
    text::{id, js, kind, visible},
};
use crate::{
    Error, Record, Result, Vault,
    jsval::{string, trim, truthy},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskChange {
    Complete,
    Reschedule { due: i64 },
}

#[derive(Debug, Clone)]
pub struct TaskPlan {
    pub change: TaskChange,
    /// One to five open tasks with that name.
    pub choices: Vec<Record>,
}

fn normalize(text: &str) -> String {
    let lower = nfkc(&text.to_lowercase());
    let plain = js!(r"[^\p{L}\p{N}]+").replace_all(&lower, " ");
    trim(&plain).to_owned()
}

/// `None` when the words are not a task command; `Err` holds what to tell the user.
pub(super) fn plan_task_change(
    input: &str,
    records: &[&Record],
    env: &Env,
) -> Option<std::result::Result<TaskPlan, String>> {
    let command = js!(r"[.!]+$").replace_first(trim(input), "");
    if command.ends_with('?') {
        return None;
    }
    let complete_suffix =
        js!(i r"\s+(?:ko\s+)?(?:done|complete)\s+(?:kar(?:o| do| de)|kr(?:o| do| de))$");
    let move_suffix =
        js!(i r"\s+(?:reschedule|shift|move)\s*(?:kar(?:o| do| de)|kr(?:o| do| de))?$");
    let completed = js!(i r"^mark (.+) (?:as )?done$")
        .captures(&command)
        .or_else(|| js!(i r"^complete (.+)$").captures(&command));
    let shifted = js!(i r"^(?:move|reschedule|shift) (.+?) (?:to|for) (.+)$")
        .captures(&command)
        .or_else(|| {
            js!(i r"^(.+?) ko (.+?)(?:\s+(?:pe|par|ko))?\s+(?:reschedule|shift|move)\s*(?:kar(?:o| do| de)|kr(?:o| do| de))?$")
                .captures(&command)
        });
    let (name, change) = if completed.is_some() || complete_suffix.test(&command) {
        let name = match &completed {
            Some(found) => found[1].unwrap_or_default().to_owned(),
            None => complete_suffix.replace_first(&command, ""),
        };
        (name, TaskChange::Complete)
    } else if let Some(shifted) = shifted {
        let due = env.due(&format!("{} reminder", shifted[2].unwrap_or_default()));
        let Some(due) = due.filter(|due| *due > env.now) else {
            return Some(Err(
                "The new time is not clear. Try “move Electricity bill to tomorrow at 6 pm”."
                    .into(),
            ));
        };
        let name = shifted[1].unwrap_or_default().to_owned();
        (name, TaskChange::Reschedule { due })
    } else if js!(i r"^(?:move|reschedule|shift)\b").test(&command) || move_suffix.test(&command) {
        return Some(Err(
            "Say which task and the new time, like “move gym to tomorrow at 7 am”.".into(),
        ));
    } else {
        return None;
    };

    // "gym wala task", "dentist waali": the name is the part before these words.
    let query = js!(
        r"(?:\s+(?:wala|waala|wali|waali|wale|waale|vala|wali))?(?:\s+(?:task|kaam|reminder))?$"
    )
    .replace_first(&normalize(&name), "");
    let query = trim(&query);
    if query.is_empty() {
        return Some(Err("Which task? Say its name.".into()));
    }
    let tasks: Vec<&Record> = records
        .iter()
        .copied()
        .filter(|row| kind(row) == "task" && visible(row) && !truthy(row.get("done")))
        .collect();
    let title = |task: &Record| normalize(string(task, "title"));
    let mut choices: Vec<&Record> = tasks
        .iter()
        .copied()
        .filter(|task| title(task) == query)
        .collect();
    if choices.is_empty() {
        let word = format!(" {query} ");
        choices = tasks
            .iter()
            .copied()
            .filter(|task| format!(" {} ", title(task)).contains(&word))
            .collect();
    }
    Some(match choices.len() {
        0 => Err("No open task has that name.".into()),
        1..=5 => Ok(TaskPlan {
            change,
            choices: choices.into_iter().cloned().collect(),
        }),
        _ => Err("Many tasks have that name. Say more of it.".into()),
    })
}

/// Completes or moves a task the user confirmed.
pub fn apply_task_change(
    vault: &mut Vault,
    snapshot: &Record,
    change: TaskChange,
    now: i64,
    zone: &jiff::tz::TimeZone,
) -> Result<()> {
    let task = current(vault, snapshot)
        .ok()
        .filter(|task| kind(task) == "task" && !truthy(task.get("done")))
        .ok_or_else(|| Error::invalid("This task has changed since. Ask again."))?;
    let TaskChange::Reschedule { due } = change else {
        return vault.complete_task_at(id(&task), now, zone);
    };
    if due <= now {
        return Err(Error::invalid("That time has passed. Say a new one."));
    }
    let mut moved = task.clone();
    moved.insert("due".into(), due.into());
    moved.insert("remind".into(), true.into());
    moved.shift_remove("snoozedUntil");
    moved.shift_remove("anchorDay");
    save_over(vault, &task, moved)
}
