// Spots payments that repeat every month (Netflix ₹199, Jio, rent) so they can become bills.
// Deterministic and local: no AI, nothing leaves the device.
import type { AnyRecord, Expense } from '../types'

const DAY = 864e5
const BRANDS = /\b(netflix|prime|hotstar|jiohotstar|spotify|youtube|jio|airtel|vi|bsnl|act|broadband|wifi|rent|kiraya|emi|insurance|lic|gym|recharge|apple|google|icloud|swiggy one|zomato gold|disney)\b/
const NOISE = new Set(['paid', 'to', 'upi', 'debited', 'for', 'payment', 'via', 'at', 'txn', 'ref', 'the', 'a', 'an', 'by', 'from', 'pvt', 'ltd', 'com', 'in', 'india', 'private', 'limited', 'bill', 'auto', 'pay', 'autopay', 'mandate', 'subscription'])

/** Two meaningful words of the title: "Paid to NETFLIX COM 4421" and "netflix" both become "netflix". */
export function merchantKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !NOISE.has(w)).slice(0, 2).join(' ')
}

export interface SubscriptionGuess { key: string; title: string; amount: number; lastAt: number; months: number }

const monthIndex = (ms: number) => { const d = new Date(ms); return d.getFullYear() * 12 + d.getMonth() }

/**
 * A merchant paid about the same amount (±5%) in consecutive months, the latest within the last 40 days:
 * three months in a row, or two for well-known subscriptions. Keys in `skip` (already a bill, or already
 * suggested once) are left out.
 */
export function findSubscriptions(records: AnyRecord[], skip: ReadonlySet<string>, now = Date.now()): SubscriptionGuess[] {
  const groups = new Map<string, Expense[]>()
  for (const r of records) {
    if (r.type !== 'expense' || r.deletedAt || r.kind !== 'spent' || !(r.amount > 0)) continue
    const key = merchantKey(r.title)
    if (!key || skip.has(key)) continue
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const out: SubscriptionGuess[] = []
  for (const [key, list] of groups) {
    const latest = list.reduce((a, b) => (b.at > a.at ? b : a))
    if (now - latest.at > 40 * DAY) continue
    const same = list.filter((x) => Math.abs(x.amount - latest.amount) <= latest.amount * 0.05)
    const months = new Set(same.map((x) => monthIndex(x.at)))
    let run = 0
    for (let m = monthIndex(latest.at); months.has(m); m--) run++
    if (run >= 3 || (run >= 2 && BRANDS.test(key))) out.push({ key, title: latest.title, amount: latest.amount, lastAt: latest.at, months: run })
  }
  return out.sort((a, b) => b.amount - a.amount)
}

/** Merchant keys that already have a live bill. */
export function billKeys(records: AnyRecord[]): Set<string> {
  return new Set(records.filter((r) => r.type === 'bill' && !r.deletedAt).map((r) => merchantKey((r as { title: string }).title)).filter(Boolean))
}
