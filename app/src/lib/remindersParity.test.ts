// The Rust core (rust/core) ports the reminder, record-action and search logic of these files.
//  - EMBER_WRITE_FIXTURES=1 writes rust/core/tests/fixtures/reminders.json, which `cargo test -p ember-core` replays.
//  - Without it, this checks that the TypeScript still gives what the committed file says.
// Every record here is made up.
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, expect, test, vi } from 'vitest'

const { store } = vi.hoisted(() => {
  process.env.TZ = 'Asia/Kolkata'
  return { store: { records: {} as Record<string, unknown>, saved: [] as unknown[], toasts: [] as string[] } }
})
vi.mock('../store/vault', () => ({
  useVault: { getState: () => ({ records: store.records, save: async (r: unknown) => { store.saved.push(JSON.parse(JSON.stringify(r))) } }) },
  onRecordSaved: () => () => {},
}))
vi.mock('./toast', () => ({ toast: (text: string) => { store.toasts.push(text) } }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('../sync/reminderPush', () => ({ protectPushedAlarms: async () => new Set(), recentlyPushedTasks: async () => new Set() }))
vi.mock('../db/db', () => ({ getMeta: async () => undefined, setMeta: async () => {} }))

import type { AnyRecord, Bill, ImpDate, Med, Repeat, Task, VaultItem } from '../types'
import { ackDate, completeWithUndo, dateOccurrence, dayKey, nextOccurrence, payBill, payBillWithUndo, snooze, takeMed } from './actions'
import { monthAgenda } from './agenda'
import { everyLabel, everySlots, withWindow, type Every } from './every'
import { expiresIn, expiringSoon, expiryAlertsFor, expiryReminderAt, type Expiring } from './expiry'
import { money } from './format'
import { passwordIssues, weakPassword } from './passwordHealth'
import { act, alertsFor, dueNow, newlySyncedDueTasks } from './reminders'
import { searchRecords } from './search'
import { billKeys, findSubscriptions, merchantKey } from './subscriptions'
import { applyRepayment, balances, isUdhaar, planRepayment, remaining, udhaarDueAt, type Udhaar } from './udhaar'

const FILE = new URL('../../../rust/core/tests/fixtures/reminders.json', import.meta.url)
const DAY = 864e5, HOUR = 36e5, MIN = 6e4
const HOME = 'Asia/Kolkata', DST = 'America/New_York'

let seed = 0x5eed
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1))
const pick = <T,>(list: readonly T[]) => list[int(0, list.length - 1)]
const chance = (p: number) => random() < p
const maybe = <T,>(p: number, value: () => T) => (chance(p) ? value() : undefined)

const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime()
/** A time near `now`, often exactly on an edge. */
const near = (now: number, days = 40) => chance(0.2)
  ? now + pick([0, 1, -1, -DAY, -DAY + 1, DAY, -5 * MIN, 2 * DAY])
  : now + int(-days * 24 * 60, days * 24 * 60) * MIN

const TITLES = ['Gym', 'Bijli ka bill', 'Netflix', 'Paid to NETFLIX COM 4421', 'दूध लाना', 'Maa ki dawai 😀', 'Rent', 'Passport renew', 'chai "quote" \\ x', 'Jio recharge', 'Ramesh Kirana Store', 'blue folder']
const PEOPLE = ['Rahul', 'rahul', ' Rahul ', 'Amit', 'Neha', 'राहुल', 'Om Prakash', '', 'maine']
const AMOUNTS = [0.1, 0.2, 0.3, 80, 80.55, 199, 200, 500, 1200, 15000, 123456.789, 1.005, 2.675, 33.33]
const PASSWORDS = ['abc', 'password123', 'Qwerty', 'qwertyuiop99', '1234567890', 'aaaaaaaaaaaaaa', 'sunshinebeach', 'Tr4in-Lamp-Oven', 'correct horse battery staple', 'k9#Lm2$pQz', '😀😀😀😀', 'पासवर्ड१२३४', 'aB3defgh', 'abcdefgh123', '987654321', 'iloveyou\n', '']
const REPEATS: Repeat[] = ['none', 'none', 'daily', 'weekly', 'monthly', 'yearly']

