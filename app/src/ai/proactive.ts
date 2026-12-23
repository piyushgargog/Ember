// Gemma looks around on its own when Ember opens: a bill the bank SMS shows as already paid is
// marked paid (with Undo), and once a day it says what is overdue. It never deletes anything.
import type { AnyRecord, Bill, Expense } from '../types'
import { useVault } from '../store/vault'
import { payBill } from '../lib/actions'
import { withUndo } from '../lib/undo'
import { llm } from './engine'

const DAY = 864e5
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !/^(bill|payment|paid|the|for|upi|ltd|pvt)$/.test(w)))
const sameName = (a: string, b: string) => { const x = words(a); return [...words(b)].some((w) => x.has(w)) }
const live = (r: AnyRecord) => !r.deletedAt && !r.secret

/** Bills still due for this cycle, near today. */
function openBills(records: AnyRecord[], now: number): Bill[] {
  return records.filter((r): r is Bill => r.type === 'bill' && live(r) && r.remindDaysBefore >= 0 && !!r.amount
    && r.due >= now - 10 * DAY && r.due <= now + 5 * DAY && !r.history.some((h) => h.forDue === r.due))
}

/** Money that left the account in the last 10 days and isn't tied to a bill yet. */
function recentSpends(records: AnyRecord[], now: number, used: Set<string>): Expense[] {
  return records.filter((r): r is Expense => r.type === 'expense' && live(r) && r.kind === 'spent' && r.at >= now - 10 * DAY && r.at <= now + 60_000 && !used.has(r.id))
}

export interface BillMatch { bill: Bill; spend: Expense; sure: boolean }

/** Pairs each open bill with a payment of the same amount; `sure` when the names also agree. */
export function matchBills(records: AnyRecord[], now = Date.now(), used = new Set<string>()): BillMatch[] {
  const spends = recentSpends(records, now, used), taken = new Set<string>(), out: BillMatch[] = []
  for (const bill of openBills(records, now)) {
    const same = spends.filter((s) => !taken.has(s.id) && Math.abs(s.amount - bill.amount!) <= 1)
    const named = same.find((s) => sameName(bill.title, s.title))
    const pick = named ?? (same.length === 1 ? same[0] : undefined)
    if (!pick) continue
    taken.add(pick.id)
    out.push({ bill, spend: pick, sure: !!named })
  }
  return out
}

const ASK_SYSTEM = 'You check a personal money app. Answer only yes or no.'

/** Gemma decides the unsure ones: same amount, different name (a Wifi bill paid to "ACT Fibernet"). */
async function gemmaSaysSame(m: BillMatch): Promise<boolean> {
  const out = await llm(ASK_SYSTEM, `Bill: "${m.bill.title}", ₹${m.bill.amount}, due ${new Date(m.bill.due).toDateString()}.\nPayment: "${m.spend.title}", ₹${m.spend.amount}, on ${new Date(m.spend.at).toDateString()}.\nIs this payment most likely this bill being paid?`, 8, false).catch(() => null)
  return !!out && /^\W*(yes|haan|ha)\b/i.test(out)
}

export interface Nudge { overdueTasks: number; overdueBills: number; udhaar: number }

/** What is overdue right now. */
export function findOverdue(records: AnyRecord[], now = Date.now()): Nudge {
  let overdueTasks = 0, overdueBills = 0, udhaar = 0
  for (const r of records) {
    if (!live(r)) continue
    if (r.type === 'task' && !r.done && r.due && r.due < now && !r.every) overdueTasks++
    else if (r.type === 'bill' && r.remindDaysBefore >= 0 && r.due < now && !r.history.some((h) => h.forDue === r.due)) overdueBills++
    else if (r.type === 'expense' && (r.kind === 'lent' || r.kind === 'borrowed') && !r.settled && r.dueBy && r.dueBy < now) udhaar++
  }
  return { overdueTasks, overdueBills, udhaar }
}

export function nudgeText(n: Nudge): string | undefined {
  const parts = ([[n.overdueTasks, 'task'], [n.overdueBills, 'bill'], [n.udhaar, 'loan']] as const).filter(([count]) => count).map(([count, word]) => `${count} ${word}${count === 1 ? '' : 's'}`)
  return parts.length ? `Overdue: ${parts.join(', ')}` : undefined
}

export interface ProactiveResult { paid: string[]; nudge?: string; undo: () => Promise<void> }

/** One look around. Bills are matched every time; the overdue nudge comes at most once a day. */
export async function proactivePass(now = Date.now()): Promise<ProactiveResult> {
  const v = useVault.getState()
  if (v.status !== 'unlocked') return { paid: [], undo: async () => {} }
  const records = Object.values(v.records)
  const used = new Set(v.settings.gemmaPaid ?? [])
  const matches = matchBills(records, now, used)
  const sure: BillMatch[] = []
  for (const m of matches) if (m.sure || await gemmaSaysSame(m)) sure.push(m)
  const paid: string[] = []
  const undo = await withUndo(async () => {
    for (const { bill, spend } of sure) {
      const current = useVault.getState().records[bill.id]
      if (!current || current.updatedAt !== bill.updatedAt) continue // changed meanwhile: leave it
      await payBill(current as Bill, spend.amount)
      used.add(spend.id)
      paid.push(`${bill.title} ₹${spend.amount}`)
    }
  })
  const today = new Date(now).toDateString()
  const s = useVault.getState().settings
  const nudge = s.lastNudge === today ? undefined : nudgeText(findOverdue(Object.values(useVault.getState().records), now))
  if (paid.length || nudge) await useVault.getState().updateSettings({ ...(paid.length ? { gemmaPaid: [...used].slice(-300) } : {}), ...(nudge ? { lastNudge: today } : {}) })
  return { paid, nudge, undo }
}
