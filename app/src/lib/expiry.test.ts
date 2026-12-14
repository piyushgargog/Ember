import { expect, test } from 'vitest'
import { expiresIn, expiringSoon, expiryReminderAt, type Expiring } from './expiry'
import type { AnyRecord } from '../types'

const NOW = new Date(2026, 11, 14, 12, 0).getTime()
const doc = (id: string, expires: Date, extra: Partial<Expiring> = {}) =>
  ({ id, type: 'vault', title: id, kind: 'document', attachments: [], createdAt: 0, updatedAt: 0, expires: expires.getTime(), ...extra }) as Expiring

test('reminder at 10 am, 30 days before by default or as chosen', () => {
  expect(new Date(expiryReminderAt(doc('p', new Date(2027, 2, 1))))).toEqual(new Date(2027, 0, 30, 10, 0))
  expect(new Date(expiryReminderAt(doc('p', new Date(2027, 2, 1), { expiryNoticeDays: 90 })))).toEqual(new Date(2026, 11, 1, 10, 0))
})

test('expiring soon: inside the notice window, not acknowledged, not long gone, not in Secure Space', () => {
  const records = [
    doc('soon', new Date(2027, 0, 1)), doc('far', new Date(2027, 5, 1)), doc('acked', new Date(2027, 0, 2), { expiryAckedFor: new Date(2027, 0, 2).getTime() }),
    doc('passport', new Date(2027, 2, 1), { expiryNoticeDays: 90 }), doc('old', new Date(2026, 9, 1)),
    doc('space', new Date(2027, 0, 1), { secureSpace: { v: 1, entryId: 'x', box: {} as never } }),
  ] as AnyRecord[]
  expect(expiringSoon(records, NOW).map((v) => v.id)).toEqual(['soon', 'passport'])
})

test('plain wording for when it expires', () => {
  expect(expiresIn(new Date(2026, 11, 20).getTime(), NOW)).toBe('expires in 6 days')
  expect(expiresIn(new Date(2027, 0, 11).getTime(), NOW)).toBe('expires in 4 weeks')
  expect(expiresIn(new Date(2026, 11, 13).getTime(), NOW)).toBe('expired 1 day ago')
})

test('notice days count calendar days, whatever the clock does in between', () => {
  const expires = new Date(2027, 2, 31).getTime()
  const at = new Date(expiryReminderAt({ expires, expiryNoticeDays: 30 } as never))
  expect([at.getFullYear(), at.getMonth(), at.getDate(), at.getHours()]).toEqual([2027, 2, 1, 10])
})
