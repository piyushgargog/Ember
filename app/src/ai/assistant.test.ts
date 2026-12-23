import { afterEach, beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn() }))
import { ask, search, facts, secondOpinion, weekFacts, weekText } from './assistant'
import { llm } from './engine'
import { blank } from '../lib/blank'
import { ready } from '../crypto/core'
import { alertsFor } from '../lib/reminders'
import type { AnyRecord, Task } from '../types'

const recs = [
  { id: '1', type: 'note', title: 'Bank locker number', body: 'locker 42', secret: true, createdAt: 1, updatedAt: 1, tags: [], checklist: [], attachments: [], pinned: false },
  { id: '2', type: 'note', title: 'Bank timings', body: '10 to 4', createdAt: 1, updatedAt: 1, tags: [], checklist: [], attachments: [], pinned: false },
  { id: '3', type: 'vault', title: 'Bank login', kind: 'login', password: 'hunter2', secret: true, createdAt: 1, updatedAt: 1, attachments: [] },
] as unknown as AnyRecord[]

beforeAll(async () => { await ready() })

test('secret items never reach the AI context', () => {
  const hits = search(recs, 'bank')
  expect(hits.map((r) => r.id)).toEqual(['2'])
  expect(JSON.stringify(facts(recs))).not.toContain('locker')
  expect(JSON.stringify(facts(recs))).not.toContain('hunter2')
})

afterEach(() => {
  vi.useRealTimers()
  vi.mocked(llm).mockReset()
})

test.each(['2:20', '2.20', '2 20'])('previews the %s reminder without waiting for Gemma', async (time) => {
  const now = new Date(2026, 11, 13, 13, 50)
  vi.useFakeTimers()
  vi.setSystemTime(now)

  const due = new Date(2026, 11, 13, 14, 20).getTime()
  const { proposals } = await ask(`mujhe ${time} pe padhna yaad dilana`, [])
  expect(proposals).toHaveLength(1)
  const [proposal] = proposals
  expect(proposal).toMatchObject({ type: 'task', fields: { due, remind: true } })
  expect(proposal.summary).toContain('2:20')
  expect(alertsFor([blank(proposal.type, proposal.fields)], now.getTime(), due + 60000)[0]?.at).toBe(due)
  expect(llm).not.toHaveBeenCalled()
})

test('does not attach one time to several tasks when Gemma drops it', async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({
    add: [{ type: 'task', text: 'padhna' }, { type: 'task', text: 'walk karna' }],
  }))

  const { proposals } = await ask('2:20 pe padhna aur walk karna', [])
  expect(proposals).toHaveLength(2)
  expect(proposals.map((p) => p.fields.due)).toEqual([undefined, undefined])
})

test.each([
  '2 minute baad Rust alarm test yaad dilana',
  '2 minute baad Rust alarm test yaad dilana?',
  '2 minat baad Rust alarm test yaad dilana',
  '2 minat Rust alarm test yaad dilana',
  'दो मिनट बाद Rust alarm test याद दिलाना',
])('immediately previews %s', async (command) => {
  const now = new Date(2026, 11, 13, 13, 50)
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const { proposals } = await ask(command, [])
  const due = now.getTime() + 120000
  expect(proposals).toHaveLength(1)
  const [proposal] = proposals
  expect(proposal).toMatchObject({ type: 'task', fields: { title: 'Rust alarm test', due, remind: true } })
  expect(alertsFor([blank(proposal.type, proposal.fields)], now.getTime(), due + 60000)[0]?.at).toBe(due)
  expect(llm).not.toHaveBeenCalled()
})

test('keeps a reminder lookup read-only', async () => {
  expect((await ask('kab 2:20 wala reminder hai?', [])).proposals).toEqual([])
  expect((await ask('kya tum 2 minute baad awaaz dekar yaad dila do?', [])).proposals).toEqual([])
})

test('uses a Gemma reminder tool when the local parser does not understand the timing', async () => {
  vi.useFakeTimers()
  const now = new Date(2026, 11, 13, 13, 50).getTime()
  vi.setSystemTime(now)
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ reminder: { title: 'Walk', afterSeconds: 120 } }))
  const reply = await ask('Walk ka alarm do pal nahi, do minnit baad lagao', [])
  expect(reply.usedModel).toBe(true)
  expect(reply.proposals).toMatchObject([{ type: 'task', fields: { title: 'Walk', due: now + 120000, remind: true } }])
  expect((await ask('Kab walk ka alarm lagega?', [])).proposals).toEqual([])
})