function every(now: number): Every {
  const [from, to] = pick([['08:00', '22:00'], ['09:00', '21:00'], ['00:00', '24:00'], ['22:00', '02:00'], ['13:30', '17:45'], [undefined, undefined], ['10:00', undefined]] as const)
  return { minutes: pick([60, 60, 90, 120, 240, 45, 30, 15, 10, 61]), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(chance(0.3) ? { lastAck: near(now, 1) } : {}) }
}

function record(id: string, now: number): AnyRecord {
  const created = chance(0.1) ? near(now, 1) : now - int(2, 400) * DAY
  const base = {
    id, createdAt: created, updatedAt: created + int(0, 3) * 1000,
    deletedAt: maybe(0.07, () => near(now, 5)), snoozedUntil: maybe(0.15, () => near(now, 3)),
    ...(chance(0.1) ? { fromTheFuture: { keep: [1, null, 'x'] } } : {}),
  }
  const title = pick(TITLES), notes = maybe(0.3, () => pick(TITLES))
  const type = pick(['task', 'task', 'task', 'bill', 'bill', 'date', 'vault', 'expense', 'expense', 'expense', 'med', 'note', 'item'] as const)
  const out = ((): Record<string, unknown> => {
    switch (type) {
      case 'task': {
        const interval = chance(0.25)
        return { ...base, type, title, notes, due: maybe(0.9, () => near(now)), remind: chance(0.85), repeat: pick(REPEATS), priority: pick(['low', 'normal', 'high']), done: chance(0.2), every: interval ? every(now) : undefined, anchorDay: maybe(0.1, () => int(28, 31)) }
      }
      case 'bill': return { ...base, type, title, amount: maybe(0.8, () => (chance(0.1) ? 0 : pick(AMOUNTS))), due: near(now), repeat: pick(REPEATS), remindDaysBefore: pick([-1, 0, 1, 1, 3, 7]), history: chance(0.3) ? [{ paidAt: now - 30 * DAY, amount: pick(AMOUNTS), forDue: now - 30 * DAY }] : [], notes, anchorDay: maybe(0.2, () => int(28, 31)) }
      case 'date': {
        const d = new Date(chance(0.5) ? near(now, 12) : near(now, 400))
        const date = chance(0.1) ? local(2000, 2, 29) : local(chance(0.5) ? d.getFullYear() - int(0, 30) : d.getFullYear(), d.getMonth() + 1, d.getDate())
        const yearly = chance(0.7)
        const ackedFor = maybe(0.25, () => dateOccurrence({ date, yearly } as ImpDate, now - 2 * DAY))
        return { ...base, type, title, date, kind: pick(['birthday', 'anniversary', 'expiry', 'other']), yearly, remindDaysBefore: pick([0, 1, 3, 7]), ackedFor, notes }
      }
      case 'vault': {
        const expires = maybe(0.75, () => near(now, 100))
        return { ...base, type, title, kind: pick(['login', 'document']), username: maybe(0.5, () => pick(['piyush', 'a@b.com'])), password: maybe(0.7, () => pick(PASSWORDS)), url: maybe(0.3, () => 'https://example.com'), number: maybe(0.3, () => 'Z1234567'), attachments: [], expires, expiryNoticeDays: maybe(0.3, () => pick([0, 7, 90, 30.5])), expiryAckedFor: maybe(0.15, () => expires ?? 1), secureSpace: maybe(0.1, () => ({ v: 1, entryId: 'x', box: { n: 'n', c: 'c' } })) }
      }
      case 'expense': {
        const kind = pick(['spent', 'spent', 'lent', 'lent', 'borrowed', 'income'])
        const at = now - int(0, chance(0.5) ? 10 : 100) * DAY - int(0, 600) * MIN
        const amount = pick(AMOUNTS)
        return { ...base, type, title, amount, at, category: pick(['Bills', 'Udhaar', 'Food']), kind, person: maybe(0.85, () => pick(PEOPLE)), settled: maybe(0.3, () => chance(0.3)), dueBy: maybe(0.3, () => near(now, 5)), repaid: maybe(0.3, () => (chance(0.5) ? [{ at, amount: 0.1 }, { at, amount: 0.2 }] : [{ at, amount: pick(AMOUNTS) }])) }
      }
      case 'med': {
        const times = pick([['09:00'], ['09:00', '21:00'], ['00:00', '14:00', '23:59'], ['9:5'], ['14:00']])
        const taken: Record<string, number> = {}
        for (const t of times) for (const d of [-1, 0, 1]) if (chance(0.25)) taken[`${dayKey(new Date(now + d * DAY))} ${t}`] = now - HOUR
        return { ...base, type, name: title, dose: maybe(0.5, () => '5mg'), times, active: chance(0.85), taken, notes }
      }
      case 'note': return { ...base, type, title, body: pick(TITLES), checklist: chance(0.5) ? [{ id: 'c', text: pick(TITLES), done: false }] : [], tags: chance(0.5) ? ['travel', 'घर'] : [], attachments: [], secret: maybe(0.3, () => true) }
      default: return { ...base, type: 'item', title, place: pick(['Blue drawer', 'अलमारी']), notes, attachments: [] }
    }
  })()
  return JSON.parse(JSON.stringify(out)) as AnyRecord
}

