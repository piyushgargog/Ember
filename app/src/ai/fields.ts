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
  return t && t.length <= max ? { patch: { [key]: t } as Partial<Editable>, shown: t.slice(0, 60) } : 'text khaali ya bahut lamba'
}
const money = (key: string, zeroOk = false): Coerce => (v) => {
  const n = Number(v.replace(/[₹,\s]|rs\.?|inr/gi, ''))
  return Number.isFinite(n) && (zeroOk ? n >= 0 : n > 0) && n <= 1e9 ? { patch: { [key]: Math.round(n * 100) / 100 } as Partial<Editable>, shown: `₹${n}` } : 'amount samajh nahi aaya'
}
const days = (key: string): Coerce => (v) => {
  const n = Number(v.trim())
  return Number.isInteger(n) && n >= 0 && n <= 365 ? { patch: { [key]: n } as Partial<Editable>, shown: `${n} din pehle` } : 'din ki ginti 0 se 365'
}
const oneOf = (key: string, options: readonly string[]): Coerce => (v) => {
  const t = v.trim().toLowerCase()
  return options.includes(t) ? { patch: { [key]: t } as Partial<Editable>, shown: t } : `${options.join(', ')} mein se ek`
}
const yesNo = (key: string): Coerce => (v) => {
  const t = v.trim().toLowerCase()
  if (/^(true|yes|haan|han|on|1)$/.test(t)) return { patch: { [key]: true } as Partial<Editable>, shown: 'haan' }
  if (/^(false|no|nahi|nahin|off|0)$/.test(t)) return { patch: { [key]: false } as Partial<Editable>, shown: 'nahi' }
  return 'haan ya nahi'
}
/** A time said in words ("kal 6 baje", "15 jan"); `future` refuses times already gone. */
const when = (key: string, future: boolean): Coerce => (v, _r, now) => {
  const at = parseQuick(`${v} reminder`, now).fields.due
  if (typeof at !== 'number') return 'time samajh nahi aaya'
  if (future && at <= now.getTime()) return 'ye time nikal chuka hai'
  return { patch: { [key]: at } as Partial<Editable>, shown: new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) }
}
const times: Coerce = (v) => {
  const list = v.split(/[,\s]+/).filter(Boolean)
  return list.length && list.length <= 8 && list.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ? { patch: { times: [...new Set(list)].sort() }, shown: list.join(', ') } : 'times jaise 09:00, 21:00'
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
export const FIELD_HELP = (Object.keys(FIELDS) as Kind[]).map((k) => `${k}: ${Object.keys(FIELDS[k]).join(', ')}`).join('; ')

/** Turns Gemma's "set field to value" into a change, or a short reason why not. */
export function setField(record: Editable, field: string, value: string, now = new Date()): { patch: Partial<Editable>; shown: string } | string {
  const coerce = FIELDS[record.type][field]
  if (!coerce) return `${record.type} mein "${field}" nahi badal sakte`
  const out = coerce(value, record, now)
  if (typeof out === 'string') return out
  // A new time clears an old snooze, so the reminder rings at the new time.
  if (field === 'due' && (record.type === 'task' || record.type === 'bill')) out.patch = { ...out.patch, snoozedUntil: undefined, anchorDay: undefined } as Partial<Editable>
  return out
}
