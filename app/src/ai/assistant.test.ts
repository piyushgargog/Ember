import { afterEach, beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn() }))
import { ask, search, facts, weekFacts, weekText } from './assistant'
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