const QUERIES = ['blue', 'blue folder', 'netflix', 'rahul', 'दूध', 'BILL', 'piyush', 'a', '  ', 'gym task', 'travel', 'undefined']
const SAID = ['Rahul paid me back 200', 'rahul returned 200', 'I paid back Amit 100', 'Rahul ne 200 wapas kiye', 'rahul ne paise wapas de diye', 'maine Amit ko 300 wapas kar diye', 'got 100 back from rahul', 'Neha ne ₹1,000 lautaye', 'paid back amit rs. 50', 'paid neha 0 back', 'Rahul ko 500 diye', 'usne 20 wapas kiye', '  Amit   ne 0.5 rupees returned ', 'amit ko return kiya']

const keyOf = (a: { key: string; at: number }) => [a.key, a.at]

/** Runs one change and returns the record it saved, or null when it saved nothing. */
async function saved(change: () => Promise<unknown>) {
  store.saved = []
  await change()
  return store.saved[0] ?? null
}

interface Options { now: number; span?: [number, number]; month?: [number, number]; full?: boolean }

async function run(name: string, records: AnyRecord[], { now, span, month, full }: Options) {
  vi.setSystemTime(now)
  store.records = Object.fromEntries(records.map((r) => [r.id, r]))
  const [from, to] = span ?? [now - DAY, now + DAY]
  const alerts = alertsFor(records, from, to)
  const incoming = records.filter((_, i) => full || i % 2 === 0).map((r) => r.id)
  const udhaar = records.filter(isUdhaar) as Udhaar[]
  const d = new Date(now)
  const [year, mon] = month ?? (chance(0.7) ? [d.getFullYear(), d.getMonth() + 1] : [d.getFullYear(), d.getMonth() + 1 + int(1, 14)])
  const agendaYear = year + Math.floor((mon - 1) / 12), agendaMonth = ((mon - 1) % 12) + 1

  const changes: unknown[] = []
  const all = full ? records : [pick(records), pick(records)]
  for (const r of all) {
    const own: [string, unknown, () => Promise<unknown>][] = [['snooze', 15, () => snooze(r, 15)]]
    if (r.type === 'bill') own.push(['pay', null, () => payBill(r as Bill)], ['pay', 99.5, () => payBill(r as Bill, 99.5)], ['payUndo', null, () => payBillWithUndo(r as Bill)])
    if (r.type === 'date') own.push(['ack', null, () => ackDate(r as ImpDate)])
    if (r.type === 'med') { const slot = `${dayKey(d)} ${(r as Med).times[0]}`; own.push(['take', slot, () => takeMed(r as Med, slot)]) }
    if (r.type === 'task') own.push(['complete', null, () => completeWithUndo(r as Task)])
    for (const [op, arg, change] of full ? own : [own[own.length - 1]]) {
      store.toasts = []
      const after = await saved(change)
      changes.push([op, r.id, arg, after, store.toasts[0] ?? null])
    }
  }
  const acts: unknown[] = []
  const targets = full ? alerts.slice(0, 8) : alerts.length ? [pick(alerts)] : []
  for (const alert of targets) for (const action of full ? (['done', 'snooze15', 'snooze60', 'stop'] as const) : [pick(['done', 'done', 'done', 'snooze15', 'snooze60', 'stop'] as const)]) {
    acts.push([alert, action, await saved(() => act(alert, action))])
  }

  return {
    name, now, from, to, records,
    alerts,
    due: dueNow(records, now).map(keyOf),
    synced: [incoming, newlySyncedDueTasks(alerts, new Set(incoming), now).map(keyOf)],
    expiring: expiringSoon(records, now).map((r) => r.id),
    expiryAlerts: expiryAlertsFor(records).map((r) => [r.id, expiryReminderAt(r as Expiring), expiresIn((r as Expiring).expires, now)]),
    udhaar: udhaar.map((x) => [x.id, remaining(x), udhaarDueAt(x)]),
    balances: balances(records).map((b) => [b.person, b.owesYou, b.youOwe, b.entries.map((e) => e.id)]),
    repay: (full ? SAID : udhaar.length ? [pick(SAID), pick(SAID)] : []).map((input) => {
      const plan = planRepayment(input, records)
      return [input, plan ? [plan.person, plan.kind, plan.amount, plan.open, plan.entries.map((e) => e.id)] : null]
    }),
    applied: udhaar.length ? (full ? [0.1, 200, 1e9, 0] : [pick([0.3, 100, 250.5, 100000])]).map((amount) => [amount, applyRepayment(udhaar, amount, now)]) : [],
    agenda: [agendaYear, agendaMonth, [...monthAgenda(records, agendaYear, agendaMonth - 1)].sort((a, b) => a[0] - b[0])
      .map(([day, items]) => [day, items.map((i) => [i.rec.id, i.kind, i.at, i.label, !!i.done])])],
    subs: findSubscriptions(records, billKeys(records), now),
    billKeys: [...billKeys(records)].sort(),
    search: (full ? QUERIES : [pick(QUERIES), pick(QUERIES)]).map((q) => [q, searchRecords(store.records as Record<string, AnyRecord>, q, full ? 3 : 40).map((r) => r.id), full ? 3 : 40]),
    passwords: [...passwordIssues(records.filter((r) => r.type === 'vault') as VaultItem[])],
    changes,
    acts,
  }
}

