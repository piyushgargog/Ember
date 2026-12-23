//! Exact answers from the records themselves: today, money, udhaar, and the daily and weekly summaries.
use super::{
    Env,
    model::{Model, generate},
    text::{clock_time, date_string, kind, private, when_text},
};
use crate::{
    Record,
    actions::{day_key, occurrence},
    expiry::short_date,
    jsval::{DAY, num, number_text, show, string, trim, truthy},
    today::{day_start, local},
};

/// What the records say about today and this week. Money is in rupees.
#[derive(Debug, Default)]
pub struct Facts<'a> {
    pub overdue: Vec<&'a Record>,
    pub today: Vec<&'a Record>,
    pub tomorrow: Vec<&'a Record>,
    pub bills: Vec<&'a Record>,
    pub dates: Vec<&'a Record>,
    pub meds: Vec<&'a Record>,
    pub meds_missed: Vec<String>,
    pub month_spent: f64,
    pub today_spent: f64,
    pub by_category: Vec<(String, f64)>,
    pub lent_open: Vec<&'a Record>,
    pub borrowed_open: Vec<&'a Record>,
}

fn live<'a>(records: &[&'a Record]) -> impl Iterator<Item = &'a Record> + Clone {
    records
        .iter()
        .copied()
        .filter(|r| !truthy(r.get("deletedAt")) && !private(r))
}

fn of_kind<'a>(
    records: impl Iterator<Item = &'a Record> + Clone,
    wanted: &'static str,
) -> impl Iterator<Item = &'a Record> + Clone {
    records.filter(move |r| kind(r) == wanted)
}

fn occurs(record: &Record, env: &Env) -> f64 {
    occurrence(record, env.now, env.zone).map_or(f64::NAN, |at| at as f64)
}

fn by_number(rows: &mut [&Record], field: &str) {
    rows.sort_by(|a, b| {
        let order = num(a.get(field)) - num(b.get(field));
        order.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
}

fn add_to(totals: &mut Vec<(String, f64)>, record: &Record) {
    let category = show(record.get("category"));
    let amount = num(record.get("amount"));
    match totals.iter_mut().find(|(name, _)| *name == category) {
        Some((_, total)) => *total += amount,
        None => totals.push((category, amount)),
    }
}

/// Largest first, as `Object.entries(byCat).sort(…)` lists them.
pub(super) fn largest(totals: &[(String, f64)]) -> Vec<&(String, f64)> {
    let index = |name: &str| name.parse::<u32>().ok().filter(|n| n.to_string() == name);
    let mut list: Vec<&(String, f64)> = totals.iter().collect();
    list.sort_by_key(|(name, _)| index(name).map_or((true, 0), |n| (false, n)));
    list.sort_by(|a, b| {
        (b.1 - a.1)
            .partial_cmp(&0.0)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    list
}

pub fn facts<'a>(records: &[&'a Record], env: &Env) -> Facts<'a> {
    let now = env.now as f64;
    let day = DAY as f64;
    let start = day_start(env.now, env.zone) as f64;
    let end = start + day;
    let live = live(records);
    let tasks: Vec<&Record> = of_kind(live.clone(), "task")
        .filter(|t| !truthy(t.get("done")))
        .collect();
    let due_in = |from: f64, to: f64| -> Vec<&'a Record> {
        tasks
            .iter()
            .copied()
            .filter(|t| truthy(t.get("due")) && num(t.get("due")) >= from && num(t.get("due")) < to)
            .collect()
    };
    let mut bills: Vec<&Record> = of_kind(live.clone(), "bill")
        .filter(|b| num(b.get("remindDaysBefore")) >= 0.0 && num(b.get("due")) < now + 7.0 * day)
        .collect();
    by_number(&mut bills, "due");
    let meds: Vec<&Record> = of_kind(live.clone(), "med")
        .filter(|m| truthy(m.get("active")))
        .collect();
    let key = day_key(env.now, env.zone);
    let clock = clock_time(env.now, env.zone);
    let mut meds_missed = Vec::new();
    for med in &meds {
        let times = med.get("times").and_then(|v| v.as_array());
        for time in times.into_iter().flatten() {
            let time = show(Some(time));
            let taken = med
                .get("taken")
                .and_then(|taken| taken.get(format!("{key} {time}")));
            if time.encode_utf16().le(clock.encode_utf16()) && !truthy(taken) {
                meds_missed.push(format!("{} {time}", show(med.get("name"))));
            }
        }
    }
    let date = local(env.now, env.zone).date();
    let month_start = day_start(env.now - i64::from(date.day() - 1) * DAY, env.zone) as f64;
    let expenses = of_kind(live.clone(), "expense");
    let spent = |from: f64| {
        expenses
            .clone()
            .filter(move |e| string(e, "kind") == "spent" && num(e.get("at")) >= from)
    };
    let mut by_category = Vec::new();
    for expense in spent(month_start) {
        add_to(&mut by_category, expense);
    }
    let open = |wanted: &str| -> Vec<&'a Record> {
        expenses
            .clone()
            .filter(|e| string(e, "kind") == wanted && !truthy(e.get("settled")))
            .collect()
    };
    Facts {
        overdue: tasks
            .iter()
            .copied()
            .filter(|t| truthy(t.get("due")) && num(t.get("due")) < start)
            .collect(),
        today: due_in(start, end),
        tomorrow: due_in(end, end + day),
        bills,
        dates: of_kind(live.clone(), "date")
            .filter(|d| occurs(d, env) < now + 7.0 * day)
            .collect(),
        meds_missed,
        month_spent: spent(month_start).fold(0.0, |sum, e| sum + num(e.get("amount"))),
        today_spent: spent(start).fold(0.0, |sum, e| sum + num(e.get("amount"))),
        by_category,
        lent_open: open("lent"),
        borrowed_open: open("borrowed"),
        meds,
    }
}

