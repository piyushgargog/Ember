import { expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
import { nextOccurrence } from './actions'
import { parseQuick } from './parse'

test('monthly repeat keeps the 31st across short months', () => {
  const jan31 = new Date(2027, 0, 31, 9, 0).getTime()
  const feb = nextOccurrence(jan31, 'monthly', jan31, 31)
  expect(new Date(feb).getDate()).toBe(28)
  const mar = nextOccurrence(feb, 'monthly', feb, 31)
  expect(new Date(mar).getDate()).toBe(31)
  expect(new Date(mar).getHours()).toBe(9)
})

test('yearly repeat on 29 Feb lands on 28 Feb, then back to 29 in a leap year', () => {
  const d = new Date(2028, 1, 29).getTime()
  const y1 = nextOccurrence(d, 'yearly', d, 29)
  expect(new Date(y1).getMonth()).toBe(1); expect(new Date(y1).getDate()).toBe(28)
  const y4 = nextOccurrence(d, 'yearly', new Date(2031, 5, 1).getTime(), 29)
  expect(new Date(y4).getFullYear()).toBe(2032); expect(new Date(y4).getDate()).toBe(29)
})

test('missed repeats skip ahead to the next future one', () => {
  const old = new Date(2026, 0, 1, 8, 0).getTime()
  const next = nextOccurrence(old, 'daily', new Date(2026, 11, 13, 12, 0).getTime())
  expect(new Date(next).toDateString()).toBe(new Date(2026, 11, 14).toDateString())
})

test('raat 12 baje means midnight', () => {
  const now = new Date('2026-12-13T12:50:00')
  const p = parseQuick('raat 12 baje geyser band karna', now)
  const d = new Date(p.fields.due as number)
  expect(d.getHours()).toBe(0); expect(d.getDate()).toBe(14)
})
