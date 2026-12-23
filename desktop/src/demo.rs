//! A made-up vault for looking at the screens: `ember --demo`. Nothing is saved and nothing is real.
use ember_core::{MemoryStore, Record, Vault, now_ms, today::day_start};
use jiff::tz::TimeZone;
use serde_json::{Value, json};

pub const PASSWORD: &str = "demo";

pub fn vault() -> ember_core::Result<Vault> {
    let mut vault = Vault::new(Box::<MemoryStore>::default())?;
    let header = json!({ "v": 1, "salt": "", "passkeys": [], "recovery": { "n": "", "c": "demo" }, "createdAt": 1 });
    vault.join(&header)?;
    Ok(vault)
}

pub fn open(vault: &mut Vault) -> ember_core::Result<()> {
    vault.unlock([7; 32].into())?;
    if !vault.records()?.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let start = day_start(now, &TimeZone::system());
    let at = |day: i64, hour: i64, minute: i64| start + ((day * 24 + hour) * 60 + minute) * 60_000;
    let soon = (now + 50 * 60_000) / 900_000 * 900_000;
    let task = |title: &str, due: i64| json!({ "type": "task", "title": title, "due": due, "remind": true, "repeat": "none", "priority": "normal", "done": false });
    let spent = |title: &str, amount: f64, at: i64| json!({ "type": "expense", "title": title, "amount": amount, "at": at, "category": "Food", "kind": "spent" });
    let records = [
        task("Pay the electricity bill", at(-1, 18, 0)),
        task("Gym", at(0, 7, 0)),
        task("Hand in the bank form", at(0, 11, 30)),
        task("Call the dentist", soon),
        task("दूध और ब्रेड लाना", soon + 75 * 60_000),
        task("Call Papa", soon + 180 * 60_000),
        task("Send the project draft", at(1, 10, 0)),
        json!({ "type": "bill", "title": "Wifi", "amount": 799, "due": at(2, 9, 0), "repeat": "monthly", "remindDaysBefore": 2, "history": [] }),
        json!({ "type": "bill", "title": "Rent", "amount": 14000, "due": at(5, 9, 0), "repeat": "monthly", "remindDaysBefore": 3, "history": [] }),
        json!({ "type": "date", "title": "Riya's birthday", "date": at(4, 0, 0), "kind": "birthday", "yearly": true, "remindDaysBefore": 1 }),
        json!({ "type": "med", "name": "Vitamin D", "times": ["09:00", "21:00"], "active": true, "taken": {} }),
        spent("Chai", 20.0, now - 60_000),
        spent("Lunch", 240.0, now - 120_000),
        spent("Groceries", 1860.0, at(-3, 12, 0)),
        json!({ "type": "expense", "title": "Salary", "amount": 52000, "at": at(-6, 10, 0), "category": "Other", "kind": "income" }),
        json!({ "type": "expense", "title": "Movie tickets", "amount": 600, "at": at(-4, 19, 0), "category": "Other", "kind": "lent", "person": "Aman" }),
        json!({ "type": "expense", "title": "Cab", "amount": 350, "at": at(-2, 22, 0), "category": "Travel", "kind": "borrowed", "person": "Neha", "dueBy": at(3, 9, 0) }),
        json!({ "type": "date", "title": "Bike insurance", "date": at(20, 0, 0), "kind": "expiry", "yearly": true, "remindDaysBefore": 7 }),
        json!({ "type": "med", "name": "Cough syrup", "dose": "10 ml", "times": ["14:00"], "active": false, "taken": {} }),
        json!({ "type": "item", "title": "Passport", "place": "Almirah, second drawer", "attachments": [] }),
        json!({ "type": "item", "title": "Spare keys", "place": "Blue box under the bed", "attachments": [] }),
        json!({ "type": "note", "title": "Trip ideas", "body": "Manali or Rishikesh, after the exams.\nAsk Riya about the dates.", "tags": ["travel"], "attachments": [], "pinned": true,
            "checklist": [{ "id": "c1", "text": "Book the bus", "done": true }, { "id": "c2", "text": "Warm jackets", "done": false }] }),
        json!({ "type": "note", "title": "घर का सामान", "body": "चावल, दाल, तेल", "checklist": [], "tags": [], "attachments": [] }),
        json!({ "type": "vault", "title": "Email", "kind": "login", "username": "demo@example.com", "password": "sunshine1", "url": "https://example.com", "attachments": [] }),
        json!({ "type": "vault", "title": "Shopping", "kind": "login", "username": "demo", "password": "sunshine1", "attachments": [] }),
        json!({ "type": "vault", "title": "Router", "kind": "login", "username": "admin", "password": "vT9#kLm2!qRz7Wd", "attachments": [] }),
        json!({ "type": "vault", "title": "Driving licence", "kind": "id", "number": "DEMO-0000-1234", "expires": at(12, 0, 0), "attachments": [] }),
        json!({ "type": "task", "title": "Buy a notebook", "remind": false, "repeat": "none", "priority": "low", "done": true, "doneAt": at(-1, 15, 0) }),
        json!({ "type": "note", "title": "Old list", "body": "", "checklist": [], "tags": [], "attachments": [], "deletedAt": at(-2, 9, 0) }),
    ];
    for (n, record) in records.into_iter().enumerate() {
        let Value::Object(mut record) = record else { continue };
        record.insert("id".into(), format!("demo{n:02}").into());
        record.insert("createdAt".into(), now.into());
        vault.save(record as Record)?;
    }
    Ok(())
}