/// `list.map(…).join(sep)`.
fn join(rows: &[&Record], separator: &str, text: impl Fn(&Record) -> String) -> String {
    rows.iter()
        .map(|r| text(r))
        .collect::<Vec<_>>()
        .join(separator)
}

pub(super) fn title(record: &Record) -> String {
    match record.get("title") {
        None | Some(serde_json::Value::Null) => String::new(),
        value => show(value),
    }
}

/// `₹500`, or nothing when there is no amount.
pub(super) fn rupee_tail(record: &Record) -> String {
    let amount = record.get("amount");
    if truthy(amount) {
        format!(" ₹{}", show(amount))
    } else {
        String::new()
    }
}

fn date_at(record: &Record, field: &str, env: &Env) -> String {
    date_string(num(record.get(field)), env.zone)
}

fn owed(record: &Record) -> (String, String) {
    (show(record.get("person")), show(record.get("amount")))
}

pub fn facts_text(f: &Facts, env: &Env) -> String {
    let mut lines = Vec::new();
    if !f.overdue.is_empty() {
        lines.push(format!("Overdue tasks: {}", join(&f.overdue, "; ", title)));
    }
    lines.push(if f.today.is_empty() {
        "No tasks today".into()
    } else {
        let one = |t: &Record| {
            let at = clock_time(num(t.get("due")) as i64, env.zone);
            format!("{} ({at})", show(t.get("title")))
        };
        format!("Today's tasks: {}", join(&f.today, "; ", one))
    });
    if !f.tomorrow.is_empty() {
        lines.push(format!("Tomorrow: {}", join(&f.tomorrow, "; ", title)));
    }
    if !f.bills.is_empty() {
        let one = |b: &Record| {
            let name = show(b.get("title"));
            format!("{name}{} on {}", rupee_tail(b), date_at(b, "due", env))
        };
        lines.push(format!(
            "Bills due this week: {}",
            join(&f.bills, "; ", one)
        ));
    }
    if !f.dates.is_empty() {
        let one = |d: &Record| {
            format!(
                "{} ({}) {}",
                show(d.get("title")),
                show(d.get("kind")),
                date_string(occurs(d, env), env.zone)
            )
        };
        lines.push(format!("Coming up: {}", join(&f.dates, "; ", one)));
    }
    if !f.meds_missed.is_empty() {
        let missed = f.meds_missed.join("; ");
        lines.push(format!("Medicines not marked taken today: {missed}"));
    }
    let mut spent = format!(
        "Spent today ₹{}, this month ₹{}",
        number_text(f.today_spent),
        number_text(f.month_spent)
    );
    if !f.by_category.is_empty() {
        let parts = largest(&f.by_category)
            .into_iter()
            .map(|(name, total)| format!("{name} ₹{}", number_text(*total)));
        spent.push_str(&format!(" ({})", parts.collect::<Vec<_>>().join(", ")));
    }
    lines.push(spent);
    if !f.lent_open.is_empty() {
        let one = |e: &Record| {
            let (person, amount) = owed(e);
            format!("{person} ₹{amount}")
        };
        lines.push(format!(
            "Money others owe the user (user lent it; say \"X owes you\"): {}",
            join(&f.lent_open, "; ", one)
        ));
    }
    if !f.borrowed_open.is_empty() {
        let one = |e: &Record| {
            let (person, amount) = owed(e);
            format!("{person} ₹{amount}")
        };
        lines.push(format!(
            "Money the user owes (user borrowed it; say \"you owe X\"): {}",
            join(&f.borrowed_open, "; ", one)
        ));
    }
    lines.join("\n")
}

