import { beforeEach, expect, test, vi } from 'vitest'
import type { Expense } from '../types'

let inbox: { id: string; address: string; body: string; date: number }[] = []
let mails: { id: string; internalDate: string; payload: object }[] = []
const asked: string[] = []
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({ checkPermissions: async () => ({ sms: 'granted' }), requestPermission: async () => ({ granted: true }), inbox: async ({ since }: { since: number }) => ({ messages: inbox.filter((m) => m.date > since) }) }),
}))
vi.mock('../ai/engine', () => ({ llm: async () => null, modelOnDevice: async () => false }))
vi.mock('../sync/google', () => ({
  gfetch: async (url: string) => {
    asked.push(url)
    const id = url.match(/messages\/([^?]+)/)?.[1]
    return { json: async () => id ? mails.find((m) => m.id === id) : { messages: [...mails].reverse().map((m) => ({ id: m.id })) } }
  },
}))
const meta: Record<string, unknown> = {}
vi.mock('../db/db', () => ({ getMeta: async (k: string) => meta[k], setMeta: async (k: string, v: unknown) => { meta[k] = v } }))
let records: Record<string, Expense> = {}
let settings: Record<string, unknown> = {}
let n = 0
vi.mock('../store/vault', () => {
  const save = async (r: Expense) => { records = { ...records, [r.id]: { ...r, updatedAt: Math.max(Date.now(), r.updatedAt + 1) } } }
  return {
    live: (rs: Record<string, Expense>, type: string) => Object.values(rs).filter((r) => r.type === type && !r.deletedAt),
    newId: () => `r${++n}`,
    useVault: { getState: () => ({ status: 'unlocked', records, settings, save, trash: async (id: string) => save({ ...records[id], deletedAt: Date.now() }), updateSettings: async (p: object) => { settings = { ...settings, ...p } } }) },
  }
})
const { asMessage, BANK_SENDERS, cleanSenders, paymentLine, scanMail } = await import('./bankMail')
const { importSms } = await import('./smsImport')
const { blank } = await import('./blank')

const MIN = 60_000, NOW = new Date(2026, 11, 20, 18, 0).getTime()
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_')
const mail = (from: string, body: string, date: number, o: { subject?: string; auth?: string; html?: boolean } = {}) => ({
  id: `m${++n}`, internalDate: String(date),
  payload: { mimeType: o.html ? 'text/html' : 'text/plain', body: { data: b64(body) }, headers: [
    { name: 'Authentication-Results', value: o.auth ?? 'mx.google.com; dkim=pass; spf=pass; dmarc=pass (p=REJECT)' }, { name: 'From', value: from }, { name: 'Subject', value: o.subject ?? 'Transaction alert' }] },
})
const HDFC = 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>'
const upi = (amount: string, who: string, ref: string) => `Dear Customer, Rs.${amount} has been debited from account 1234 to VPA ${who.toLowerCase()}@okaxis ${who} on 20-12-26. Your UPI transaction reference number is ${ref}. If you did not authorize this transaction, please report it. Win Rs.5000 cashback!`
const sms = (body: string, date: number, address = 'AX-HDFCBK') => ({ id: `s${++n}`, address, body, date })
const smsUpi = (amount: string, who: string, ref: string) => `Sent Rs.${amount} From HDFC Bank A/C *1234 To ${who} On 20/12/26 Ref ${ref}`
const card = (amount: string, shop: string) => `Dear Customer, Thank you for using HDFC Bank Card XX1234 for Rs. ${amount} at ${shop} on 20-12-2026 14:10:12`
const smsCard = (amount: string, shop: string) => `Spent Rs.${amount} On HDFC Bank Card 1234 At ${shop} On 2026-12-20:14:10:12. Not You? Call 18002586161`
const typed = async (title: string, amount: number, at: number, more = {}) => { const r = blank('expense', { title, amount, at, ...more }) as Expense; records = { ...records, [r.id]: r }; return r }
const list = () => Object.values(records).filter((r) => !r.deletedAt).map((r) => [r.title, r.amount, r.kind])

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  inbox = []; mails = []; records = {}; settings = {}; asked.length = 0
  for (const k of Object.keys(meta)) delete meta[k]
})

