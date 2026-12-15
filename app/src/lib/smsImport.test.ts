import { beforeEach, expect, test, vi } from 'vitest'

const inbox: { id: string; address: string; body: string; date: number }[] = []
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({ requestPermission: async () => ({ granted: true }), inbox: async () => ({ messages: inbox }) }),
}))
vi.mock('../ai/engine', () => ({ llm: vi.fn(async () => null) }))
const saved: { title: string; amount: number; kind: string }[] = []
const settings: Record<string, unknown> = {}
vi.mock('../store/vault', () => ({
  live: () => [],
  newId: () => Math.random().toString(36).slice(2),
  useVault: { getState: () => ({ records: {}, settings, save: async (r: { title: string; amount: number; kind: string }) => { saved.push(r) }, updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) } }) },
}))
const { importSms } = await import('./smsImport')

beforeEach(() => { inbox.length = 0; saved.length = 0; for (const k of Object.keys(settings)) delete settings[k] })

test('SMS an older parser left unread are read again and become expenses', async () => {
  // An SBI debit with no "Rs" that the old parser could not read, waiting in unread.
  settings.smsUnread = [{ id: '7', address: 'VM-SBIUPI', body: 'Dear UPI user A/C X1234 debited by 150.0 on date 15Dec26 trf to ZOMATO Refno 634512345678. If not u? call 1800111109. -SBI', date: 1765790000000 }]
  settings.smsLastRead = 1765790000000
  inbox.push({ id: '8', address: 'AX-HDFCBK', body: 'Sent Rs.250.00 From HDFC Bank A/C *1234 To SWIGGY On 15/12/26 Ref 634512345678', date: 1765791000000 })
  expect(await importSms()).toBe(2)
  expect(saved.map((e) => [e.title, e.amount, e.kind])).toEqual([['ZOMATO', 150, 'spent'], ['SWIGGY', 250, 'spent']])
  expect(settings.smsUnread).toEqual([])
  expect(settings.smsLastRead).toBe(1765791000000)
})

test('a money SMS nobody can read stays for Gemma, once', async () => {
  const odd = { id: '9', address: 'AX-ODDBNK', body: 'Rs 99 something happened to your account', date: 1 }
  settings.smsUnread = [odd]
  inbox.push(odd)
  expect(await importSms()).toBe(0)
  expect(settings.smsUnread).toEqual([odd])
})
