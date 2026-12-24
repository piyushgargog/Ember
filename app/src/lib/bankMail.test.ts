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
class TooFastError extends Error {}
let refuse = (_url: string) => false
vi.mock('../sync/google', () => ({
  TooFastError,
  gfetch: async (url: string) => {
    asked.push(url)
    if (refuse(url)) throw new TooFastError('slow')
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
const { importSms, scanSms } = await import('./smsImport')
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
  inbox = []; mails = []; records = {}; settings = {}; asked.length = 0; refuse = () => false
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
  expect(q).toContain('{debited credited'); expect(q).toContain('hdfcbank.net'); expect(q).toContain('mybank.example'); expect(q).toMatch(/ after:\d+$/)
  await scanMail()
  expect(asked.filter((u) => u.includes('/messages/'))).toHaveLength(1)
  expect(settings.mailScan).toMatchObject({ read: 0, added: 0 })
})

// Made up, in the wording of each bank or app.
test.each<[string, string | null, string]>([
  ['hdfcbank.net', 'spent 120 RAMESH KIRANA', 'Dear Customer, Greetings from HDFC Bank! Rs.120.00 is debited from your account ending 1234 towards VPA paytmqr28100505@paytm (RAMESH KIRANA) on 20-12-26. UPI transaction reference no.: 634512345678. If you did not authorize this transaction, please report it immediately by calling 1800 258 6161. Warm regards, HDFC Bank'],
  ['hdfcbank.net', 'spent 899 NETFLIX COM', 'Dear Customer, Greetings from HDFC Bank! Rs.899.00 is debited from your HDFC Bank Credit Card ending 1234 towards NETFLIX COM on 20 Dec, 2026 at 14:22:10. If you did not authorize'],
  ['hdfcbank.net', 'income 5000 RAVI KUMAR', 'Dear Customer, Greetings from HDFC Bank! Rs. 5000.00 has been successfully credited to your HDFC Bank account ending in 1234. Transaction Details: Date: 20-12-26 Sender: RAVI KUMAR (VPA: ravi@okaxis) UPI Reference No.: 634512345678 Thank you'],
  ['icicibank.com', 'spent 2000 NEHA SHARMA', 'Dear Customer, You have made an online IMPS payment of Rs. 2,000.00 towards NEHA SHARMA on Dec 20, 2026 at 11:22 a.m. from your ICICI Bank Savings Account XXXX1234. The Transaction ID is 634512345678.'],
  ['icicibank.com', 'spent 1299 AMAZON PAY INDIA', 'Dear Customer, Your ICICI Bank Credit Card XX1234 has been used for a transaction of INR 1,299.00 on Dec 20, 2026 at 02:10:11. Info: AMAZON PAY INDIA. The Available Credit Limit on your card is INR 50,000.00'],
  ['axisbank.com', 'spent 75 CHAI POINT', '20-12-2026 Dear Customer, Thank you for banking with us. We wish to inform you that your A/c no. XX1234 has been debited with INR 75.00 on 20-12-2026 at 12:01:05 IST by UPI/P2M/634512345678/CHAI POINT. To check your available balance please click here.'],
  ['sbicard.com', 'spent 349 SPOTIFY', 'Dear Cardholder, This is to inform you that, Rs.349.00 spent on your SBI Credit Card ending 1234 at SPOTIFY on 20/12/26. Trxn. not done by you? Report at https://sbicard.com/Dispute.'],
  ['sbi.co.in', 'spent 1500 SBI', 'Dear Customer, Your A/C XXXXX1234 has a debit by transfer of Rs 1,500.00 on 20/12/26. Avl Bal Rs 12,345.00.'],
  ['kotak.com', 'spent 99 zepto', 'Dear Customer, You have successfully debited your account through UPI. Amount: Rs. 99.00 Date: 20-Dec-26. Rs.99.00 sent from Kotak Bank AC X1234 to zepto@icici on 20-12-26. UPI Ref 634512345678.'],
  ['idfcfirstbank.com', 'spent 210 IDFC First', 'Dear Customer, Your A/C XXXXXXX1234 has been debited by INR 210.00 on 20/12/2026 17:03. New balance is INR 9,876.00.'],
  ['phonepe.com', 'spent 430 SHREE MEDICALS', 'Dec 20, 2026 Paid to SHREE MEDICALS ₹ 430 Txn. ID : T2612201234567890123456 Txn. status : Successful Debited from : XXXXXX1234 Bank Ref. No. : 634512345678 Message : Payment from PhonePe Hi There! Your payment is successful'],
  ['paytm.com', 'spent 612 Blinkit', 'Paid Successfully to Blinkit Rs.612 20 Dec 2026, 07:10 PM UPI Ref No: 634512345678 From HDFC Bank - 1234'],
  ['amazonpay.in', 'spent 249 Jio Prepaid', 'Hi, Your payment of ₹249.00 to Jio Prepaid was successful. Paid using Amazon Pay UPI. Bank reference 634512345678'],
  ['getonecard.app', 'spent 1050 Zudio', 'Hi there, Your payment update You\'ve made a transaction of Rs. 1,050.00 on card ending XX1234 at Zudio on 20 Dec 2026'],
  ['icicibank.com', null, 'Dear Customer, your credit card bill payment of Rs 5,000.00 is due on 28 Dec 2026.'],
  ['hdfcbank.net', null, 'Dear Customer, The available balance in your account ending XX1234 is Rs. INR 12,345.00 as of 19-DEC-26.'],
  ['icicibank.com', null, 'Dear Customer, We have received payment of INR 5,000.00 on your ICICI Bank Credit Card account 1234 on 20-Dec-26. Thank you.'],
  ['axisbank.com', 'spent 560 DOMINOS', '<table><tr><td>Transaction Amount:</td><td>INR 560</td></tr><tr><td>Merchant Name:</td><td>DOMINOS</td></tr><tr><td>Axis Bank Credit Card No.</td><td>XX1234</td></tr></table>'],
])('an email from %s: %s', async (domain, wanted, body) => {
  mails = [mail(`Alerts <no-reply@${domain}>`, body, NOW, { html: body.startsWith('<') })]
  await scanMail()
  expect(list().map(([title, amount, kind]) => `${kind} ${amount} ${title}`)).toEqual(wanted ? [wanted] : [])
  if (!wanted) expect(settings.smsUnread).toEqual([])
})

test('the card bill told by SMS is no income, a refund to the card is', async () => {
  inbox = [sms('Payment of Rs 5,000.00 has been received towards your ICICI Bank Credit Card XX1234 on 20-Dec-26.', NOW - MIN), sms('Refund of Rs 300.00 from MYNTRA has been credited to your HDFC Bank Credit Card XX1234 on 20-Dec-26.', NOW - 2 * MIN)]
  await importSms()
  expect(list()).toEqual([[expect.any(String), 300, 'income']])
})

test('when Google finds it too fast, Ember waits, and a broken-off check goes on where it stopped', async () => {
  vi.useFakeTimers({ now: NOW })
  const wait = async (job: Promise<number>) => { const done = job.catch((e: Error) => e); await vi.advanceTimersByTimeAsync(600_000); return done }
  mails = Array.from({ length: 50 }, (_, i) => mail(HDFC, card(`${i + 1}.00`, 'METRO'), NOW - (i + 1) * MIN))
  let times = 0
  refuse = () => ++times === 10
  expect(await wait(scanMail())).toBe(50)
  expect(list()).toHaveLength(50)
  // The oldest 20 are read, then Google never answers again.
  records = {}; settings = {}; for (const k of Object.keys(meta)) delete meta[k]
  let opened = 0
  refuse = (url) => url.includes('/messages/') && ++opened > 25
  expect(await wait(scanMail())).toBeInstanceOf(TooFastError)
  expect(list()).toHaveLength(20)
  expect(settings.mailLastRead).toBeUndefined()
  refuse = () => false; asked.length = 0
  expect(await wait(scanMail())).toBe(30)
  expect(list()).toHaveLength(50)
  expect(asked.filter((u) => u.includes('/messages/'))).toHaveLength(30)
})

test('small parts', () => {
  expect(cleanSenders('alerts@MyBank.com, wallet.in  x OR y')).toEqual(['mybank.com', 'wallet.in'])
  expect(paymentLine('Hello')).toBeUndefined()
  expect(asMessage(mail(HDFC, card('10', 'X Y'), 5) as never, BANK_SENDERS)).toMatchObject({ address: 'mail:hdfcbank.net', date: 5 })
})

test('once, bad names, a paid card bill and money moved between own accounts are put right', async () => {
  const at = NOW - 60 * MIN
  inbox = [
    sms('Dear Asha Rao, As submitted by you, your folio is updated', at - 9 * MIN, 'AX-HDFCMF-S'),
    sms('Dear Customer, Acct XX123 Dr. INR 700.00 on 20/12/26 to ASHA RAO; UPI: 634512345678; Bal INR 5.00', at, 'JX-CANBNK-S'),
    sms('Dear Customer, Acct XX123 Dr. INR 60.00 on 20/12/26 to ASHA RAO; UPI: 634512345671; Bal INR 5.00', at + MIN, 'JX-CANBNK-S'),
    sms('Dear Customer, Acct XX123 Dr. INR 90.00 on 20/12/26 to VIJAY KUMAR; UPI: 634512345672; Bal INR 5.00', at + 2 * MIN, 'JX-CANBNK-S'),
    sms('Rs 20.00 spent on Stable Money Suryoday SFB CC 1234 on 20-12-2026 at 12:55:22. Avl Rs 1.39', at + 3 * MIN, 'JD-SSFBNK-T'),
  ]
  await importSms()
  const bill = sms('Thank you for payment of Rs 20.50 on 20-12-2026 12:15 for Stable Money Suryoday SFB Credit Card 1234, your available limit is now Rs 900.0', at, 'JM-SSFBNK-S')
  inbox.push(bill)
  await typed('Stable Money Suryoday SFB Credit Card', 20.5, at, { source: 'sms', smsHash: `${bill.address}|${bill.date}|20.5` })
  await typed('famapp.in', 700, at + MIN, { kind: 'income', source: 'mail', mailHash: 'mail:famapp.in|1|700' })
  await typed('MUKESH', 90, at + 3 * MIN, { kind: 'income', source: 'mail', mailHash: 'mail:famapp.in|2|90' })
  await typed('RAVI SHARMA with', 30, at, { source: 'mail', mailHash: 'mail:famapp.in|3|30' })
  const shop = Object.values(records).find((r) => r.amount === 20)!
  records = { ...records, [shop.id]: { ...shop, title: 'Tea Stall', mailHash: 'mail:famapp.in|4|20' } }
  settings.smsRepaired = 3
  await scanSms()
  expect(list().sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([['Tea Stall', 20, 'spent'], ['RAVI SHARMA', 30, 'spent'], ['ASHA RAO', 60, 'spent'], ['VIJAY KUMAR', 90, 'spent'], ['MUKESH', 90, 'income']])
  await importSms()
  expect(list()).toHaveLength(5)
})

test('money moved between own accounts counts nowhere, also later; what the user takes back stays', async () => {
  const at = NOW - 60 * MIN, out = (amount: string, who: string, ref: string, t: number) => sms(`Dear Customer, Acct XX123 Dr. INR ${amount} on 20/12/26 to ${who}; UPI: ${ref}; Bal INR 5.00`, t, 'JX-CANBNK-S')
  const got = (amount: string, t: number) => sms(`You received Rs.${amount} from someone@yesfam with txn ID FMPIB7126033472`, t, 'JX-TRIOTK-S')
  inbox = [
    sms('Dear Asha Rao, As submitted by you, your folio is updated', NOW - 40 * 864e5, 'AX-HDFCMF-S'),
    out('700.00', 'ASHA RAO', '634512345678', at), got('700.00', at + MIN),
    out('90.00', 'VIJAY KUMAR', '634512345672', at + 1000), got('90.00', at + MIN + 1000), // passed on to someone else: both count
    out('60.00', 'ASHA RAO', '634512345673', at + 2000), got('60.00', at + 30 * MIN), // too far apart to be sure
  ]
  expect(await importSms()).toBe(4)
  expect(settings.ownNames).toEqual(['asha rao'])
  expect(list().map((r) => r[1]).sort()).toEqual([60, 60, 90, 90])
  // The second half comes with a later check.
  inbox.push(out('45.00', 'ASHA RAO', '634512345674', NOW - 2 * MIN)); await importSms()
  expect(list()).toHaveLength(5)
  inbox.push(got('45.00', NOW - MIN)); await importSms()
  expect(list()).toHaveLength(4)
  for (const r of Object.values(records)) if (r.amount === 45) records = { ...records, [r.id]: { ...r, deletedAt: undefined } }
  inbox.push(out('12.00', 'TEA STALL', '634512345675', NOW)); await importSms()
  expect(list()).toHaveLength(7)
})
