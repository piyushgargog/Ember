import { beforeEach, expect, test, vi } from 'vitest'

const inbox: { id: string; address: string; body: string; date: number }[] = []
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({ checkPermissions: async () => ({ sms: 'granted' }), requestPermission: async () => ({ granted: true }), inbox: async ({ since }: { since: number }) => ({ messages: inbox.filter((m) => m.date > since) }) }),
}))
const answers: (string | null)[] = []
vi.mock('../ai/engine', () => ({ llm: vi.fn(async () => answers.shift() ?? null), modelOnDevice: async () => true }))
const saved: { title: string; amount: number; kind: string }[] = []
const records: Record<string, Record<string, unknown>> = {}
const trashed: string[] = []
const settings: Record<string, unknown> = {}
vi.mock('../store/vault', () => ({
  live: (rs: Record<string, Record<string, unknown>>, type: string) => Object.values(rs).filter((r) => r.type === type && !r.deletedAt),
  newId: () => Math.random().toString(36).slice(2),
  useVault: { getState: () => ({
    status: 'unlocked', records, settings,
    save: async (r: { title: string; amount: number; kind: string }) => { saved.push(r) },
    trash: async (id: string) => { trashed.push(id) },
    updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) },
  }) },
}))
const { importSms, scanSms, gemmaSmsPass, readDecision } = await import('./smsImport')

beforeEach(() => {
  inbox.length = 0; saved.length = 0; trashed.length = 0; answers.length = 0
  for (const k of Object.keys(settings)) delete settings[k]
  for (const k of Object.keys(records)) delete records[k]
})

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

test('one odd SMS does not stop the others, and the last-read time still moves on', async () => {
  settings.smsLastRead = 1
  inbox.push({ id: '1', address: 'JK-CANBNK-S', body: undefined as unknown as string, date: 1765790000000 })
  inbox.push({ id: '2', address: 'JK-CANBNK-S', body: 'Dear Customer, Acct XXX123 Dr. INR 45.00 on 15/12/26 to RAMESH KUMAR; UPI: 634512345678; Bal INR 812.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', date: 1765791000000 })
  expect(await importSms()).toBe(1)
  expect(saved.map((e) => [e.title, e.amount])).toEqual([['RAMESH KUMAR', 45]])
  expect(settings.smsLastRead).toBe(1765791000000)
  expect(settings.smsScan).toMatchObject({ read: 2, added: 1 })
})

test('entries an older parser saved are corrected once from the inbox; edited ones stay', async () => {
  settings.smsLastRead = Date.now()
  const at = Date.now() - 864e5
  const mandate = { id: '5', address: 'JK-CANBNK-S', body: 'UPI Autopay Mandate for PhonePe Mutual Funds BSECL debit of Rs.600.00 is scheduled on 16/12/2026 for the PhonePe Recurri with abc@ybl Please ensure sufficient balance in your account. To stop, PAUSE/REVOKE mandate- Canara Bank.', date: at }
  const upi = { id: '6', address: 'JK-CANBNK-S', body: 'Dear Customer, Acct XXX123 Dr. INR 45.00 on 15/12/26 to RAMESH KUMAR; UPI: 634512345678; Bal INR 812.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', date: at + 1 }
  inbox.push(mandate, upi)
  const old = (id: string, title: string, amount: number, date: number, edited = false) =>
    ({ id, type: 'expense', title, amount, kind: 'spent', category: 'Other', source: 'sms', smsHash: `JK-CANBNK-S|${date}|${amount}`, createdAt: 1000, updatedAt: edited ? 99999 : 1000 })
  records.a = old('a', 'stop', 600, at)
  records.b = old('b', 'CANBNK-S', 45, at + 1)
  records.c = old('c', 'my own name', 45, at + 1, true)
  expect(await scanSms()).toEqual({ added: 0, fixed: 2 })
  expect(trashed).toEqual(['a'])
  // The second save only adds the payment number to the entry.
  expect(saved.slice(0, 1)).toMatchObject([{ id: 'b', title: 'RAMESH KUMAR', amount: 45, kind: 'spent' }])
  expect(settings.smsRepaired).toBe(4)
  saved.length = 0; trashed.length = 0
  expect(await scanSms()).toEqual({ added: 0, fixed: 0 })
})

test('a last-read time stuck in the future heals, and today\'s payments are added', async () => {
  settings.smsLastRead = Date.now() + 30 * 864e5 // set once by an SMS with a wrong date
  const today = Date.now() - 3600_000
  const wrongDate = Date.now() + 864e5
  inbox.push({ id: '9', address: 'JK-CANBNK-S', body: 'Dear Customer, Acct XXX123 Dr. INR 45.00 on 15/12/26 to RAMESH KUMAR; UPI: 634512345678; Bal INR 812.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', date: today })
  inbox.push({ id: '10', address: 'JK-CANBNK-S', body: 'Dear Customer, Acct XXX123 Dr. INR 99.00 on 15/12/26 to FUTURE SHOP; UPI: 634512345679; Bal INR 700.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', date: wrongDate })
  expect(await importSms()).toBe(2)
  expect(settings.smsLastRead).toBe(today)
  saved.length = 0
  records.x = { id: 'x', type: 'expense', smsHash: `JK-CANBNK-S|${today}|45`, deletedAt: 1 }
  records.y = { id: 'y', type: 'expense', smsHash: `JK-CANBNK-S|${wrongDate}|99` }
  expect(await importSms()).toBe(0)
})

