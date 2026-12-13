import { afterEach, beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn() }))
import { ask, search, facts } from './assistant'
import { llm } from './engine'
import { blank } from '../components/Editor'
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

test.each(['2:20', '2.20', '2 20'])('keeps the %s reminder when Gemma drops the time', async (time) => {
  const now = new Date(2026, 11, 13, 13, 50)
  vi.useFakeTimers()
  vi.setSystemTime(now)
  vi.mocked(llm).mockResolvedValue(JSON.stringify({
    reply: 'Save karu?',
    add: [{ type: 'task', text: 'padhna' }],
  }))

  const due = new Date(2026, 11, 13, 14, 20).getTime()
  const { proposals } = await ask(`mujhe ${time} pe padhna yaad dilana`, [])
  expect(proposals).toHaveLength(1)
  const [proposal] = proposals
  expect(proposal).toMatchObject({ type: 'task', fields: { due, remind: true } })
  expect(proposal.summary).toContain('2:20')
  expect(alertsFor([blank(proposal.type, proposal.fields)], now.getTime(), due + 60000)[0]?.at).toBe(due)
})

test('does not attach one time to several tasks when Gemma drops it', async () => {
  vi.mocked(llm).mockResolvedValue(JSON.stringify({
    add: [{ type: 'task', text: 'padhna' }, { type: 'task', text: 'walk karna' }],
  }))

  const { proposals } = await ask('2:20 pe padhna aur walk karna', [])
  expect(proposals).toHaveLength(2)
  expect(proposals.map((p) => p.fields.due)).toEqual([undefined, undefined])
})

test('shows a timed confirmation when Gemma replies without a proposal', async () => {
  const now = new Date(2026, 11, 13, 13, 50)
  vi.useFakeTimers()
  vi.setSystemTime(now)
  vi.mocked(llm).mockResolvedValue(JSON.stringify({ reply: 'Theek hai', add: [] }))

  const { proposals } = await ask('2 minute baad Ember test yaad dilana', [])
  const due = now.getTime() + 120000
  expect(proposals).toHaveLength(1)
  const [proposal] = proposals
  expect(proposal).toMatchObject({ type: 'task', fields: { title: 'Ember test', due, remind: true } })
  expect(alertsFor([blank(proposal.type, proposal.fields)], now.getTime(), due + 60000)[0]?.at).toBe(due)
  expect((await ask('kab 2:20 wala reminder hai?', [])).proposals).toEqual([])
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
