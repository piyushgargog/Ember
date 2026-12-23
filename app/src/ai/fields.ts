// Which fields Gemma may change on each kind of record, and how its text becomes a safe value.
// Anything not listed here (ids, history, attachments, sync data, secrets) stays out of its reach.
import type { AnyRecord, Repeat } from '../types'
import { parseQuick } from '../lib/parse'

type Editable = Exclude<AnyRecord, { type: 'vault' }>
type Kind = Editable['type']

const REPEATS: Repeat[] = ['none', 'daily', 'weekly', 'monthly', 'yearly']
const TEXT = 4096

type Coerce = (value: string, record: Editable, now: Date) => { patch: Partial<Editable>; shown: string } | string

const text = (key: string, max = TEXT): Coerce => (v) => {
  const t = v.trim()
  return t && t.length <= max ? { patch: { [key]: t } as Partial<Editable>, shown: t.slice(0, 60) } : 'the text is empty or too long'
}
/** "₹16,000", "16k", "2 hazar", "1.5 lakh" → rupees; NaN when it isn't an amount. */
export function rupees(v: string): number {
  const m = v.toLowerCase().replace(/[₹,]|rs\.?|inr|rupees?|rupaye/g, '').trim().match(/^(-?\d+(?:\.\d+)?)\s*(k|hazar|hazaar|thousand|lakh|lac|l)?$/)
  if (!m) return NaN
  const mult = { k: 1e3, hazar: 1e3, hazaar: 1e3, thousand: 1e3, lakh: 1e5, lac: 1e5, l: 1e5 }[m[2] ?? ''] ?? 1
  return Number(m[1]) * mult
}
const money = (key: string, zeroOk = false): Coerce => (v) => {
  const n = rupees(v)
  return Number.isFinite(n) && (zeroOk ? n >= 0 : n > 0) && n <= 1e9 ? { patch: { [key]: Math.round(n * 100) / 100 } as Partial<Editable>, shown: `₹${n}` } : 'the amount is not clear'
}
const days = (key: string): Coerce => (v) => {
  const n = Number(v.trim())
  return Number.isInteger(n) && n >= 0 && n <= 365 ? { patch: { [key]: n } as Partial<Editable>, shown: `${n} day${n === 1 ? '' : 's'} before` } : 'a number of days from 0 to 365'
}
const oneOf = (key: string, options: readonly string[]): Coerce => (v) => {
  const t = v.trim().toLowerCase()
  return options.includes(t) ? { patch: { [key]: t } as Partial<Editable>, shown: t } : `one of ${options.join(', ')}`
}
const yesNo = (key: string): Coerce => (v) => {
  const t = v.trim().toLowerCase()
  if (/^(true|yes|haan|han|on|1)$/.test(t)) return { patch: { [key]: true } as Partial<Editable>, shown: 'yes' }
  if (/^(false|no|nahi|nahin|off|0)$/.test(t)) return { patch: { [key]: false } as Partial<Editable>, shown: 'no' }
  return 'yes or no'
}
/** A time said in words ("kal 6 baje", "15 jan"); `future` refuses times already gone. */
const when = (key: string, future: boolean): Coerce => (v, r, now) => {
  // "2026-12-25" or "2026-12-25 18:00": an exact date keeps the record's old time when none is given.
  const iso = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/)
  const old = (r as unknown as Record<string, unknown>)[key]
  const keep = typeof old === 'number' ? new Date(old) : undefined
  const at = iso ? new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), iso[4] ? Number(iso[4]) : keep?.getHours() ?? 9, iso[5] ? Number(iso[5]) : keep?.getMinutes() ?? 0).getTime()
    : parseQuick(`${v} reminder`, now).fields.due
  if (typeof at !== 'number') return 'the time is not clear'
  if (future && at <= now.getTime()) return 'that time has passed'
  return { patch: { [key]: at } as Partial<Editable>, shown: new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) }
}
/** "9 AM, 9 PM", "9am aur 21", "09:00" → ["09:00", "21:00"]. */
const clock = (t: string) => {
  // "raat 9 baje" is 21:00, "subah 9" is 09:00.
  const s = t.trim().toLowerCase()
  const pm = /\b(?:pm|raat|shaam|night|evening)\b/.test(s), am = /\b(?:am|subah|morning)\b/.test(s)
  const m = s.replace(/\b(?:am|pm|raat|shaam|night|evening|subah|morning|baje|bje|o'?clock|ko|ke|ka)\b/g, ' ').trim().match(/^(\d{1,2})(?:[:.](\d{2}))?$/)
  if (!m) return
  let h = Number(m[1]); const min = m[2] ?? '00'
  if (pm && h < 12) h += 12
  if (am && h === 12) h = 0
  return h < 24 && Number(min) < 60 ? `${String(h).padStart(2, '0')}:${min}` : undefined
}
const times: Coerce = (v) => {
  const list = v.split(/\s*(?:,|\band\b|\baur\b|;)\s*/i).filter(Boolean).map(clock).filter((t): t is string => !!t)
  return list.length && list.length <= 8 && list.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ? { patch: { times: [...new Set(list)].sort() }, shown: list.join(', ') } : 'times like 09:00, 21:00'
}

export const FIELDS: Record<Kind, Record<string, Coerce>> = {
  task: { title: text('title', 256), notes: text('notes'), due: when('due', true), repeat: oneOf('repeat', REPEATS), priority: oneOf('priority', ['low', 'normal', 'high']), remind: yesNo('remind') },
  bill: { title: text('title', 256), amount: money('amount'), due: when('due', true), repeat: oneOf('repeat', REPEATS), remindDaysBefore: days('remindDaysBefore'), notes: text('notes') },
  expense: { title: text('title', 256), amount: money('amount'), at: when('at', false), category: text('category', 40), kind: oneOf('kind', ['spent', 'income', 'lent', 'borrowed']), person: text('person', 80), dueBy: when('dueBy', true) },
  note: { title: text('title', 256), body: text('body', 20000), pinned: yesNo('pinned') },
  date: { title: text('title', 256), date: when('date', false), kind: oneOf('kind', ['birthday', 'anniversary', 'expiry', 'other']), remindDaysBefore: days('remindDaysBefore'), notes: text('notes') },
  item: { title: text('title', 256), place: text('place', 256), notes: text('notes') },
  med: { name: text('name', 120), dose: text('dose', 80), times, active: yesNo('active'), notes: text('notes') },
}

/** The field list Gemma is told about, e.g. "task: title, notes, due, …". */
export const FIELD_HELP = (Object.keys(FIELDS) as Kind[]).map((k) => `${k}: ${Object.keys(FIELDS[k]).map((f) => f === 'place' ? 'place (where it is kept now)' : f).join(', ')}`).join('; ')

/** Turns Gemma's "set field to value" into a change, or a short reason why not. */
/** Names a small model uses for a field ("time" of a task is its due). */
function alias(type: Kind, field: string, value: string): string {
  const f = field.trim().toLowerCase().replace(/^.*\./, '').replace(/[\s_-]+/g, '')
  const isYesNo = /^(true|false|yes|no|haan|nahi|on|off|1|0)$/i.test(value.trim())
  const time = type === 'date' ? 'date' : type === 'expense' ? 'at' : 'due'
  const map: Record<string, string> = {
    time: time, date: time, when: time, duedate: time, deadline: time, remindat: time, reminder: type === 'bill' || type === 'date' ? 'remindDaysBefore' : time,
    remind: type === 'task' && !isYesNo ? 'due' : 'remind', name: type === 'med' ? 'name' : 'title', title: type === 'med' ? 'name' : 'title',
    note: type === 'note' ? 'body' : 'notes', notes: type === 'note' ? 'body' : 'notes', text: type === 'note' ? 'body' : 'notes', remindbefore: 'remindDaysBefore', reminddaysbefore: 'remindDaysBefore',
    dose: 'dose', times: 'times', active: 'active', amount: 'amount', category: 'category', repeat: 'repeat', priority: 'priority', place: 'place', person: 'person', kind: 'kind', pinned: 'pinned', pin: 'pinned', body: 'body', dueby: 'dueBy', due: time === 'due' ? 'due' : time, at: 'at',
  }
  return Object.hasOwn(map, f) ? map[f] : field
}

export function setField(record: Editable, field: string, value: string, now = new Date()): { patch: Partial<Editable>; shown: string } | string {
  field = alias(record.type, field, value)
  // Only Ember's own fields: "constructor" would find JavaScript's.
  const coerce = Object.hasOwn(FIELDS[record.type], field) ? FIELDS[record.type][field] : undefined
  if (!coerce) return `a ${record.type} has no "${field}" to change`
  const out = coerce(value, record, now)
  if (typeof out === 'string') return out
  // A new time clears an old snooze, so the reminder rings at the new time.
  if (field === 'due' && (record.type === 'task' || record.type === 'bill')) out.patch = { ...out.patch, snoozedUntil: undefined, anchorDay: undefined } as Partial<Editable>
  return out
}

// ---------- app settings Gemma may change (checked here, applied in appActions) ----------
export const SETTING_LABEL = {
  morningTime: 'Morning brief', nightTime: 'Night review', monthlyBudget: 'Monthly budget', phoneBackup: 'Phone backup', smsAuto: 'Auto-read SMS',
} as const

export type Parsed = { value: string | number | boolean; shown: string } | string

export function parseSetting(key: keyof typeof SETTING_LABEL, raw: string): Parsed {
  const v = raw.trim().toLowerCase()
  switch (key) {
    case 'morningTime': case 'nightTime': {
      const m = v.match(/^(\d{1,2}):(\d{2})$/)
      const h = m ? Number(m[1]) : NaN, min = m ? Number(m[2]) : NaN
      return h >= 0 && h < 24 && min >= 0 && min < 60 ? { value: `${String(h).padStart(2, '0')}:${m![2]}`, shown: `${String(h).padStart(2, '0')}:${m![2]}` } : 'a time like 08:00'
    }
    case 'monthlyBudget': {
      const n = rupees(v)
      return Number.isFinite(n) && n >= 0 && n <= 1e8 ? { value: Math.round(n), shown: n ? `₹${Math.round(n)}` : 'removed' } : 'an amount in rupees'
    }
    case 'phoneBackup': case 'smsAuto':
      if (/^(true|yes|haan|on|1)$/.test(v)) return { value: true, shown: 'on' }
      if (/^(false|no|nahi|off|0)$/.test(v)) return { value: false, shown: 'off' }
      return 'on or off'
  }
}

