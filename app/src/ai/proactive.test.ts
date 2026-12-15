import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { AnyRecord } from '../types'

const answers: (string | null)[] = []
vi.mock('./engine', () => ({ llm: vi.fn(async () => answers.shift() ?? null) }))
let records: Record<string, AnyRecord> = {}
const settings: Record<string, unknown> = {}
const state = () => ({
  status: 'unlocked', records, settings,
  save: async (r: AnyRecord) => { records = { ...records, [r.id]: { ...r, updatedAt: (r.updatedAt ?? 0) + 1 } as AnyRecord } },
  trash: async (id: string) => { records = { ...records, [id]: { ...records[id], deletedAt: 1 } as AnyRecord } },
  updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) },
})
vi.mock('../store/vault', () => ({ useVault: { getState: () => state() } }))
vi.mock('../lib/actions', async () => {
  const { useVault } = await import('../store/vault')
  return { payBill: async (b: AnyRecord & { history: unknown[]; due: number }, amount: number) => useVault.getState().save({ ...b, history: [...b.history, { paidAt: 1, amount, forDue: b.due }], due: b.due + 30 * 864e5 } as AnyRecord) }
})
const { matchBills, proactivePass, findOverdue } = await import('./proactive')

const now = new Date(2026, 11, 15, 12).getTime()
const day = 864e5
const bill = (id: string, title: string, amount: number, due: number) => ({ id, type: 'bill', title, amount, due, repeat: 'monthly', remindDaysBefore: 1, history: [], createdAt: 1, updatedAt: 1 }) as unknown as AnyRecord
const spend = (id: string, title: string, amount: number, at: number) => ({ id, type: 'expense', title, amount, at, kind: 'spent', category: 'Bills', source: 'sms', createdAt: 1, updatedAt: 1 }) as unknown as AnyRecord
beforeAll(() => {})
beforeEach(() => { records = {}; for (const k of Object.keys(settings)) delete settings[k]; answers.length = 0 })
const put = (...rs: AnyRecord[]) => { for (const r of rs) records[r.id] = r }

test('a bill is matched to a payment of the same amount; sure only when the names agree', () => {
  put(bill('wifi', 'Airtel wifi', 799, now + day), spend('s1', 'Airtel', 799, now - day), bill('rent', 'Rent', 15000, now - 2 * day), spend('s2', 'Ramesh Kumar', 15000, now - day))
  const m = matchBills(Object.values(records), now)
  expect(m.map((x) => [x.bill.id, x.spend.id, x.sure])).toEqual([['wifi', 's1', true], ['rent', 's2', false]])
})

test('two payments of the same amount and no name match: nothing is guessed', () => {
  put(bill('gas', 'Gas', 900, now), spend('a', 'Shop A', 900, now - day), spend('b', 'Shop B', 900, now - 2 * day))
  expect(matchBills(Object.values(records), now)).toEqual([])
})

test('a bill already paid for this due, or far away, is left alone', () => {
  put({ ...bill('wifi', 'Airtel wifi', 799, now + day), history: [{ paidAt: 1, forDue: now + day }] } as unknown as AnyRecord, bill('far', 'Airtel far', 799, now + 20 * day), spend('s1', 'Airtel', 799, now - day))
  expect(matchBills(Object.values(records), now)).toEqual([])
})

test('Gemma decides the unsure ones, marks paid, never reuses a payment, and Undo restores', async () => {
  put(bill('wifi', 'Wifi', 799, now + day), spend('s1', 'ACT Fibernet', 799, now - day), bill('rent', 'Rent', 15000, now), spend('s2', 'Ramesh', 15000, now - day))
  answers.push('Yes', 'No')
  const r = await proactivePass(now)
  expect(r.paid).toEqual(['Wifi ₹799'])
  expect((records.wifi as { history: unknown[] }).history.length).toBe(1)
  expect((records.rent as { history: unknown[] }).history.length).toBe(0)
  expect(settings.gemmaPaid).toEqual(['s1'])
  await r.undo()
  expect((records.wifi as { history: unknown[] }).history.length).toBe(0)
  // The same payment is not offered again after Undo.
  expect(matchBills(Object.values(records), now, new Set(settings.gemmaPaid as string[]))).toMatchObject([{ bill: { id: 'rent' } }])
})

test('what is overdue, said once a day', async () => {
  put({ id: 't', type: 'task', title: 'Call', due: now - day, done: false, remind: true, repeat: 'none', priority: 'normal', createdAt: 1, updatedAt: 1 } as unknown as AnyRecord,
    { id: 'u', type: 'expense', title: 'Rahul', amount: 500, at: now - 9 * day, kind: 'lent', category: 'Udhaar', dueBy: now - day, createdAt: 1, updatedAt: 1 } as unknown as AnyRecord)
  expect(findOverdue(Object.values(records), now)).toEqual({ overdueTasks: 1, overdueBills: 0, udhaar: 1 })
  expect((await proactivePass(now)).nudge).toBe('Pending: 1 task, 1 udhaar time se aage nikal gaye')
  expect((await proactivePass(now + 3600e3)).nudge).toBeUndefined()
})

test('a locked vault is never touched', async () => {
  put(bill('wifi', 'Airtel wifi', 799, now + day), spend('s1', 'Airtel', 799, now - day))
  vi.doMock('../store/vault', () => ({ useVault: { getState: () => ({ ...state(), status: 'locked' }) } }))
  vi.resetModules()
  const { proactivePass: pass } = await import('./proactive')
  expect((await pass(now)).paid).toEqual([])
  expect((records.wifi as { history: unknown[] }).history.length).toBe(0)
})
