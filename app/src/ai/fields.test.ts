import { beforeAll, expect, test } from 'vitest'
import { setField } from './fields'
import { blank } from '../lib/blank'
import { ready } from '../crypto/core'
import type { AnyRecord } from '../types'

beforeAll(async () => { await ready() })
const now = new Date(2026, 11, 15, 10, 0)
const r = (type: Parameters<typeof blank>[0], over: Record<string, unknown> = {}) => ({ ...blank(type), ...over }) as Exclude<AnyRecord, { type: 'vault' }>

test('values are turned into the right types', () => {
  expect(setField(r('expense'), 'amount', '₹1,250.5', now)).toMatchObject({ patch: { amount: 1250.5 } })
  expect(setField(r('expense'), 'kind', 'Lent', now)).toMatchObject({ patch: { kind: 'lent' } })
  expect(setField(r('task'), 'repeat', 'weekly', now)).toMatchObject({ patch: { repeat: 'weekly' } })
  expect(setField(r('task'), 'remind', 'haan', now)).toMatchObject({ patch: { remind: true } })
  expect(setField(r('med'), 'times', '21:00, 09:00', now)).toMatchObject({ patch: { times: ['09:00', '21:00'] } })
  expect(setField(r('bill'), 'remindDaysBefore', '3', now)).toMatchObject({ patch: { remindDaysBefore: 3 } })
})

test('a new due time clears an old snooze', () => {
  const out = setField(r('task', { snoozedUntil: 5 }), 'due', 'kal 6 baje', now)
  expect(typeof out).toBe('object')
  if (typeof out === 'object') {
    expect(new Date((out.patch as { due: number }).due).getDate()).toBe(16)
    expect('snoozedUntil' in out.patch && out.patch.snoozedUntil).toBeUndefined()
  }
})

test('wrong fields and values are refused with a reason', () => {
  expect(setField(r('task'), 'done', 'true', now)).toMatch(/has no .* to change/)
  expect(setField(r('expense'), 'smsHash', 'x', now)).toMatch(/has no .* to change/)
  expect(setField(r('expense'), 'amount', '-5', now)).toMatch(/amount/)
  expect(setField(r('task'), 'repeat', 'hourly', now)).toMatch(/none, daily/)
  expect(typeof setField(r('task'), 'due', 'kal subah', now)).toBe('object')
  expect(setField(r('task'), 'due', 'aaj subah 6 baje', now)).toMatch(/passed/)
  expect(setField(r('med'), 'times', '25:00', now)).toMatch(/times/)
  expect(setField(r('note'), 'title', '', now)).toMatch(/empty/)
})

test('amounts the way people say them', async () => {
  const { rupees } = await import('./fields')
  expect([rupees('16k'), rupees('₹16,000'), rupees('2 hazar'), rupees('1.5 lakh'), rupees('Rs. 499'), rupees('-500'), rupees('bahut')]).toEqual([16000, 16000, 2000, 150000, 499, -500, NaN])
  expect(setField(r('bill'), 'amount', '-500', now)).toMatch(/amount/)
  expect(setField(r('bill'), 'amount', '0', now)).toMatch(/amount/)
})
