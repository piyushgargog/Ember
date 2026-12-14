import { expect, test } from 'vitest'
import { billKeys, findSubscriptions, merchantKey } from './subscriptions'
import type { AnyRecord } from '../types'

const NOW = new Date(2026, 11, 14).getTime()
let n = 0
const spent = (title: string, amount: number, y: number, m: number, d = 5, kind = 'spent') =>
  ({ id: `e${n++}`, type: 'expense', title, amount, kind, at: new Date(y, m, d).getTime(), category: 'Bills', createdAt: 0, updatedAt: 0 }) as AnyRecord

test('merchant names from SMS and typed titles meet', () => {
  expect(merchantKey('Paid to NETFLIX COM 4421')).toBe('netflix')
  expect(merchantKey('Netflix')).toBe('netflix')
  expect(merchantKey('UPI payment to Ramesh Kirana Store')).toBe('ramesh kirana')
})

test('three months in a row, or two for a known service; amounts may drift 5%', () => {
  const records = [
    spent('Rent', 15000, 2026, 9, 1), spent('Rent', 15000, 2026, 10, 1), spent('rent', 15500, 2026, 11, 1),
    spent('Paid to NETFLIX COM', 199, 2026, 10, 12), spent('Netflix', 199, 2026, 11, 12),
    spent('Chai', 20, 2026, 10, 3), spent('Chai', 20, 2026, 11, 3), // only two months, not a known service
    spent('Gym', 1200, 2026, 7, 2), spent('Gym', 1200, 2026, 8, 2), spent('Gym', 1200, 2026, 9, 2), // stopped two months ago
    spent('Swiggy', 300, 2026, 9, 9), spent('Swiggy', 650, 2026, 10, 9), spent('Swiggy', 120, 2026, 11, 9), // amounts differ
    spent('Salary', 50000, 2026, 9, 1, 'income'), spent('Salary', 50000, 2026, 10, 1, 'income'), spent('Salary', 50000, 2026, 11, 1, 'income'),
  ]
  expect(findSubscriptions(records, new Set(), NOW).map((s) => [s.key, s.amount, s.months])).toEqual([['rent', 15500, 3], ['netflix', 199, 2]])
})

test('skips merchants that already have a bill or were suggested before', () => {
  const records = [spent('Netflix', 199, 2026, 10, 12), spent('Netflix', 199, 2026, 11, 12),
    { id: 'b', type: 'bill', title: 'Netflix', due: NOW, repeat: 'monthly', remindDaysBefore: 1, history: [], createdAt: 0, updatedAt: 0 } as AnyRecord]
  expect(findSubscriptions(records, billKeys(records), NOW)).toEqual([])
  expect(findSubscriptions(records.slice(0, 2), new Set(['netflix']), NOW)).toEqual([])
})