// ---------- Hand-written edge cases ----------
const NOW = local(2026, 12, 23, 14, 0)
let n = 0
const make = (type: string, fields: Record<string, unknown>) =>
  ({ id: `h${n++}`, type, createdAt: NOW - 100 * DAY, updatedAt: NOW - DAY, ...fields }) as unknown as AnyRecord
const task = (fields: Record<string, unknown>) => make('task', { title: 'Task', remind: true, repeat: 'none', priority: 'normal', done: false, ...fields })
const bill = (fields: Record<string, unknown>) => make('bill', { title: 'Rent', due: NOW, repeat: 'monthly', remindDaysBefore: 1, history: [], ...fields })
const day = (fields: Record<string, unknown>) => make('date', { title: 'Maa', kind: 'birthday', yearly: true, remindDaysBefore: 1, date: local(1970, 12, 24), ...fields })
const doc = (fields: Record<string, unknown>) => make('vault', { title: 'Passport', kind: 'document', attachments: [], ...fields })
const money_ = (kind: string, fields: Record<string, unknown>) => make('expense', { title: `${kind} x`, amount: 500, kind, person: 'Rahul', at: NOW - 10 * DAY, category: 'Udhaar', ...fields })
const med = (fields: Record<string, unknown>) => make('med', { name: 'BP', times: ['09:00', '14:00', '21:00'], active: true, taken: {}, ...fields })

