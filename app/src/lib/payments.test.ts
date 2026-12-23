// Thousands of made-up payments, each told by SMS, email, the user or several of them: how many are counted wrongly?
import { expect, test } from 'vitest'
import { findSame, linked } from './payments'
import type { Expense } from '../types'
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]
const MIN = 60000
function run(o: { refs: number; mailDelay: number; gap: number; amounts: number[]; typed: number; bankNames?: boolean }) {
  let rs: Expense[] = [], n = 0, t = Date.UTC(2026, 11, 20, 4)
  const P = 8, ev: { when: number; go: () => void }[] = []; let real = 0
  for (let i = 0; i < P; i++) {
    t += rnd() * o.gap * MIN; const at = t, amount = pick(o.amounts), shop = pick(['CHAI POINT', 'SWIGGY', 'METRO', 'RAMESH K']), ref = String(600000000000 + Math.floor(rnd() * 1e10))
    const sms = rnd() < .85, mail = rnd() < .85 || !sms, typed = rnd() < o.typed, smsRef = rnd() < o.refs, mailRef = rnd() < o.refs; real++
    const msg = (from: 'sms' | 'mail', when: number, r: boolean) => ev.push({ when, go: () => {
      const p = { amount, kind: 'spent' as const, title: o.bankNames && from === 'mail' ? 'HDFC Bank' : shop, at: when, hash: `${from === 'sms' ? 'AX-HDFCBK' : 'mail:hdfcbank.net'}|${Math.round(when)}|${amount}`, refs: r ? [ref] : [] }
      const s = findSame(p, from, rs)
      if (!s) rs = [...rs, { id: `r${++n}`, type: 'expense', title: p.title, amount, kind: 'spent', at: when, category: 'x', createdAt: when, updatedAt: when, source: from, [from === 'sms' ? 'smsHash' : 'mailHash']: p.hash, payRefs: p.refs } as Expense]
      else { const l = linked(s, p, from); if (l) rs = rs.map((x) => x === s ? { ...x, ...l } : x) }
    } })
    if (sms) msg('sms', at + rnd() * MIN, smsRef)
    if (mail) msg('mail', at + rnd() * o.mailDelay * MIN, mailRef)
    if (typed) { const w = at - rnd() * 5 * MIN; ev.push({ when: 0, go: () => { rs = [...rs, { id: `r${++n}`, type: 'expense', title: 'lunch', amount, kind: 'spent', at: w, category: 'x', createdAt: w, updatedAt: w, source: 'manual' } as Expense] } }) }
  }
  ev.sort((a, b) => a.when - b.when); ev.forEach((e) => e.go())
  return rs.length - real
}
const counted = (o: Parameters<typeof run>[0]) => {
  let twice = 0, missing = 0
  for (let i = 0; i < 1000; i++) { const d = run(o); if (d > 0) twice += d; else missing -= d }
  return { twice, missing }
}

test('with payment numbers every payment is counted once, also with slow emails and typed entries', () => {
  expect(counted({ refs: 1, mailDelay: 5, gap: 60, amounts: [20, 50, 100], typed: 0 })).toEqual({ twice: 0, missing: 0 })
  expect(counted({ refs: 1, mailDelay: 60, gap: 30, amounts: [20, 50], typed: 0 })).toEqual({ twice: 0, missing: 0 })
  expect(counted({ refs: 1, mailDelay: 3, gap: 90, amounts: [20, 50, 100, 250, 430], typed: 0.3 })).toEqual({ twice: 0, missing: 0 })
})

// Many equal amounts within half an hour: only then can one payment's SMS be taken for another one's email.
test('without payment numbers mistakes stay rare', () => {
  for (const bankNames of [false, true]) {
    const { twice, missing } = counted({ refs: 0, mailDelay: 3, gap: 60, amounts: [20, 50, 100, 250], typed: 0, bankNames })
    expect(twice).toBe(0)
    expect(missing).toBeLessThan(8000 * 0.02)
  }
})