test.each([
  ['Note: Meeting: room B-204, 7:30 pm', 'note', { title: 'Meeting', body: 'room B-204, 7:30 pm' }],
  ['Aaj coffee pe ₹180 kharch kiye', 'expense', { amount: 180 }],
  ['Maine passport blue drawer mein rakha', 'item', { title: 'Passport', place: 'blue drawer' }],
  ['15 January Riya ka birthday', 'date', { kind: 'birthday' }],
  ['Har roz subah 8 baje vitamin tablet', 'med', { times: ['08:00'] }],
  ['Kal 6 baje wifi bill 900', 'bill', { amount: 900 }],
] as const)('creates the correct preview for %s', async (input, type, fields) => {
  expect((await ask(input, [])).proposals).toMatchObject([{ type, fields }])
  expect(llm).not.toHaveBeenCalled()
})

test('offers matching tasks for an explicit edit without asking the model', async () => {
  const task = { id: 'a', type: 'task', title: 'Gym', createdAt: 0, updatedAt: 1, remind: true, priority: 'normal', repeat: 'none', done: false } satisfies Task
  const planned = await ask('Gym ko kal shaam 7 baje shift karo', [task, { ...task, id: 'b' }, { ...task, id: 'c', secret: true }])
  expect(planned.taskPlan?.change.kind).toBe('reschedule')
  expect(planned.taskPlan?.choices.map(({ id }) => id)).toEqual(['a', 'b'])
  expect(planned.proposals).toEqual([])
  expect(llm).not.toHaveBeenCalled()
})

test('previews several record types from one message', async () => {
  const reply = await ask('Coffee ₹150 kharch; 2 minute baad walk yaad dilana; Note: Project plan: Send the draft', [])
  expect(reply.proposals.map((p) => p.type)).toEqual(['expense', 'task', 'note'])
})

test('lists and opens eligible records locally across record types', async () => {
  const notes = await ask('Notes dikhao', recs)
  expect(notes.recordPlan?.matches.map(({ id }) => id)).toEqual(['2'])
  expect((await ask('Find locker', recs)).recordPlan?.matches).toEqual([])
  expect((await ask('Edit Bank timings', recs)).recordPlan?.action.operation).toBe('edit')
  expect(llm).not.toHaveBeenCalled()
})

test('previews a typed Gemma action without changing the original note', async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({
    action: { operation: 'append_note', query: 'Bank timings', kind: 'note', value: 'Closed on Monday' },
  }))
  const reply = await ask('Bank timings me Closed on Monday jod do', recs)
  expect(reply.recordPlan).toMatchObject({ matches: [{ id: '2', body: '10 to 4' }], action: { value: 'Closed on Monday' } })
  expect(reply.proposals).toEqual([])
})

test('grounds a noisy model query in the record named by the user', async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({
    action: { operation: 'append_note', query: 'Bank timings wale note', kind: 'note', value: 'Closed on Monday' },
  }))
  const reply = await ask('Bank timings wale note me Closed on Monday jod do', recs)
  expect(reply.recordPlan?.matches.map(({ id }) => id)).toEqual(['2'])
  expect(llm).toHaveBeenCalledWith(expect.any(String), expect.not.stringContaining('10 to 4'), 512, false, expect.objectContaining({ type: 'object' }))
})

test('ignores an unsolicited trash action and invalid tool payloads', async () => {
  const action = { operation: 'trash', query: 'Bank timings', kind: 'note' }
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ action }))
  expect((await ask('Bank timings ke baare me batao', recs)).recordPlan).toBeUndefined()
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ action: { ...action, extra: 'purge' } }))
  expect((await ask('Bank timings hata do', recs)).recordPlan).toBeUndefined()
})

test('replaces a model claim of success with the actual status when no action was proposed', async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ reply: 'Kar diya', add: [] }))
  const reply = await ask('Agent test wale note mein second line jod do', recs)
  expect(reply).toMatchObject({ text: expect.stringMatching(/^Koi change save nahi hua/), proposals: [] })
  expect(reply.recordPlan).toBeUndefined()
  expect(llm).toHaveBeenCalledWith(expect.stringContaining('"change"'), expect.any(String), 512, false, expect.objectContaining({ type: 'object' }))
})

test('weekly review counts the last 7 days and looks 7 days ahead', () => {
  const now = new Date(2026, 11, 13, 20).getTime()
  const day = 864e5
  const task = (over: Partial<Task>) => ({ ...blank('task'), ...over }) as Task
  const records = [
    task({ id: 'w1', title: 'Gas cylinder book', done: true, doneAt: now - 2 * day }),
    task({ id: 'w2', title: 'Old finished', done: true, doneAt: now - 10 * day }),
    task({ id: 'w3', title: 'Bank KYC', due: now - day }),
    task({ id: 'w4', title: 'Dentist', due: now + 2 * day }),
    task({ id: 'w5', title: 'Hidden', due: now + day, secret: true }),
    { ...blank('expense'), id: 'e1', title: 'Chai', amount: 250, category: 'Food', kind: 'spent', at: now - day } as AnyRecord,
    { ...blank('expense'), id: 'e2', title: 'Last month', amount: 900, category: 'Food', kind: 'spent', at: now - 20 * day } as AnyRecord,
  ]
  const w = weekFacts(records, now)
  expect(w.done.map((t) => t.title)).toEqual(['Gas cylinder book'])
  expect(w.slipped.map((t) => t.title)).toEqual(['Bank KYC'])
  expect(w.ahead.map((t) => t.title)).toEqual(['Dentist'])
  expect(w.spent).toBe(250)
  const text = weekText(w)
  expect(text).toContain('Gas cylinder book')
  expect(text).not.toContain('Hidden')
})

