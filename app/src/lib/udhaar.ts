// Money lent and borrowed: what is still open, when to remind, and part-payments ("Rahul ne 200 wapas kiye").
import type { AnyRecord, Expense } from '../types'

const DAY = 864e5
export type Udhaar = Expense & { kind: 'lent' | 'borrowed' }

export const isUdhaar = (r: AnyRecord): r is Udhaar => r.type === 'expense' && (r.kind === 'lent' || r.kind === 'borrowed') && !r.deletedAt
export const repaidSum = (x: Expense) => (x.repaid ?? []).reduce((sum, p) => sum + p.amount, 0)
export const remaining = (x: Expense) => x.settled ? 0 : Math.max(0, x.amount - repaidSum(x))

/** The day it was promised back, or a week after it was given, at 10 am. */
export function udhaarDueAt(x: Expense): number {
  if (x.dueBy) return x.dueBy
  const d = new Date(x.at + 7 * DAY); d.setHours(10, 0, 0, 0)
  return d.getTime()
}

/** Apply a repayment to the oldest open entries first; each entry is settled once nothing is left on it. */
export function applyRepayment(entries: Udhaar[], amount: number, now = Date.now()): Udhaar[] {
  let left = amount
  const out: Udhaar[] = []
  for (const x of [...entries].sort((a, b) => a.at - b.at)) {
    const open = remaining(x)
    if (left <= 0 || open <= 0) continue
    const paid = Math.min(open, left)
    left -= paid
    out.push({ ...x, repaid: [...(x.repaid ?? []), { at: now, amount: paid }], settled: paid >= open })
  }
  return out
}

export interface Balance { person: string; owesYou: number; youOwe: number; entries: Udhaar[] }

/** Open balances per person, biggest first. Names match without regard to case. */
export function balances(records: AnyRecord[]): Balance[] {
  const byPerson = new Map<string, Balance>()
  for (const r of records) {
    if (!isUdhaar(r) || remaining(r) <= 0) continue
    const name = (r.person ?? '').trim() || 'Someone'
    const key = name.toLowerCase()
    const b = byPerson.get(key) ?? { person: name, owesYou: 0, youOwe: 0, entries: [] }
    if (r.kind === 'lent') b.owesYou += remaining(r); else b.youOwe += remaining(r)
    b.entries.push(r)
    byPerson.set(key, b)
  }
  return [...byPerson.values()].sort((a, b) => Math.max(b.owesYou, b.youOwe) - Math.max(a.owesYou, a.youOwe))
}

export interface RepayPlan { person: string; kind: 'lent' | 'borrowed'; amount: number; entries: Udhaar[]; open: number }

const BACK = String.raw`(?:wapas|waapas|vapas|lauta\w*|return\w*|back)`
const NOT_A_NAME = /^(maine|mene|humne|usne|unhone|main|mai|mujhe|i|he|she|they|paise|paisa)$/

/**
 * "Rahul ne 200 wapas kiye" (money you lent comes back) or "maine Amit ko 300 wapas kiye" (you repay).
 * No amount means everything still open. Only matches people with an open entry of that kind.
 */
export function planRepayment(input: string, records: AnyRecord[]): RepayPlan | undefined {
  const s = ' ' + input.toLowerCase().replace(/₹|rs\.?|rupaye|rupees?/g, ' ').replace(/\s+/g, ' ') + ' '
  if (!new RegExp(String.raw`\b${BACK}\b`).test(s)) return
  const amountOf = (text: string) => { const m = text.match(/\b(\d[\d,]*)\b/); return m ? Number(m[1].replace(/,/g, '')) : undefined }
  let person: string | undefined, kind: 'lent' | 'borrowed' | undefined
  let m: RegExpMatchArray | null
  if ((m = s.match(/\b([a-z]+) ne\b/)) && !NOT_A_NAME.test(m[1])) { person = m[1]; kind = 'lent' }
  else if ((m = s.match(/\b([a-z]+) (?:(?:paid|gave)(?: me)? back|returned)\b/)) && !NOT_A_NAME.test(m[1])) { person = m[1]; kind = 'lent' }
  else if ((m = s.match(/\bback from ([a-z]+)\b/))) { person = m[1]; kind = 'lent' }
  else if ((m = s.match(/\b([a-z]+) ko\b/)) && !NOT_A_NAME.test(m[1])) { person = m[1]; kind = 'borrowed' }
  else if ((m = s.match(/\bpaid (?:back )?([a-z]+)\b/))) { person = m[1]; kind = 'borrowed' }
  if (!person || !kind) return
  const entries = records.filter((r): r is Udhaar => isUdhaar(r) && r.kind === kind && remaining(r) > 0 && (r.person ?? '').trim().toLowerCase() === person)
  if (!entries.length) return
  const open = entries.reduce((sum, x) => sum + remaining(x), 0)
  const said = amountOf(s)
  const amount = Math.min(said ?? open, open)
  if (!(amount > 0)) return
  return { person: entries[0].person!.trim(), kind, amount, entries, open }
}
