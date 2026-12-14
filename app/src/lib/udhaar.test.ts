import { expect, test } from 'vitest'
import { applyRepayment, balances, planRepayment, remaining, udhaarDueAt, type Udhaar } from './udhaar'
import type { AnyRecord } from '../types'

const T0 = new Date(2026, 11, 1, 18, 30).getTime()
const entry = (id: string, kind: 'lent' | 'borrowed', person: string, amount: number, extra: Partial<Udhaar> = {}): Udhaar =>
  ({ id, type: 'expense', title: `${kind} ${person}`, amount, kind, person, at: T0, category: 'Udhaar', settled: false, createdAt: T0, updatedAt: T0, ...extra })

test('reminder is on the promised day, else a week later at 10 am', () => {
  expect(udhaarDueAt(entry('a', 'lent', 'Rahul', 500, { dueBy: T0 + 3 * 864e5 }))).toBe(T0 + 3 * 864e5)
  expect(new Date(udhaarDueAt(entry('a', 'lent', 'Rahul', 500)))).toEqual(new Date(2026, 11, 8, 10, 0))
})

test('part-payments go to the oldest entry first and settle it when nothing is left', () => {
  const a = entry('a', 'lent', 'Rahul', 500), b = entry('b', 'lent', 'Rahul', 300, { at: T0 + 864e5 })
  const [first] = applyRepayment([b, a], 200, T0)
  expect(first.id).toBe('a')
  expect(remaining(first)).toBe(300)
  expect(first.settled).toBe(false)
  const both = applyRepayment([a, b], 600, T0)
  expect(both.map((x) => [x.id, remaining(x), x.settled])).toEqual([['a', 0, true], ['b', 200, false]])
})

test('"Rahul ne 200 wapas kiye" and "maine Amit ko wapas kar diye"', () => {
  const records = [entry('a', 'lent', 'Rahul', 500), entry('b', 'borrowed', 'Amit', 300), entry('c', 'lent', 'Neha', 100, { settled: true })] as AnyRecord[]
  expect(planRepayment('Rahul ne 200 wapas kiye', records)).toMatchObject({ person: 'Rahul', kind: 'lent', amount: 200, open: 500 })
  expect(planRepayment('rahul ne paise wapas de diye', records)).toMatchObject({ amount: 500 })
  expect(planRepayment('maine Amit ko 300 wapas kar diye', records)).toMatchObject({ person: 'Amit', kind: 'borrowed', amount: 300 })
  expect(planRepayment('got 100 back from rahul', records)).toMatchObject({ kind: 'lent', amount: 100 })
  expect(planRepayment('Rahul ne 900 wapas kiye', records)?.amount).toBe(500) // never more than is open
  expect(planRepayment('Neha ne 100 wapas kiye', records)).toBeUndefined() // already settled
  expect(planRepayment('Rahul ko 500 diye', records)).toBeUndefined() // new loan, not a repayment
})

test('balances per person, ignoring settled and trashed entries', () => {
  const records = [entry('a', 'lent', 'Rahul', 500, { repaid: [{ at: T0, amount: 200 }] }), entry('b', 'lent', 'rahul', 100),
    entry('c', 'borrowed', 'Amit', 300), entry('d', 'lent', 'Neha', 50, { settled: true }), entry('e', 'lent', 'Om', 70, { deletedAt: T0 })] as AnyRecord[]
  expect(balances(records).map(({ person, owesYou, youOwe }) => [person, owesYou, youOwe])).toEqual([['Rahul', 400, 0], ['Amit', 0, 300]])
})
