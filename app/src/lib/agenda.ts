// What falls on each day of a month: tasks, bills, important dates, document expiries and money due back.
import type { AnyRecord } from '../types'
import { nextOccurrence } from './actions'
import { isUdhaar, remaining, udhaarDueAt } from './udhaar'

const rupees = (n: number) => '₹' + n.toLocaleString('en-IN')

export type AgendaKind = 'task' | 'bill' | 'date' | 'expiry' | 'udhaar'
export interface AgendaItem { rec: AnyRecord; kind: AgendaKind; at: number; label: string; done?: boolean }

/** Items for one month, keyed by day of month (1–31), each day sorted by time. Secure Space is never included. */
export function monthAgenda(records: AnyRecord[], year: number, month: number): Map<number, AgendaItem[]> {
  const start = new Date(year, month, 1).getTime(), end = new Date(year, month + 1, 1).getTime()
  const days = new Map<number, AgendaItem[]>()
  const put = (item: AgendaItem) => {
    if (item.at < start || item.at >= end) return
    const day = new Date(item.at).getDate()
    days.set(day, [...(days.get(day) ?? []), item])
  }
  /** A repeating item's occurrences in the month, starting from its next due time. */
  const repeats = (due: number, repeat: Parameters<typeof nextOccurrence>[1], anchorDay?: number) => {
    const out: number[] = []
    const first = repeat !== 'none' && due < start ? nextOccurrence(due, repeat, start - 1, anchorDay) : due
    for (let at = first; at < end && out.length < 62; at = nextOccurrence(at, repeat, at, anchorDay)) {
      out.push(at)
      if (repeat === 'none') break
    }
    return out
  }
  for (const r of records) {
    if (r.deletedAt) continue
    if (r.type === 'task' && r.due && !r.every) for (const at of repeats(r.due, r.done ? 'none' : r.repeat, r.anchorDay)) put({ rec: r, kind: 'task', at, label: r.title, done: r.done })
    else if (r.type === 'bill' && r.remindDaysBefore >= 0) for (const at of repeats(r.due, r.repeat, r.anchorDay)) put({ rec: r, kind: 'bill', at, label: r.amount ? `${r.title}, ${rupees(r.amount)}` : r.title })
    else if (r.type === 'date') {
      const d = new Date(r.date)
      put({ rec: r, kind: 'date', at: (r.yearly ? new Date(year, d.getMonth(), d.getDate()) : d).getTime(), label: r.title })
    } else if (r.type === 'vault' && r.expires && !r.secureSpace) put({ rec: r, kind: 'expiry', at: r.expires, label: `${r.title} expires` })
    else if (isUdhaar(r) && remaining(r) > 0) put({ rec: r, kind: 'udhaar', at: udhaarDueAt(r), label: r.kind === 'lent' ? `${r.person ?? 'Someone'} se ${rupees(remaining(r))} lene hain` : `${r.person ?? 'Someone'} ko ${rupees(remaining(r))} dene hain` })
  }
  for (const list of days.values()) list.sort((a, b) => a.at - b.at)
  return days
}