function handWritten(): [string, AnyRecord[], Options][] {
  return [
    ['empty', [], { now: NOW, full: true }],
    ['tasks', [
      task({ due: NOW }), task({ due: NOW + 1 }), task({ due: NOW - 5 * MIN, priority: 'high' }), task({ due: NOW - 5 * MIN - 1 }),
      task({ due: NOW - DAY }), task({ due: NOW - DAY + 1 }), task({ due: NOW - 60 * DAY }), task({ due: 0 }), task({}), task({ due: NOW, remind: false }),
      task({ due: NOW - MIN, snoozedUntil: NOW + 15 * MIN }), task({ due: NOW - 3 * DAY, snoozedUntil: NOW - 2 * DAY }), task({ due: NOW - DAY, snoozedUntil: NOW - HOUR }),
      task({ due: local(2026, 1, 31, 9), repeat: 'monthly' }), task({ due: local(2024, 2, 29, 9), repeat: 'yearly' }), task({ due: local(2026, 12, 1, 7, 30), repeat: 'weekly' }),
      task({ due: local(1970, 1, 1, 7), repeat: 'daily' }), task({ due: NOW + 40 * DAY, repeat: 'daily' }), task({ due: NOW, done: true, doneAt: NOW }), task({ due: NOW, deletedAt: NOW }),
    ], { now: NOW, full: true }],
    ['intervals', [
      task({ every: { minutes: 60, from: '09:00', to: '21:00' } }), task({ every: { minutes: 60 } }),
      task({ every: { minutes: 15, from: '00:00', to: '24:00' }, snoozedUntil: NOW + HOUR }),
      task({ every: { minutes: 120, from: '22:00', to: '02:00', lastAck: NOW - DAY } }), task({ every: { minutes: 90, from: '13:00', to: '14:30', lastAck: NOW } }),
      task({ every: { minutes: 14 } }), task({ every: { minutes: 60 }, done: true }), task({ every: { minutes: 60 }, createdAt: NOW + 3 * HOUR }),
    ], { now: NOW, full: true }],
    ['ten days of intervals', [task({ every: { minutes: 30, from: '00:00', to: '24:00' } }), task({ every: { minutes: 240 } })], { now: NOW, span: [NOW - DAY, NOW + 10 * DAY] }],
    ['bills', [
      bill({ due: NOW + 2 * DAY, amount: 0 }), bill({ due: NOW, amount: 15000 }), bill({ due: NOW - 40 * DAY, amount: 80.55, anchorDay: 31 }),
      bill({ due: local(2026, 1, 31, 10), repeat: 'monthly' }), bill({ due: NOW, repeat: 'none', deletedAt: NOW - DAY, snoozedUntil: NOW + DAY, amount: 0.30000000000000004 }),
      bill({ due: NOW, remindDaysBefore: -1 }), bill({ due: NOW + 9 * DAY, repeat: 'weekly', remindDaysBefore: 10, title: 'बिजली' }),
      bill({ due: local(2024, 2, 29, 8), repeat: 'yearly', amount: 1234567.891 }), bill({ due: local(2026, 9, 5), repeat: 'daily', amount: 1e21 }),
    ], { now: NOW, full: true }],
    ['dates', [
      day({}), day({ date: local(1970, 12, 23), remindDaysBefore: 0 }), day({ date: local(1970, 12, 21) }), day({ date: local(1970, 12, 20) }),
      day({ ackedFor: local(2026, 12, 24) }), day({ date: local(2000, 2, 29) }), day({ date: local(2026, 9, 1, 18), yearly: false, kind: 'other' }),
      day({ date: local(2027, 1, 1), yearly: false, kind: 'expiry', remindDaysBefore: 30 }), day({ date: local(1990, 9, 15), snoozedUntil: NOW + DAY }),
    ], { now: NOW, full: true, month: [2027, 2] }],
    ['29 February after it has passed, before a leap year', [day({ date: local(2000, 2, 29) })], { now: local(2027, 3, 5, 9), full: true, month: [2027, 3] }],
    ['29 February in a leap year', [day({ date: local(2000, 2, 29) })], { now: local(2028, 3, 5, 9), full: true, month: [2028, 2] }],
    ['documents', [
      doc({ expires: NOW + 30 * DAY }), doc({ expires: local(2027, 3, 1), expiryNoticeDays: 90 }), doc({ expires: NOW - 30 * DAY }), doc({ expires: NOW - 30 * DAY + 1 }),
      doc({ expires: NOW - DAY }), doc({ expires: NOW }), doc({ expires: NOW + 13 * DAY }), doc({ expires: NOW + 14 * DAY }), doc({ expires: NOW + 59 * DAY }), doc({ expires: local(2027, 9, 9) }),
      doc({ expires: NOW + DAY, expiryAckedFor: NOW + DAY }), doc({ expires: NOW + DAY, secureSpace: { v: 1, entryId: 'x', box: {} } }), doc({ expires: 0 }), doc({ password: 'qwerty' }),
      doc({ expires: NOW + DAY, expiryNoticeDays: null }),
    ], { now: NOW, full: true }],
    ['udhaar', [
      money_('lent', {}), money_('lent', { person: ' rahul ', amount: 0.3, repaid: [{ at: NOW, amount: 0.1 }] }), money_('lent', { amount: 0.1, at: NOW - 20 * DAY }),
      money_('lent', { amount: 0.2, at: NOW - 30 * DAY }), money_('borrowed', { person: 'Amit', amount: 300 }), money_('borrowed', { person: 'Amit', amount: 80.55, dueBy: NOW - HOUR }),
      money_('lent', { person: 'Neha', settled: true }), money_('lent', { person: undefined, amount: 70 }), money_('lent', { person: '  ', amount: 30 }),
      money_('lent', { person: 'Om', deletedAt: NOW }), money_('lent', { person: 'Zed', repaid: [{ at: NOW, amount: 900 }] }), money_('spent', {}),
    ], { now: NOW, full: true }],
    ['medicines', [
      med({ dose: '5mg', taken: { '2026-12-23 09:00': NOW } }), med({ createdAt: NOW - MIN, times: ['13:59', '14:00', '14:01'] }),
      med({ createdAt: NOW, snoozedUntil: NOW + 30 * MIN }), med({ active: false }), med({ times: [] }), med({ times: ['9:5', '24:00', '25:30'] }),
    ], { now: NOW, full: true }],
    ['subscriptions and search', [
      ...[9, 10, 11].map((m) => money_('spent', { title: 'Rent', amount: m === 11 ? 15500 : 15000, at: local(2026, m + 1, 1) })),
      ...[10, 11].map((m) => money_('spent', { title: 'Paid to NETFLIX COM', amount: 199, at: local(2026, m + 1, 12) })),
      ...[10, 11].map((m) => money_('spent', { title: 'Chai', amount: 20, at: local(2026, m + 1, 3) })),
      make('note', { title: 'Passport', body: 'In the blue folder', checklist: [], tags: ['travel'], attachments: [] }),
      make('note', { title: 'Diary', body: 'blue mood', checklist: [], tags: [], attachments: [], secret: true }),
      make('item', { title: 'Spare keys', place: 'Blue drawer', attachments: [] }),
      doc({ title: 'Bank', username: 'piyush', password: 'blue-Sky-77', url: 'https://bank.example' }), doc({ title: 'Mail', password: 'blue-Sky-77' }), doc({ title: 'Shop', password: 'qwerty' }),
    ], { now: NOW, full: true }],
    ['month end', [task({ due: local(2026, 1, 31, 23, 50), repeat: 'monthly' }), bill({ due: local(2026, 1, 31), amount: 199 }), med({ times: ['23:59', '00:00'] })], { now: local(2026, 1, 31, 23, 50), full: true, month: [2026, 2] }],
  ]
}

