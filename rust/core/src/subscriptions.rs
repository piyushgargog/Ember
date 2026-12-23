//! Spots payments that repeat every month so they can become bills (`app/src/lib/subscriptions.ts`).
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use jiff::tz::TimeZone;
use regex::Regex;

use crate::{
    Record,
    jsval::{DAY, date_of, num, show, string, truthy},
};

static BRANDS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u:\b)(netflix|prime|hotstar|jiohotstar|spotify|youtube|jio|airtel|vi|bsnl|act|broadband|wifi|rent|kiraya|emi|insurance|lic|gym|recharge|apple|google|icloud|swiggy one|zomato gold|disney)(?-u:\b)")
        .expect("fixed pattern")
});
const NOISE: [&str; 27] = [
    "paid", "to", "upi", "debited", "for", "payment", "via", "at", "txn", "ref", "the", "a", "an",
    "by", "from", "pvt", "ltd", "com", "in", "india", "private", "limited", "bill", "auto", "pay",
    "autopay", "mandate",
];

/// Two meaningful words of the title: "Paid to NETFLIX COM 4421" and "netflix" both become "netflix".
pub fn merchant_key(title: &str) -> String {
    title
        .to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase())
        .filter(|word| word.len() > 1 && !NOISE.contains(word) && *word != "subscription")
        .take(2)
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Debug, Clone, PartialEq)]
pub struct SubscriptionGuess {
    pub key: String,
    pub title: String,
    pub amount: f64,
    pub last_at: i64,
    pub months: u32,
}

/// A merchant paid about the same amount (±5%) in consecutive months, the latest within the last 40 days: three
/// months in a row, or two for well-known subscriptions. Keys in `skip` are left out.
pub fn find_subscriptions<'a>(
    records: impl IntoIterator<Item = &'a Record>,
    skip: &HashSet<String>,
    now: i64,
    zone: &TimeZone,
) -> Vec<SubscriptionGuess> {
    let mut groups: Vec<(String, Vec<&Record>)> = Vec::new();
    let mut at_key = HashMap::new();
    for record in records {
        let amount = num(record.get("amount"));
        if string(record, "type") != "expense"
            || truthy(record.get("deletedAt"))
            || string(record, "kind") != "spent"
            || amount.is_nan()
            || amount <= 0.0
        {
            continue;
        }
        let key = merchant_key(string(record, "title"));
        if key.is_empty() || skip.contains(&key) {
            continue;
        }
        let at = *at_key.entry(key.clone()).or_insert_with(|| {
            groups.push((key, Vec::new()));
            groups.len() - 1
        });
        groups[at].1.push(record);
    }
    let month = |record: &Record| {
        date_of(num(record.get("at")), zone)
            .map(|date| i32::from(date.year()) * 12 + i32::from(date.month()))
    };
    let mut out = Vec::new();
    for (key, list) in groups {
        let mut latest = list[0];
        for record in &list[1..] {
            if num(record.get("at")) > num(latest.get("at")) {
                latest = record;
            }
        }
        let last_at = num(latest.get("at"));
        if now as f64 - last_at > (40 * DAY) as f64 {
            continue;
        }
        let amount = num(latest.get("amount"));
        let months: HashSet<i32> = list
            .iter()
            .filter(|record| (num(record.get("amount")) - amount).abs() <= amount * 0.05)
            .filter_map(|record| month(record))
            .collect();
        let Some(mut at) = month(latest) else {
            continue;
        };
        let mut run = 0;
        while months.contains(&at) {
            run += 1;
            at -= 1;
        }
        if run >= 3 || (run >= 2 && BRANDS.is_match(&key)) {
            out.push(SubscriptionGuess {
                key,
                title: show(latest.get("title")),
                amount,
                last_at: last_at as i64,
                months: run,
            });
        }
    }
    out.sort_by(|a, b| b.amount.total_cmp(&a.amount));
    out
}

/// Merchant keys that already have a live bill.
pub fn bill_keys<'a>(records: impl IntoIterator<Item = &'a Record>) -> HashSet<String> {
    records
        .into_iter()
        .filter(|record| string(record, "type") == "bill" && !truthy(record.get("deletedAt")))
        .map(|record| merchant_key(string(record, "title")))
        .filter(|key| !key.is_empty())
        .collect()
}