pub(super) fn udhaar_answer(f: &Facts) -> String {
    let lent = f.lent_open.iter().map(|e| {
        let (person, amount) = owed(e);
        format!("• {person} owes you ₹{amount}")
    });
    let borrowed = f.borrowed_open.iter().map(|e| {
        let (person, amount) = owed(e);
        format!("• You owe {person} ₹{amount}")
    });
    let lines: Vec<String> = lent.chain(borrowed).collect();
    if lines.is_empty() {
        "Nobody owes anybody anything.".into()
    } else {
        lines.join("\n")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Summary {
    Morning,
    Night,
    Week,
}

pub fn summary_text(f: &Facts, when: Summary, env: &Env) -> String {
    let morning = when == Summary::Morning;
    let mut lines = vec![if morning {
        "☀️ Good morning! Your plan for today:".to_owned()
    } else {
        "🌙 Your day in review:".to_owned()
    }];
    let names = |rows: &[&Record]| join(rows, ", ", title);
    if !f.overdue.is_empty() {
        lines.push(format!("⚠️ Pending: {}", names(&f.overdue)));
    }
    lines.push(match (morning, f.today.is_empty(), f.tomorrow.is_empty()) {
        (true, false, _) => format!("📝 Today: {}", names(&f.today)),
        (true, true, _) => "📝 No tasks today".into(),
        (false, _, false) => format!("📅 Tomorrow: {}", names(&f.tomorrow)),
        (false, _, true) => "📅 Nothing for tomorrow".into(),
    });
    if !f.bills.is_empty() {
        let first = &f.bills[..f.bills.len().min(3)];
        let one = |b: &Record| {
            let due = num(b.get("due"));
            let day = if due.is_finite() {
                short_date(due, false, env.zone)
            } else {
                "Invalid Date".into()
            };
            format!("{} ({day})", show(b.get("title")))
        };
        lines.push(format!("💸 Bills: {}", join(first, ", ", one)));
    }
    if !f.dates.is_empty() {
        lines.push(format!("🎂 {}", names(&f.dates)));
    }
    if !f.meds_missed.is_empty() {
        lines.push(format!("💊 Medicines left: {}", f.meds_missed.join(", ")));
    }
    lines.push(format!(
        "💰 Today ₹{}, this month ₹{}",
        number_text(f.today_spent),
        number_text(f.month_spent)
    ));
    lines.join("\n")
}

/// The last 7 days and the next 7: what got done, what slipped, what was spent, what is coming.
pub fn week_text(records: &[&Record], env: &Env) -> String {
    let now = env.now as f64;
    let week = 7.0 * DAY as f64;
    let (since, until) = (now - week, now + week);
    let live = live(records);
    let tasks = of_kind(live.clone(), "task");
    let done: Vec<&Record> = tasks
        .clone()
        .filter(|t| {
            let at = t.get("doneAt").filter(|v| !v.is_null());
            truthy(t.get("done")) && at.map_or(0.0, |v| num(Some(v))) >= since
        })
        .collect();
    let open = tasks.filter(|t| !truthy(t.get("done")) && truthy(t.get("due")));
    let slipped: Vec<&Record> = open.clone().filter(|t| num(t.get("due")) < now).collect();
    let mut ahead: Vec<&Record> = open
        .filter(|t| num(t.get("due")) >= now && num(t.get("due")) < until)
        .collect();
    by_number(&mut ahead, "due");
    let mut spent = 0.0;
    let mut by_category = Vec::new();
    for e in of_kind(live.clone(), "expense") {
        let at = num(e.get("at"));
        if string(e, "kind") == "spent" && at >= since && at <= now {
            spent += num(e.get("amount"));
            add_to(&mut by_category, e);
        }
    }
    let mut bills: Vec<&Record> = of_kind(live.clone(), "bill")
        .filter(|b| num(b.get("remindDaysBefore")) >= 0.0 && num(b.get("due")) < until)
        .collect();
    by_number(&mut bills, "due");
    let dates: Vec<&Record> = of_kind(live, "date")
        .filter(|d| occurs(d, env) < until)
        .collect();

    let first = |rows: &[&Record], text: &dyn Fn(&Record) -> String| {
        join(&rows[..rows.len().min(6)], ", ", text)
    };
    let mut lines = vec!["🗓️ Your week in review:".to_owned()];
    lines.push(if done.is_empty() {
        "✅ No tasks finished this week".into()
    } else {
        format!("✅ {} done: {}", done.len(), first(&done, &title))
    });
    if !slipped.is_empty() {
        lines.push(format!("⚠️ Pending: {}", first(&slipped, &title)));
    }
    lines.push(if spent != 0.0 && !spent.is_nan() {
        let top: Vec<String> = largest(&by_category)
            .into_iter()
            .take(3)
            .map(|(name, total)| format!("{name} ₹{}", number_text(*total)))
            .collect();
        let top = if top.is_empty() {
            String::new()
        } else {
            format!(" (most on {})", top.join(", "))
        };
        format!("💸 Spent ₹{}{top}", number_text(spent))
    } else {
        "💸 No spending recorded this week".into()
    });
    if !ahead.is_empty() {
        let one = |t: &Record| {
            let when = when_text(num(t.get("due")), env.zone);
            format!("{} ({when})", show(t.get("title")))
        };
        lines.push(format!("📝 Next week: {}", first(&ahead, &one)));
    }
    if !bills.is_empty() {
        let one = |b: &Record| format!("{}{}", show(b.get("title")), rupee_tail(b));
        lines.push(format!("🧾 Bills: {}", join(&bills, ", ", one)));
    }
    if !dates.is_empty() {
        lines.push(format!("🎂 {}", join(&dates, ", ", title)));
    }
    lines.join("\n")
}

/// The summary in the model's words, or the plain one when there is no model or it says nothing.
pub fn smart_summary(records: &[&Record], when: Summary, model: &dyn Model, env: &Env) -> String {
    let (base, system, prompt, tokens) = if when == Summary::Week {
        let base = week_text(records, env);
        let prompt = format!("Weekly review.\nDATA:\n{base}");
        let system = "You write a short, warm weekly review in simple English (max 8 lines, with emojis) from the DATA: wins, what slipped, spending, and one suggestion for next week. Do not invent anything.";
        (base, system, prompt, 400)
    } else {
        let f = facts(records, env);
        let ask = if when == Summary::Morning {
            "Morning plan"
        } else {
            "Night review: what happened today, what is pending, what is tomorrow"
        };
        let prompt = format!("{ask}.\nDATA:\n{}", facts_text(&f, env));
        let system = "You write a very short, warm daily brief in simple English (max 6 lines, with emojis) from the DATA. Do not invent anything.";
        (summary_text(&f, when, env), system, prompt, 300)
    };
    match generate(model, system, &prompt, tokens, None) {
        Ok(out) if !out.is_empty() => trim(&out).to_owned(),
        _ => base,
    }
}