test("the user's own words: a 30-minute water reminder from 8 am to 11 pm becomes a card, without asking the model", async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ reply: 'Sure, stay hydrated!' })) // what the phone's model would say instead
  const r = await ask('remind me to drink water in every 30 mins daily in the interval of 8am to 11pm', [])
  console.log('CARD', JSON.stringify(r.proposals[0]?.fields), '|', r.text)
  expect(llm).not.toHaveBeenCalled()
  expect(r.proposals).toHaveLength(1)
  expect(r.proposals[0].fields.every).toMatchObject({ minutes: 30, from: '08:00', to: '23:00' })
  expect(r.proposals[0].fields.title).toBe('Drink water')
})

// Slips real Gemma made on 2026-12-23, word for word.
const slipRecs = () => [
  { ...blank('task'), id: 'gym', title: 'Gym', updatedAt: 1 }, { ...blank('task'), id: 'kyc', title: 'Bank KYC', updatedAt: 1 },
  { ...blank('bill'), id: 'wifi', title: 'Wifi bill', amount: 799, due: Date.now() + 2 * 864e5, updatedAt: 1 },
] as AnyRecord[]

test('whole steps inside a broken answer still count', async () => {
  vi.mocked(llm).mockResolvedValue('```json { "reply":"Gym ko weekly repeat kar diya.","add":[],"change":[{"do":"set","ref":"r1","field":"repeat","value":"weekly"}],"run":["r1","add":["Gym weekly repeat"]} } ```')
  const r = await ask('gym ko weekly repeat kar do', slipRecs())
  expect(r.agentPlan?.changes.map((c) => [c.record.id, c.patch])).toEqual([['gym', { repeat: 'weekly' }]])
})

test('a broken step voids the whole broken answer', async () => {
  vi.mocked(llm).mockResolvedValue('{"change":[{"do":"set","ref":"r1","field":"repeat","value":"weekly"},{"do":"set","ref":"r1","field":"priority" "high"}],"run":["r1","add":["x"]}')
  expect((await ask('gym ko weekly repeat aur high priority kar do', slipRecs())).agentPlan).toBeUndefined()
})

test('a note Gemma wrote as a new item goes into the record it names', async () => {
  vi.mocked(llm).mockResolvedValue('{"reply":"likh diya","add":["Bank KYC: pan card le jaana"],"change":[{"do":"set","ref":"r1","priority":"high","when":"today"}],"run":[]}')
  const r = await ask('bank kyc ko high priority kar do aur uske notes mein likho ki pan card le jaana', slipRecs())
  expect(r.agentPlan?.changes.map((c) => [c.record.id, c.patch])).toEqual([['kyc', { priority: 'high' }], ['kyc', { notes: 'pan card le jaana' }]])
  expect(r.proposals).toHaveLength(0)
})

test('"done" with only a job nobody asked for is sent back once, with the fields it can set', async () => {
  vi.mocked(llm).mockResolvedValueOnce('{"reply":"Wifi bill ka reminder 3 din pehle kar diya.","change":[],"run":["calendar_sync"]}')
    .mockResolvedValueOnce('{"reply":"Ho gaya.","change":[{"do":"set","ref":"r1","field":"remindDaysBefore","value":"3"}]}')
  const r = await ask('wifi bill ka reminder 3 din pehle kar do', slipRecs())
  expect(vi.mocked(llm).mock.calls[1][1]).toContain('remindDaysBefore')
  expect(r.agentPlan?.changes.map((c) => c.patch)).toEqual([{ remindDaysBefore: 3 }])
  expect(r.runs).toBeUndefined()
})

const house = () => [
  { ...blank('bill'), id: 'rent', title: 'Rent', amount: 15000, due: Date.now() + 5 * 864e5, updatedAt: 1 },
  { ...blank('expense'), id: 'rahul', title: 'Lent to Rahul', person: 'Rahul', amount: 500, kind: 'lent', at: Date.now() - 864e5, updatedAt: 1 },
  { ...blank('item'), id: 'keys', title: 'Chabi', place: 'drawer', updatedAt: 1 },
] as AnyRecord[]
const second = async (input: string, gemma: string) => {
  const records = house()
  const quick = await ask(input, records)
  expect(quick.usedModel).toBe(false)
  vi.mocked(llm).mockResolvedValue(gemma)
  return secondOpinion(input, records, [], quick)
}

