import { expect, test } from 'vitest'
import { parseQuick } from './parse'

const now = new Date('2026-12-13T12:50:00')
const at = (h: number, m: number) => new Date(2026, 11, 13, h, m).getTime()

test('clock times without "baje"', () => {
  const a = parseQuick('dopahar 12.55 pe mujhe padhna hai', now)
  expect(a.type).toBe('task'); expect(a.fields.due).toBe(at(12, 55)); expect(a.fields.title).toBe('Padhna')
  const b = parseQuick('12:55 pe padhna hai', now)
  expect(b.type).toBe('task'); expect(b.fields.due).toBe(at(12, 55))
  expect(parseQuick('shaam 6:30 gym', now).fields.due).toBe(at(18, 30))
})

test('relative minutes and hours', () => {
  const a = parseQuick('2 min baad paani peena', now)
  expect(a.type).toBe('task'); expect(a.fields.due).toBe(now.getTime() + 120000); expect(a.fields.title).toBe('Paani peena')
  expect(parseQuick('1 ghante me call karna', now).fields.due).toBe(now.getTime() + 3600000)
  expect(parseQuick('in 30 minutes chai', now).fields.due).toBe(now.getTime() + 1800000)
})

test('amounts still work', () => {
  const e = parseQuick('petrol 500', now)
  expect(e.type).toBe('expense'); expect(e.fields.amount).toBe(500)
})

test('everyday phrasings', () => {
  expect(parseQuick('aadhe ghante baad nikalna hai', now).fields.due).toBe(now.getTime() + 1800000)
  const g = parseQuick('har somvar gym', now); expect(g.fields.repeat).toBe('weekly'); expect(g.fields.title).toBe('Gym')
  const n = parseQuick('netflix 649 har mahine 20 tarikh', now); expect(n.type).toBe('bill'); expect(n.fields.amount).toBe(649)
  const s = parseQuick('salary aayi 45000', now); expect(s.fields.kind).toBe('income'); expect(s.fields.title).toBe('Salary')
  expect(parseQuick('bp ki goli subah 8 aur raat 8 baje', now).fields.times).toEqual(['08:00', '20:00'])
  expect(parseQuick('next friday party', now).fields.title).toBe('Party')
})

test('chrono fallback for English dates, without hurting amounts', () => {
  const a = parseQuick('rent due jan 31', now); expect(new Date(a.fields.due as number).getDate()).toBe(31)
  const b = parseQuick('dentist next month', now); expect(b.fields.due).toBeTruthy()
  const c = parseQuick('rahul ko 2000 udhaar diye', now); expect(c.fields.amount).toBe(2000); expect(c.fields.kind).toBe('lent')
  expect(parseQuick('petrol 500', now).type).toBe('expense')
})