test('a payment told by SMS and by email is one expense, whichever comes first', async () => {
  for (const first of ['sms', 'mail']) {
    records = {}; settings = {}; for (const k of Object.keys(meta)) delete meta[k]
    inbox = [sms(smsUpi('250.00', 'SWIGGY', '634512345678'), NOW - 60 * MIN)]
    mails = [mail(HDFC, upi('250.00', 'SWIGGY', '634512345678'), NOW - 20 * MIN)]
    if (first === 'sms') { await importSms(); await scanMail() } else { await scanMail(); await importSms() }
    expect(list()).toEqual([[expect.stringMatching(/swiggy/i), 250, 'spent']])
    // and again later: nothing new
    await importSms(); delete meta.mailSeen; await scanMail(); await importSms()
    expect(list()).toHaveLength(1)
  }
})

test('two equal payments stay two, with and without payment numbers', async () => {
  inbox = [sms(smsUpi('20.00', 'CHAI POINT', '634512345671'), NOW - 50 * MIN), sms(smsUpi('20.00', 'CHAI POINT', '634512345672'), NOW - 45 * MIN)]
  mails = [mail(HDFC, upi('20.00', 'CHAI POINT', '634512345672'), NOW - 44 * MIN), mail(HDFC, upi('20.00', 'CHAI POINT', '634512345671'), NOW - 43 * MIN)]
  await importSms(); await scanMail()
  expect(list()).toHaveLength(2)

  records = {}; settings = {}
  inbox = [sms(smsCard('99.00', 'METRO'), NOW - 50 * MIN), sms(smsCard('99.00', 'METRO'), NOW - 40 * MIN)]
  await importSms()
  expect(list()).toHaveLength(2)
  mails = [mail(HDFC, card('99.00', 'METRO'), NOW - 41 * MIN), mail(HDFC, card('99.00', 'METRO'), NOW - 39 * MIN)]
  await importSms(); await scanMail()
  expect(list()).toHaveLength(2)
})

test('two emails only: equal payments of one bank are two, the bank and the UPI app are one', async () => {
  mails = [mail(HDFC, card('99.00', 'METRO'), NOW - 41 * MIN), mail(HDFC, card('99.00', 'METRO'), NOW - 39 * MIN)]
  await scanMail()
  expect(list()).toHaveLength(2)
  records = {}
  mails = [mail(HDFC, card('450.00', 'ZOMATO'), NOW - 41 * MIN), mail('PhonePe <noreply@phonepe.com>', 'Hi, Paid Rs. 450.00 to ZOMATO on 20 Dec 2026.', NOW - 40 * MIN)]
  await scanMail()
  expect(list()).toHaveLength(1)
})

test('what the user typed or told the AI is not added again, and keeps their words', async () => {
  await typed('Lunch with Ravi', 250, NOW - 30 * MIN)
  await typed('Auto', 60, NOW - 30 * MIN, { source: 'ai' })
  await typed('Ravi', 500, NOW - 30 * MIN, { kind: 'lent', person: 'Ravi' })
  inbox = [sms(smsUpi('250.00', 'SWIGGY', '634512345678'), NOW - 60 * MIN)]
  mails = [mail(HDFC, upi('250.00', 'SWIGGY', '634512345678'), NOW - 59 * MIN), mail(HDFC, upi('60.00', 'RAPIDO', '634512345679'), NOW - 58 * MIN), mail(HDFC, upi('500.00', 'RAVI K', '634512345680'), NOW - 57 * MIN)]
  await importSms(); await scanMail()
  expect(list()).toEqual([['Lunch with Ravi', 250, 'spent'], ['Auto', 60, 'spent'], ['Ravi', 500, 'lent']])
})

test('typed after the SMS already made an entry: one stays, the typed one', async () => {
  inbox = [sms(smsUpi('250.00', 'SWIGGY', '634512345678'), NOW - 10 * MIN)]
  await importSms()
  vi.setSystemTime(NOW + 5 * MIN)
  await typed('Dinner', 250, NOW + 5 * MIN)
  await importSms()
  expect(list()).toEqual([['Dinner', 250, 'spent']])
  mails = [mail(HDFC, upi('250.00', 'SWIGGY', '634512345678'), NOW - 9 * MIN)]
  await scanMail(); await importSms()
  expect(list()).toEqual([['Dinner', 250, 'spent']])
})