test('entries the first correction saved are corrected again; the user\'s own edits stay', async () => {
  settings.smsLastRead = Date.now()
  settings.smsRepaired = 2
  const at = Date.now() - 864e5
  const limit = { id: '20', address: 'AX-SSFBNK-S', body: 'Dear Customer, You can initiate your first transaction with max limit of Rs.5000 After the freeze period of 24 hours,', date: at }
  const promo = { id: '21', address: 'AD-MOBIKW-P', body: "DON'T LET THIS CASHBACK GO! Get up to Rs.100 Cashback on your next UPI transaction.", date: at + 1 }
  inbox.push(limit, promo)
  // Saved by the first correction this evening: later than created, no mark of its own.
  records.l = { id: 'l', type: 'expense', title: 'SSFBNK', amount: 5000, kind: 'spent', source: 'sms', smsHash: `AX-SSFBNK-S|${at}|5000`, createdAt: 1000, updatedAt: Date.now() - 60_000 }
  records.p = { id: 'p', type: 'expense', title: 'Rs.100 Cashback', amount: 100, kind: 'spent', source: 'sms', smsHash: `AD-MOBIKW-P|${at + 1}|100`, createdAt: 1000, updatedAt: Date.now() - 60_000, smsAt: Date.now() - 60_000 }
  // Edited by the user after Ember wrote it.
  records.u = { id: 'u', type: 'expense', title: 'Rent', amount: 5000, kind: 'spent', source: 'sms', smsHash: `AX-SSFBNK-S|${at}|5000`, createdAt: 1000, updatedAt: Date.now(), smsAt: Date.now() - 3600_000 }
  expect(await scanSms()).toEqual({ added: 0, fixed: 2 })
  expect(trashed.sort()).toEqual(['l', 'p'])
})

test('Gemma decides, but an amount that is not written in the SMS is never taken', () => {
  const body = 'Paid Rs 1,250.50 to CHAI POINT'
  expect(readDecision('{"payment":true,"amount":1250.5,"kind":"spent","merchant":"Chai Point"}', body)).toMatchObject({ amount: 1250.5, merchant: 'Chai Point' })
  expect(readDecision('{"payment":true,"amount":9999,"kind":"spent","merchant":"x"}', body)).toBeNull()
  expect(readDecision('{"payment":false}', body)).toMatchObject({ payment: false })
  expect(readDecision('sorry', body)).toBeNull()
  expect(readDecision('{"payment":true,"amount":1250.5,"kind":"spent","merchant":"9876543210"}', body)?.merchant).toBe('')
})

test('Gemma reads what the parser could not, fixes older entries itself, leaves edited ones, and Undo restores all', async () => {
  settings.smsRepaired = 4
  const at = Date.now() - 864e5
  settings.smsUnread = [{ id: '30', address: 'JK-ODDBNK-S', body: 'Amt Rs 75 gone to MOMO STALL via upi', date: at }]
  inbox.push({ id: '31', address: 'AD-SHOPXX-S', body: 'Get Rs 100 back on your next order', date: at + 1 })
  inbox.push({ id: '32', address: 'JK-CANBNK-S', body: 'Acct debited INR 40 for TEA', date: at + 2 })
  records.ad = { id: 'ad', type: 'expense', title: 'SHOPXX', amount: 100, kind: 'spent', source: 'sms', smsHash: `AD-SHOPXX-S|${at + 1}|100`, createdAt: 1000, updatedAt: 1000, at: at + 1 }
  records.mine = { id: 'mine', type: 'expense', title: 'My tea', amount: 40, kind: 'spent', source: 'sms', smsHash: `JK-CANBNK-S|${at + 2}|40`, createdAt: 1000, updatedAt: Date.now(), smsAt: 2000, at: at + 2 }
  answers.push('{"payment":true,"amount":75,"kind":"spent","merchant":"Momo Stall"}', '{"payment":false}')
  const r = await gemmaSmsPass()
  expect(r).toMatchObject({ added: 1, fixed: 1 })
  expect(saved.map((e) => [e.title, e.amount])).toEqual([['Momo Stall', 75]])
  expect(trashed).toEqual(['ad'])
  expect(settings.smsUnread).toEqual([])
  expect(answers).toEqual([]) // the edited entry was not even shown to Gemma
  const momo = saved[0] as unknown as { id: string }
  records[momo.id] = { ...momo }
  saved.length = 0
  await r.undo()
  expect(saved).toMatchObject([{ id: 'ad', title: 'SHOPXX' }])
  expect(trashed).toEqual(['ad', momo.id])
})

test('when Gemma cannot load, nothing is dismissed or changed', async () => {
  settings.smsUnread = [{ id: '40', address: 'JK-ODDBNK-S', body: 'Amt Rs 75 gone to MOMO STALL', date: 1 }]
  expect(await gemmaSmsPass()).toMatchObject({ added: 0, fixed: 0 })
  expect((settings.smsUnread as unknown[]).length).toBe(1)
})
