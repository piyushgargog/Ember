import type { AnyRecord, Bill, ImpDate, Med, Repeat, Task } from '../types'
import { useVault } from '../store/vault'
import { toast } from '../components/ui'

export function nextOccurrence(ms: number, repeat: Repeat, after = Date.now(), anchorDay?: number): number {
  if (repeat === 'none') return ms
  const base = new Date(ms)
  // Step from the original date each time so "31st" stays the 31st (or the month's last day),
  // instead of drifting to the 3rd after February.
  // new Date(y, …) turns years 0–99 into 1900–1999; setFullYear does not.
  const local = (y: number, mo: number, d: number) => { const x = new Date(0); x.setFullYear(y, mo, d); x.setHours(base.getHours(), base.getMinutes(), 0, 0); return x }
  const at = (n: number) => {
    if (repeat === 'daily') return local(base.getFullYear(), base.getMonth(), base.getDate() + n)
    if (repeat === 'weekly') return local(base.getFullYear(), base.getMonth(), base.getDate() + 7 * n)
    const y = base.getFullYear() + (repeat === 'yearly' ? n : 0), mo = base.getMonth() + (repeat === 'monthly' ? n : 0)
    const last = local(y, mo + 1, 0).getDate()
    return local(y, mo, Math.min(anchorDay ?? base.getDate(), last))
  }
  // Jump near `after` first (one step short, for DST and month lengths), so a date from long ago cannot freeze the app.
  const A = new Date(after)
  const gap = repeat === 'daily' ? Math.floor((after - ms) / 864e5)
    : repeat === 'weekly' ? Math.floor((after - ms) / (7 * 864e5))
      : repeat === 'monthly' ? (A.getFullYear() - base.getFullYear()) * 12 + A.getMonth() - base.getMonth()
        : A.getFullYear() - base.getFullYear()
  let n = Number.isFinite(gap) ? Math.max(1, gap - 1) : 1
  while (at(n).getTime() <= after && n < 1e7) n++
  return at(n).getTime()
}

/** Next yearly occurrence (or the date itself) of an important date, at 00:00. */
export function dateOccurrence(r: ImpDate, now = Date.now()): number {
  const d = new Date(r.date)
  if (!r.yearly) return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  const occ = new Date(today.getFullYear(), d.getMonth(), d.getDate())
  if (occ < today) occ.setFullYear(occ.getFullYear() + 1)
  return occ.getTime()
}

export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const save = (r: AnyRecord) => useVault.getState().save(r)

export async function completeTask(t: Task, expectedUpdatedAt?: number) {
  const options = { expectedUpdatedAt }
  if (t.repeat !== 'none' && t.due) { const anchorDay = t.anchorDay ?? new Date(t.due).getDate(); return useVault.getState().save({ ...t, anchorDay, due: nextOccurrence(t.due, t.repeat, Date.now(), anchorDay), snoozedUntil: undefined }, options) }
  return useVault.getState().save({ ...t, done: true, doneAt: Date.now(), snoozedUntil: undefined }, options)
}
/**
 * After a change, offer to put the record back as it was. The undo is refused if the record
 * changed again in the meantime (another device, a reminder action), so nothing newer is lost.
 */
export function offerUndo(text: string, before: AnyRecord) {
  const after = useVault.getState().records[before.id]
  if (!after) return toast(text)
  toast(text, false, { label: 'Undo', run: () => {
    useVault.getState().save(before, { expectedUpdatedAt: after.updatedAt })
      .then(() => toast('Undone'), () => toast('It changed since then, so it was left as it is.', true))
  } })
}
export async function completeWithUndo(t: Task) {
  await completeTask(t)
  offerUndo(t.every ? 'Reminders stopped' : t.repeat !== 'none' && t.due ? 'Done. Next one scheduled' : 'Marked done', t)
}
export async function payBillWithUndo(b: Bill) {
  await payBill(b)
  offerUndo('Marked paid', b)
}
export async function payBill(b: Bill, amount = b.amount) {
  const history = [...b.history, { paidAt: Date.now(), amount, forDue: b.due }]
  if (b.repeat === 'none') return save({ ...b, history, deletedAt: undefined, snoozedUntil: undefined, due: b.due, remindDaysBefore: -1 })
  const anchorDay = b.anchorDay ?? new Date(b.due).getDate()
  return save({ ...b, history, anchorDay, due: nextOccurrence(b.due, b.repeat, b.due, anchorDay), snoozedUntil: undefined })
}
export async function ackDate(r: ImpDate) { return save({ ...r, ackedFor: dateOccurrence(r), snoozedUntil: undefined }) }
export async function takeMed(m: Med, slot: string) { return save({ ...m, taken: { ...m.taken, [slot]: Date.now() } }) }
export async function snooze(r: AnyRecord, minutes: number) { return save({ ...r, snoozedUntil: Date.now() + minutes * 60000 }) }