function daylightSaving(): [string, AnyRecord[], Options][] {
  return [local(2027, 3, 14, 0, 30), local(2027, 3, 13, 23, 0), local(2026, 11, 1, 0, 30), local(2026, 10, 31, 23, 0)].map((now, i) => {
    const d = new Date(now)
    return [`daylight saving ${i}`, [
      task({ due: local(d.getFullYear(), d.getMonth() + 1, d.getDate() - 1, 2, 30), repeat: 'daily' }),
      task({ due: local(d.getFullYear(), d.getMonth() + 1, d.getDate() - 7, 1, 30), repeat: 'weekly' }),
      task({ every: { minutes: 30, from: '00:00', to: '04:00' } }), med({ times: ['01:30', '02:30', '03:00'] }),
      bill({ due: local(d.getFullYear(), d.getMonth() + 1, d.getDate() + 1, 2, 15), repeat: 'daily' }),
      day({ date: local(1990, d.getMonth() + 1, d.getDate() + 1), remindDaysBefore: 1 }),
      doc({ expires: local(d.getFullYear(), d.getMonth() + 2, d.getDate()) }), money_('lent', { at: now - 7 * DAY }),
    ], { now, full: true }]
  })
}

// ---------- Single functions over many inputs ----------
function single() {
  const amounts = [0, -0, 1, 10, 100, 1000, 10000, 100000, 1234567, 123456789.5, 0.005, 0.015, 1.005, 2.675, 0.1 + 0.2, 99.999, 999.995, -0.001, -1234.5, 1e21, 1e-7, NaN, Infinity,
    ...Array.from({ length: 80 }, () => int(-5e8, 5e8) / pick([1, 100, 1000, 7]))]
  const words = ['paid', 'to', 'upi', 'netflix', 'NETFLIX', 'com', '4421', 'amazon', 'prime', 'a', 'ramesh', 'kirana', 'subscription', 'autopay', 'दूध', 'swiggy', 'one', '-', '*', 'vi', 'act']
  const occurrences = Array.from({ length: 150 }, () => {
    const now = local(int(2024, 2030), int(1, 12), int(1, 31), int(0, 23), int(0, 59))
    const date = chance(0.25) ? local(pick([1996, 2000, 2024]), 2, 29) : local(int(1950, 2030), int(1, 12), int(1, 31))
    const yearly = chance(0.8)
    return [date, yearly, now, dateOccurrence({ date, yearly } as ImpDate, now)]
  })
  const next = Array.from({ length: 300 }, () => {
    const ms = local(int(chance(0.05) ? 1971 : 2023, 2027), int(1, 12), chance(0.3) ? int(28, 31) : int(1, 28), int(0, 23), int(0, 59)) + pick([0, 0, 12345])
    const after = chance(0.1) ? ms : local(int(2024, 2030), int(1, 12), int(1, 31), int(0, 23), int(0, 59))
    const repeat = pick(REPEATS)
    const anchor = chance(0.4) ? int(1, 31) : null
    return [ms, repeat, after, anchor, nextOccurrence(ms, repeat, after, anchor ?? undefined)]
  })
  const slots = Array.from({ length: 80 }, () => {
    const e = chance(0.1) ? { minutes: pick([60, 120]), from: pick(['24:00', '12:00', '23:45']), to: pick(['00:00', '12:00', '00:15']) } : every(NOW)
    const start = near(NOW, 3), end = start + int(0, 40) * HOUR, max = pick([150, 150, 3, 0])
    return [e, start, end, max, everySlots(e, start, end, max), everyLabel(e), everyLabel(withWindow(e)), withWindow(e)]
  })
  const expiry = Array.from({ length: 80 }, () => {
    const now = local(2026, int(1, 12), int(1, 28), int(0, 23), int(0, 59)), ms = now + int(-100, 400) * DAY + int(-600, 600) * MIN
    return [ms, now, expiresIn(ms, now)]
  })
  // Payments a month or so apart, so that runs long enough to be suggested actually happen.
  const subscriptions = Array.from({ length: 60 }, (_, k) => {
    const now = local(2026, int(1, 12), int(1, 28), 12)
    const d = new Date(now)
    const records = pick([['Rent', 'rent'], ['Netflix', 'Paid to NETFLIX COM 4421'], ['Chai Point', 'chai point'], ['Jio recharge', 'JIO']]).flatMap((title, t) => {
      const base = pick([199, 200, 15000])
      return Array.from({ length: int(1, 4) }, (_, m) => ({
        id: `s${k}-${t}-${m}`, type: 'expense', kind: 'spent', title: chance(0.8) ? title : title.toUpperCase(), category: 'Bills', createdAt: 0, updatedAt: 0,
        amount: chance(0.7) ? base : base * pick([0.95, 1.05, 1.06, 0.5]),
        at: local(d.getFullYear(), d.getMonth() + 1 - m - (chance(0.1) ? 1 : 0), int(1, 28)),
      }))
    }) as unknown as AnyRecord[]
    return [records, now, findSubscriptions(records, new Set(), now)]
  })
  return {
    subscriptions,
    money: amounts.map((n) => [Number.isFinite(n) ? n : String(n), money(n)]),
    weak: [...PASSWORDS, 'Abcdefg1', 'abcdefghijklmnop', 'abcdefghijklmno', 'ABCD1234efgh', '\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n', 'password', 'Password1!', '000000000', 'ＡＢＣＤ１２３４'].map((p) => [p, weakPassword(p)]),
    merchants: Array.from({ length: 80 }, () => Array.from({ length: int(0, 6) }, () => pick(words)).join(pick([' ', ' ', '  ', '_', ':']))).map((t) => [t, merchantKey(t)]),
    occurrences, next, slots, expiry,
  }
}

