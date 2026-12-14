import { expect, test } from 'vitest'
import { monthAgenda } from './agenda'
import type { AnyRecord } from '../types'

const at = (m: number, d: number, h = 10) => new Date(2026, m, d, h).getTime()
const base = { createdAt: 0, updatedAt: 0 }
const records = [
  { ...base, id: 't1', type: 'task', title: 'Bank', due: at(11, 15), remind: true, repeat: 'none', priority: 'normal', done: false },
  { ...base, id: 't2', type: 'task', title: 'Gym', due: at(11, 1, 7), remind: true, repeat: 'weekly', priority: 'normal', done: false },
  { ...base, id: 't3', type: 'task', title: 'Water', remind: true, repeat: 'none', priority: 'normal', done: false, every: { minutes: 60, from: '08:00', to: '22:00' } },
  { ...base, id: 'b1', type: 'bill', title: 'Rent', amount: 15000, due: at(11, 5), repeat: 'monthly', remindDaysBefore: 1, history: [] },
  { ...base, id: 'd1', type: 'date', title: "Maa's birthday", date: new Date(1970, 11, 20).getTime(), kind: 'birthday', yearly: true, remindDaysBefore: 1 },
  { ...base, id: 'v1', type: 'vault', title: 'Passport', kind: 'document', attachments: [], expires: at(11, 28) },
  { ...base, id: 'v2', type: 'vault', title: 'Hidden', kind: 'document', attachments: [], expires: at(11, 28), secureSpace: { v: 1, entryId: 'x', box: {} } },
  { ...base, id: 'u1', type: 'expense', title: 'Lent', amount: 500, kind: 'lent', person: 'Rahul', at: at(11, 3), category: 'Udhaar', settled: false, dueBy: at(11, 10) },
  { ...base, id: 'x', type: 'task', title: 'Gone', due: at(11, 15), remind: true, repeat: 'none', priority: 'normal', done: false, deletedAt: 1 },
] as AnyRecord[]

test('one month: repeats, yearly dates, expiries and money due back; no interval tasks, trash or Secure Space', () => {
  const days = monthAgenda(records, 2026, 11)
  const summary = Object.fromEntries([...days].map(([d, items]) => [d, items.map((i) => i.label)]))
  expect(summary).toEqual({
    1: ['Gym'], 8: ['Gym'], 15: ['Gym', 'Bank'], 22: ['Gym'], 29: ['Gym'],
    5: ['Rent, ₹15,000'], 20: ["Maa's birthday"], 28: ['Passport expires'], 10: ['Rahul se ₹500 lene hain'],
  })
  expect(monthAgenda(records, 2027, 0).get(5)?.map((i) => i.kind)).toEqual(['task', 'bill']) // the weekly gym task lands on 5 Jan too
})

test('a daily task started long ago still shows on every day of a month far ahead', () => {
  const t = { id: 'd', type: 'task', title: 'Pills', due: new Date(2026, 0, 1, 9).getTime(), repeat: 'daily', done: false, createdAt: 0, updatedAt: 0 } as never
  const days = monthAgenda([t], 2027, 5)
  expect(days.size).toBe(30)
})
