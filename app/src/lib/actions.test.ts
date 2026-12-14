import { expect, test } from 'vitest'
import { nextOccurrence } from './actions'

test('a repeat that started in year 1 still finds the next date at once', () => {
  const now = new Date(2026, 11, 14, 12).getTime()
  const old = new Date(1, 0, 1, 9).setFullYear(1)
  for (const repeat of ['daily', 'weekly', 'monthly', 'yearly'] as const) {
    const t0 = performance.now()
    const next = nextOccurrence(old, repeat, now)
    expect(performance.now() - t0).toBeLessThan(50)
    expect(next).toBeGreaterThan(now)
    expect(next - now).toBeLessThanOrEqual(366 * 864e5)
  }
  // ordinary dates are unchanged: Jan 31 monthly stays on the last day
  expect(new Date(nextOccurrence(new Date(2026, 0, 31, 9).getTime(), 'monthly', new Date(2026, 1, 10).getTime(), 31)).getDate()).toBe(28)
})