test('Gemma finds the bill the rules turned into a new card', async () => {
  const records = house(), input = 'makaan malik ne kiraya badha ke 17000 kar diya'
  const quick = await ask(input, records)
  expect(quick.proposals).toHaveLength(1)
  vi.mocked(llm).mockImplementation(async (_s, prompt) => `{"reply":"Rent ab ₹17000.","change":[{"do":"set","ref":"${prompt.match(/(r\d+) bill: Rent/)?.[1]}","field":"amount","value":"17000"}]}`)
  const alt = await secondOpinion(input, records, [], quick)
  expect(alt?.agentPlan?.changes.map((c) => [c.record.id, c.patch])).toEqual([['rent', { amount: 17000 }]])
})

test('no question when Gemma agrees, says nothing useful, or only repeats what is there', async () => {
  expect(await second('300 chai pe kharch', '{"reply":"ok","add":["300 chai pe kharch"]}')).toBeUndefined()
  expect(await second('300 chai pe kharch', 'hmm')).toBeUndefined()
  expect(await second('300 chai pe kharch', '{"reply":"Chai ka kharcha likh diya."}')).toBeUndefined()
  expect(await second('rahul ne 200 wapas kiye', '{"reply":"ok","change":[{"do":"settle","ref":"r1","field":"amount","value":"200"}]}')).toBeUndefined()
  expect(await second('rahul ko 500 udhaar diye', '{"reply":"ok","change":[{"do":"settle","ref":"r1","field":"amount","value":"500"}]}')).toBeUndefined()
})

test('a question the rules made into a card gets Gemma’s answer', async () => {
  const alt = await second('chaabi kaha rakhi thi maine', '{"reply":"Chabi drawer mein hai.","add":[],"change":[]}')
  expect(alt?.text).toBe('Chabi drawer mein hai.')
})

test('sums, settings and jobs get no second look', async () => {
  for (const s of ['aaj kitna kharcha hua?', 'backup le lo', 'night review 10 baje kar do', 'hello']) {
    expect(await secondOpinion(s, house(), [], await ask(s, house()))).toBeUndefined()
  }
  expect(llm).not.toHaveBeenCalled()
})

test('Gemma cannot offer to change another person’s record', async () => {
  const use = (name: string, field: string, value: string) => vi.mocked(llm).mockImplementation(async (_s, prompt) =>
    `{"reply":"ok","change":[{"do":"set","ref":"${prompt.match(new RegExp(`(r\\d+) \\w+: ${name}`))?.[1]}","field":"${field}","value":"${value}"}]}`)
  const records = [...house(), { ...blank('date'), id: 'mom', title: 'Mom birthday', date: Date.now() + 9 * 864e5, kind: 'birthday', yearly: true, updatedAt: 1 } as AnyRecord]
  use('Mom', 'date', '3 august')
  const papa = 'papa ka birthday 3 august ko hota hai'
  expect(await secondOpinion(papa, records, [], await ask(papa, records))).toBeUndefined()
  use('Lent to Rahul', 'amount', '250')
  const aman = 'maine aman ko 250 diye the wapas lene hain'
  expect(await secondOpinion(aman, records, [], await ask(aman, records))).toBeUndefined()
})

test('Gemma cannot write in the notes of a record that was not named', async () => {
  const input = 'aadhe ghante baad gas band karni hai', records = house()
  const quick = await ask(input, records)
  vi.mocked(llm).mockImplementation(async (_s, prompt) => `{"reply":"ok","change":[{"do":"set","ref":"${prompt.match(/(r\d+) bill: Rent/)?.[1]}","field":"notes","value":"gas band karna"}]}`)
  expect(await secondOpinion(input, records, [], quick)).toBeUndefined()
})

test('for a question Gemma sees what the open records say, not only their names', async () => {
  const input = 'chaabi kaha rakhi thi maine', records = house()
  const quick = await ask(input, records)
  vi.mocked(llm).mockResolvedValue('{"reply":"Chabi drawer mein hai."}')
  await secondOpinion(input, records, [], quick)
  expect(vi.mocked(llm).mock.calls[0][1]).toContain('₹15000')
})

test('a stray change next to the same new card is not offered', async () => {
  const input = '300 chai pe kharch', records = house()
  const quick = await ask(input, records)
  vi.mocked(llm).mockImplementation(async (_s, prompt) => `{"reply":"ok","add":["300 chai pe kharch"],"change":[{"do":"set","ref":"${prompt.match(/(r\d+) bill: Rent/)?.[1]}","field":"amount","value":"300"}]}`)
  expect(await secondOpinion(input, records, [], quick)).toBeUndefined()
})