async function zone(name: string, cases: () => [string, AnyRecord[], Options][]) {
  process.env.TZ = name
  n = 0
  const sets = []
  for (const [label, records, options] of cases()) sets.push(await run(label, records, options))
  return sets
}

async function build() {
  vi.useFakeTimers({ toFake: ['Date'] })
  seed = 0x5eed
  process.env.TZ = HOME
  const hand = await zone(HOME, handWritten)
  const nows = [NOW, local(2026, 1, 31, 23, 50), local(2028, 2, 28, 9), local(2027, 3, 1, 0, 5), local(2026, 12, 31, 23, 59), local(2026, 6, 10, 10, 0)]
  const many = await zone(HOME, () => Array.from({ length: 225 }, (_, i) => {
    const now = i % 3 === 0 ? pick(nows) : NOW + int(-400, 400) * DAY + int(0, 1439) * MIN
    let id = 0
    return [`random ${i}`, Array.from({ length: int(2, 5) }, () => record(`r${id++}`, now)), { now }]
  }))
  process.env.TZ = DST
  expect(new Date(Date.UTC(2027, 0, 1, 12)).getHours()).toBe(7) // the zone really changed
  const dst = await zone(DST, daylightSaving)
  process.env.TZ = HOME
  const pure = single()
  vi.useRealTimers()
  return JSON.parse(JSON.stringify({ zones: [[HOME, [...hand, ...many]], [DST, dst]], pure }))
}

afterAll(() => { process.env.TZ = HOME })

test('the Rust port sees what the TypeScript does', async () => {
  const made = await build()
  if (process.env.EMBER_WRITE_FIXTURES) writeFileSync(FILE, JSON.stringify(made) + '\n')
  expect(made).toEqual(JSON.parse(readFileSync(FILE, 'utf8')))
}, 60_000)
