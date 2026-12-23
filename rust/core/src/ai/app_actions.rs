//! What the assistant may do with the app itself (`app/src/ai/appActions.ts`): run everyday jobs, open a screen and
//! change a few harmless settings. All of it is returned as data; passwords, the server and the Google connection
//! are not reachable.
use serde_json::Value;

use super::{fields::rupees, text::round};
use crate::{
    Record, Result, Vault,
    jsval::{json_number, trim},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Run {
    SmsScan,
    Backup,
    DriveBackup,
    CalendarSync,
    OpenToday,
    OpenTasks,
    OpenMoney,
    OpenNotes,
    OpenCalendar,
    OpenSettings,
}

impl Run {
    pub const ALL: [Run; 10] = [
        Run::SmsScan,
        Run::Backup,
        Run::DriveBackup,
        Run::CalendarSync,
        Run::OpenToday,
        Run::OpenTasks,
        Run::OpenMoney,
        Run::OpenNotes,
        Run::OpenCalendar,
        Run::OpenSettings,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Run::SmsScan => "sms_scan",
            Run::Backup => "backup",
            Run::DriveBackup => "drive_backup",
            Run::CalendarSync => "calendar_sync",
            Run::OpenToday => "open_today",
            Run::OpenTasks => "open_tasks",
            Run::OpenMoney => "open_money",
            Run::OpenNotes => "open_notes",
            Run::OpenCalendar => "open_calendar",
            Run::OpenSettings => "open_settings",
        }
    }

    pub fn named(name: &str) -> Option<Run> {
        Run::ALL.into_iter().find(|run| run.name() == name)
    }

    /// What to say once it is done.
    pub fn label(self) -> &'static str {
        match self {
            Run::SmsScan => "Bank SMS read",
            Run::Backup => "Backup made",
            Run::DriveBackup => "Drive backup",
            Run::CalendarSync => "Calendar sync",
            Run::OpenToday => "Opened Today",
            Run::OpenTasks => "Opened Tasks",
            Run::OpenMoney => "Opened Money",
            Run::OpenNotes => "Opened Notes",
            Run::OpenCalendar => "Opened Calendar",
            Run::OpenSettings => "Opened Settings",
        }
    }

    /// The screen to open, for the `open_…` actions.
    pub fn screen(self) -> Option<&'static str> {
        self.name().strip_prefix("open_")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingKey {
    MorningTime,
    NightTime,
    MonthlyBudget,
    PhoneBackup,
    SmsAuto,
}

impl SettingKey {
    pub const ALL: [SettingKey; 5] = [
        SettingKey::MorningTime,
        SettingKey::NightTime,
        SettingKey::MonthlyBudget,
        SettingKey::PhoneBackup,
        SettingKey::SmsAuto,
    ];

    pub fn name(self) -> &'static str {
        match self {
            SettingKey::MorningTime => "morningTime",
            SettingKey::NightTime => "nightTime",
            SettingKey::MonthlyBudget => "monthlyBudget",
            SettingKey::PhoneBackup => "phoneBackup",
            SettingKey::SmsAuto => "smsAuto",
        }
    }

    pub fn named(name: &str) -> Option<SettingKey> {
        SettingKey::ALL.into_iter().find(|key| key.name() == name)
    }

    pub fn label(self) -> &'static str {
        match self {
            SettingKey::MorningTime => "Morning brief",
            SettingKey::NightTime => "Night review",
            SettingKey::MonthlyBudget => "Monthly budget",
            SettingKey::PhoneBackup => "Phone backup",
            SettingKey::SmsAuto => "Auto-read SMS",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setting {
    pub key: SettingKey,
    /// As said; [`check_setting`] turns it into a value.
    pub value: String,
}

/// A value of the right kind and how to show it, or why it is refused.
pub(super) fn parse_setting(
    key: SettingKey,
    raw: &str,
) -> std::result::Result<(Value, String), String> {
    let value = trim(raw).to_lowercase();
    match key {
        SettingKey::MorningTime | SettingKey::NightTime => {
            let found = super::text::js!(r"^(\d{1,2}):(\d{2})$").captures(&value);
            let time = found.and_then(|found| {
                let (hour, minute) = (found[1]?.parse::<u8>().ok()?, found[2]?);
                (hour < 24 && minute.parse::<u8>().ok()? < 60)
                    .then(|| format!("{hour:02}:{minute}"))
            });
            let time = time.ok_or("a time like 08:00")?;
            Ok((time.clone().into(), time))
        }
        SettingKey::MonthlyBudget => {
            let n = rupees(&value);
            if !(n.is_finite() && (0.0..=1e8).contains(&n)) {
                return Err("an amount in rupees".into());
            }
            let shown = if n == 0.0 {
                "removed".to_owned()
            } else {
                format!("₹{}", round(n))
            };
            Ok((json_number(round(n)), shown))
        }
        SettingKey::PhoneBackup | SettingKey::SmsAuto => match value.as_str() {
            "true" | "yes" | "haan" | "on" | "1" => Ok((true.into(), "on".into())),
            "false" | "no" | "nahi" | "off" | "0" => Ok((false.into(), "off".into())),
            _ => Err("on or off".into()),
        },
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SettingChange {
    pub key: SettingKey,
    /// `None` removes the setting (a budget of 0).
    pub value: Option<Value>,
    pub label: String,
}

/// Checks one change. `Err` says why it is refused.
pub fn check_setting(setting: &Setting) -> std::result::Result<SettingChange, String> {
    let key = setting.key;
    let (value, shown) =
        parse_setting(key, &setting.value).map_err(|why| format!("{} needs {why}", key.label()))?;
    let removed = key == SettingKey::MonthlyBudget && value.as_i64() == Some(0);
    Ok(SettingChange {
        key,
        value: (!removed).then_some(value),
        label: format!("⚙ {} → {shown}", key.label()),
    })
}

/// Saves a checked change and returns the patch that undoes it. `smsAuto` belongs to the device, not the vault:
/// the caller keeps it, and `None` is returned.
pub fn apply_setting(vault: &mut Vault, change: &SettingChange) -> Result<Option<Record>> {
    if change.key == SettingKey::SmsAuto {
        return Ok(None);
    }
    let name = change.key.name();
    let mut undo = Record::new();
    let old = vault.settings()?.get(name).cloned();
    undo.insert(name.into(), old.unwrap_or_default());
    let mut patch = Record::new();
    patch.insert(name.into(), change.value.clone().unwrap_or_default());
    vault.update_settings(patch)?;
    Ok(Some(undo))
}