test('a deleted expense does not come back from the email, a corrected amount is not added again', async () => {
  inbox = [sms(smsUpi('250.00', 'SWIGGY', '634512345678'), NOW - 60 * MIN), sms(smsCard('900.00', 'DMART'), NOW - 50 * MIN)]
  await importSms()
  const [a, b] = Object.values(records)
  records = { [a.id]: { ...a, deletedAt: NOW }, [b.id]: { ...b, amount: 450, updatedAt: NOW + 10 * MIN } }
  mails = [mail(HDFC, upi('250.00', 'SWIGGY', '634512345678'), NOW - 59 * MIN), mail(HDFC, card('900.00', 'DMART'), NOW - 49 * MIN)]
  await scanMail(); await importSms()
  expect(list()).toEqual([[expect.stringMatching(/dmart/i), 450, 'spent']])
})

test('a typed entry that was deleted does not hide a real payment', async () => {
  await typed('Mistake', 250, NOW - 30 * MIN, { deletedAt: NOW - 29 * MIN })
  mails = [mail(HDFC, upi('250.00', 'SWIGGY', '634512345678'), NOW - 20 * MIN)]
  await scanMail()
  expect(list()).toHaveLength(1)
})

test('money in and money out of the same amount are two', async () => {
  mails = [mail(HDFC, upi('250.00', 'RAVI', '634512345678'), NOW - 20 * MIN), mail(HDFC, 'Dear Customer, Rs.250.00 is successfully credited to your account **1234 by VPA ravi@okaxis RAVI on 20-12-26. Your UPI transaction reference number is 634512345699.', NOW - 15 * MIN)]
  await scanMail()
  expect(list().map((x) => x[2])).toEqual(['spent', 'income'])
})

test('bank emails in their real shapes', async () => {
  mails = [
    mail('ICICI <credit_cards@icicibank.com>', 'Dear Customer, Your ICICI Bank Credit Card XX1234 has been used for a transaction of INR 1,299.00 on Dec 20, 2026 at 02:10:11. Info: AMAZON PAY. The Available Credit Limit on your card is INR 50,000.00', NOW - 200 * MIN),
    mail('Axis <alerts@axisbank.com>', '<html><head><style>.x{color:red}</style></head><body><img src="https://x.test/p.png"><table><tr><td>Dear Customer,</td></tr><tr><td><b>INR</b>&nbsp;340.00 was spent on your card XX99 at BLINKIT on 20-12-26.</td></tr></table></body></html>', NOW - 100 * MIN, { html: true }),
  ]
  await scanMail()
  expect(list()).toEqual([[expect.stringMatching(/amazon/i), 1299, 'spent'], [expect.stringMatching(/blinkit/i), 340, 'spent']])
})

test('no expense from a fake sender, an unproven email, an OTP, a statement or an offer', async () => {
  const body = upi('250.00', 'SWIGGY', '634512345678')
  mails = [
    mail('HDFC <alerts@hdfcbank.net.evil.com>', body, NOW), mail('HDFC alerts@hdfcbank.net <x@evil.com>', body, NOW), mail('x <a@fakehdfcbank.net>', body, NOW),
    mail(HDFC, body, NOW, { auth: 'mx.google.com; spf=fail; dmarc=fail' }), mail(HDFC, body, NOW, { auth: 'evil.com; dmarc=pass' }),
    mail(HDFC, 'Your OTP for Rs.250.00 is 123456', NOW, { subject: 'OTP for your transaction' }),
    mail(HDFC, 'Dear Customer, your statement is ready. Total due Rs. 12,000.00', NOW, { subject: 'Credit card statement' }),
    mail(HDFC, 'Get Rs. 500 off on your next flight!', NOW, { subject: 'Weekend deals' }),
  ]
  expect(await scanMail()).toBe(0)
  expect(records).toEqual({})
})

test('asks Google only for the chosen senders, and opens an email once', async () => {
  settings.mailSenders = ['mybank.example']
  mails = [mail(HDFC, 'Hello', NOW)]
  await scanMail()
  const q = new URL(asked[0]).searchParams.get('q')!
  expect(q).toContain('hdfcbank.net'); expect(q).toContain('mybank.example'); expect(q).toMatch(/after:\d+$/)
  await scanMail()
  expect(asked.filter((u) => u.includes('/messages/'))).toHaveLength(1)
  expect(settings.mailScan).toMatchObject({ read: 0, added: 0 })
})

test('small parts', () => {
  expect(cleanSenders('alerts@MyBank.com, wallet.in  x OR y')).toEqual(['mybank.com', 'wallet.in'])
  expect(paymentLine('Hello')).toBeUndefined()
  expect(asMessage(mail(HDFC, card('10', 'X Y'), 5) as never, BANK_SENDERS)).toMatchObject({ address: 'mail:hdfcbank.net', date: 5 })
})
