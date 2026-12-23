import { afterEach, beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn(), stripTurnMarkers: (s: string) => s }))
import { ask } from './assistant'
import { llm } from './engine'
import { parseAgentTurn } from './agent'
import { blank } from '../lib/blank'
import { ready } from '../crypto/core'
import type { AnyRecord } from '../types'

beforeAll(async () => { await ready() })
afterEach(() => vi.mocked(llm).mockReset())

const now = Date.now()
const rec = (type: Parameters<typeof blank>[0], over: Record<string, unknown>) => ({ ...blank(type), createdAt: 1, updatedAt: 1, ...over }) as AnyRecord
let records: AnyRecord[] = []
beforeAll(() => { records = [
  rec('task', { id: 'gym', title: 'Gym', due: now + 3600e3, remind: true }),
  rec('bill', { id: 'wifi', title: 'Wifi bill', amount: 799, due: now + 2 * 864e5, repeat: 'monthly' }),
  rec('bill', { id: 'rent', title: 'Rent', amount: 15000, due: now + 3 * 864e5, repeat: 'monthly' }),
  rec('note', { id: 'secret', title: 'Gym locker code', body: '4471', secret: true }),
] })
const replies = (...outs: object[]) => { for (const o of outs) vi.mocked(llm).mockResolvedValueOnce(JSON.stringify(o)) }

test('looks first, then plans a change on what it saw', async () => {
  replies({ look: { kind: 'task', query: 'gym' } }, { reply: 'Confirm karo.', add: [], change: [{ do: 'complete', ref: 'r1' }] })
  const r = await ask('gym wala task done kar do yaar', records)
  expect(r.agentPlan?.changes.map((c) => [c.step.do, c.record.id])).toEqual([['complete', 'gym']])
  expect(vi.mocked(llm).mock.calls[1][1]).toMatch(/RESULT:\nr1 [Tt]ask: Gym/)
  expect(vi.mocked(llm).mock.calls[1][1]).not.toContain('4471') // secrets are never shown
})

test('several steps in one request: list bills, mark the paid ones', async () => {
  replies({ look: { kind: 'bill', when: 'week' } }, { reply: 'Wifi paid kar raha hoon.', change: [{ do: 'settle', ref: 'r1' }] })
  const r = await ask('is hafte ke bill dekh aur wifi wala bhar diya hai to paid kar do', records)
  expect(r.agentPlan?.changes.map((c) => c.record.id)).toEqual(['wifi'])
  expect(r.agentPlan?.changes[0].label).toMatch(/Paid: Wifi bill ₹799/)
})

test('adds and changes together; adds come back as cards to save', async () => {
  replies({ look: { query: 'gym' } }, { reply: 'Ok', add: ['kal 5 baje dentist', '300 chai pe kharch'], change: [{ do: 'move', ref: 'r1', when: 'kal 7 baje' }] })
  const r = await ask('kal 5 baje dentist, 300 chai pe kharch, aur gym kal 7 baje kar do', records)
  expect(r.proposals.map((p) => p.type)).toEqual(['task', 'expense'])
  expect(r.agentPlan?.changes[0]).toMatchObject({ step: { do: 'move' }, record: { id: 'gym' } })
})

test('cannot act on records it was never shown, or delete without the word', async () => {
  replies({ reply: 'Done', change: [{ do: 'trash', ref: 'r7' }] })
  expect((await ask('rent ka kya scene hai bhai', records)).agentPlan).toBeUndefined()
  replies({ look: { query: 'rent' } }, { reply: 'Done', change: [{ do: 'trash', ref: 'r1' }] })
  const r = await ask('rent wala bill theek karo', records)
  expect(r.agentPlan).toBeUndefined()
  expect(r.text).toMatch(/deletes only when you ask/)
})

test('a question gets an answer, never a change', async () => {
  replies({ look: { kind: 'bill', when: 'week' } }, { reply: 'Wifi ₹799 aur Rent ₹15000 due hain.', change: [{ do: 'settle', ref: 'r1' }] })
  const r = await ask('is hafte kaunse bill due hain?', records)
  expect(r.text).toMatch(/Wifi ₹799/)
  expect(r.agentPlan).toBeUndefined()
})

test('stops looking after three tries and shows what it found', async () => {
  replies({ look: { kind: 'bill' } }, { look: { kind: 'bill' } }, { look: { kind: 'bill' } }, { look: { kind: 'bill' } })
  const r = await ask('bills ka kuch karo', records)
  expect(vi.mocked(llm)).toHaveBeenCalledTimes(4)
  expect(r.text).toMatch(/Found:/)
})

test('strict reading of model turns', () => {
  expect(parseAgentTurn('{"look":{"kind":"vault"}}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","change":[{"do":"purge","ref":"r1"}]}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","change":[{"do":"trash","ref":"gym"}]}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","extra":1}')).toEqual({ reply: 'x', add: [], change: [] }) // stray keys are ignored, never acted on
  expect(parseAgentTurn('sure! {"reply":"ok","add":["buy milk"]}')).toEqual({ reply: 'ok', add: ['buy milk'], change: [] })
})

test('any field of a record can be set, with its value checked', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'Rent 16000 kar diya.', change: [{ do: 'set', ref: 'r1', field: 'amount', value: '16,000' }] })
  const r = await ask('rent ka amount 16000 kar do', records)
  expect(r.agentPlan?.changes).toMatchObject([{ record: { id: 'rent' }, patch: { amount: 16000 } }])
  expect(r.agentPlan?.changes[0].label).toMatch(/Rent: amount → ₹16000/)
})

test('a field that does not exist or a wrong value is skipped, not guessed', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'password', value: 'x' }, { do: 'set', ref: 'r1', field: 'amount', value: 'bahut' }] })
  const r = await ask('rent ka password aur amount badal do', records)
  expect(r.agentPlan).toBeUndefined()
  expect(r.text).toMatch(/no "password" to change/)
  expect(r.text).toMatch(/the amount is not clear/)
})

test('an answer out of format is sent back once, and the second try is used', async () => {
  vi.mocked(llm).mockResolvedValueOnce('Sure! I will mark gym done.')
  replies({ look: { kind: 'task', query: 'gym' } }, { reply: 'ok', change: [{ do: 'complete', ref: 'r1' }] })
  const r = await ask('gym wala task done kar do yaar', records)
  expect(r.agentPlan?.changes.map((c) => c.record.id)).toEqual(['gym'])
  expect(vi.mocked(llm).mock.calls[1][1]).toMatch(/could not be read/)
})

test('two fields of one record change together', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'amount', value: '16000' }, { do: 'set', ref: 'r1', field: 'remindDaysBefore', value: '3' }] })
  const r = await ask('rent ka amount 16000 aur reminder 3 din pehle kar do', records)
  expect(r.agentPlan?.changes.map((c) => c.patch)).toEqual([{ amount: 16000 }, { remindDaysBefore: 3 }])
})

test('app jobs and settings come back for the screen to run', async () => {
  replies({ reply: 'Budget 20000 kiya aur SMS scan kiya.', run: ['sms_scan', 'open_money'], setting: [{ key: 'monthlyBudget', value: 20000 }] })
  const r = await ask('mera monthly budget 20000 kar do aur sms check karke money dikhao', records)
  expect(r.runs).toEqual(['sms_scan', 'open_money'])
  expect(r.settings).toEqual([{ key: 'monthlyBudget', value: '20000' }])
})

test('unknown app jobs, settings and fields make the whole answer invalid', () => {
  expect(parseAgentTurn('{"reply":"x","run":["format_phone"]}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","setting":[{"key":"serverUrl","value":"evil"}]}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","change":[{"do":"set","ref":"r1","value":"5"}]}')).toBeNull()
  expect(parseAgentTurn('{"reply":"x","run":["backup"],"setting":[{"key":"nightTime","value":"22:00"}]}')).toMatchObject({ run: ['backup'], setting: [{ key: 'nightTime', value: '22:00' }] })
})

test('"wala task" names and a task the parser cannot place go to Gemma', async () => {
  replies({ look: { kind: 'task', query: 'gym' } }, { reply: 'ok', change: [{ do: 'complete', ref: 'r1' }] })
  const r = await ask('gym wala task done kar do', records)
  expect(r.taskPlan?.choices.map((c) => c.id) ?? r.agentPlan?.changes.map((c) => c.record.id)).toEqual(['gym'])
  vi.mocked(llm).mockReset()
  replies({ look: { kind: 'task', query: 'evening' } }, { reply: 'ok', change: [{ do: 'complete', ref: 'r1' }] })
  const r2 = await ask('evning jym done kar do', [...records, rec('task', { id: 'jim', title: 'Evening gym' })])
  expect(vi.mocked(llm)).toHaveBeenCalled()
  expect(r2.agentPlan?.changes.map((c) => c.record.id)).toEqual(['jim'])
})

test('adding to a note goes to Gemma, not into a new card', async () => {
  const withNote = [...records, rec('note', { id: 'pass', title: 'Passport', body: 'in the blue file' })]
  replies({ look: { kind: 'note', query: 'passport' } }, { reply: 'Likh diya.', change: [{ do: 'append', ref: 'r1', value: 'renewal 2030 mein hai' }] })
  const r = await ask('passport wale note mein likh do ki renewal 2030 mein hai', withNote)
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes).toMatchObject([{ record: { id: 'pass' }, step: { do: 'append' } }])
})

test('only the new thing is written into the note, not the words of the request', async () => {
  const withNote = [...records, rec('note', { id: 'list', title: 'Groceries', body: 'Milk' })]
  for (const [said, added, value] of [
    ['add eggs to my groceries note', 'eggs to my groceries note', 'eggs'],
    ['groceries note mein ande likh do', 'groceries note mein ande likh do', 'ande'],
  ]) {
    vi.mocked(llm).mockReset()
    replies({ reply: 'ok', add: [added] })
    const r = await ask(said, withNote)
    expect(r.agentPlan?.changes.map((c) => [c.record.id, c.step.do, c.step.value]), said).toEqual([['list', 'append', value]])
  }
})

test('the day the user said wins over the one Gemma wrote', async () => {
  replies({ reply: 'ok', change: [{ do: 'move', ref: 'r1', when: 'kal subah 7 baje' }] })
  const r = await ask('gym parso subah 7 baje kar do', records)
  const day = new Date(now); day.setDate(day.getDate() + 2); day.setHours(7, 0, 0, 0)
  expect(r.agentPlan?.changes.map((c) => [c.record.id, c.due])).toEqual([['gym', day.getTime()]])
  expect(r.text).toBe('Done.') // Gemma's words may name the wrong day
})

test('correcting an amount adds nothing new', async () => {
  const withLoan = [...records, rec('expense', { id: 'u1', title: 'Rahul', person: 'Rahul', amount: 500, kind: 'lent', category: 'Udhaar', at: now })]
  replies({ reply: 'ok', add: ['nahi 700 500'], change: [{ do: 'set', ref: 'r1', field: 'amount', value: '700' }] })
  const r = await ask('rahul ko 500 nahi 700 diye the', withLoan, [], true)
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes.map((c) => c.record.id)).toEqual(['u1'])
})

test('the right amount is taken from the words even when Gemma adds a new entry', async () => {
  const withLoan = [...records, rec('expense', { id: 'u1', title: 'Rahul', person: 'Rahul', amount: 500, kind: 'lent', category: 'Udhaar', at: now })]
  for (const said of ['rahul ko 500 nahi 700 diye the', 'rahul got 700 not 500']) {
    vi.mocked(llm).mockReset()
    replies({ reply: 'Added.', add: ['Lent to Rahul 500'] })
    const r = await ask(said, withLoan, [], true)
    expect(r.proposals, said).toEqual([])
    expect(r.agentPlan?.changes.map((c) => c.patch), said).toEqual([{ amount: 700 }])
    expect(r.text).toBe('Done.')
  }
})

test('a new time for a medicine changes the medicine', async () => {
  const med = (times: string[]) => [...records, rec('med', { id: 'd', name: 'Vitamin D', times, active: true, taken: {} })]
  replies({ reply: 'ok', add: ['vitamin d raat 9 baje'] })
  const r = await ask('vitamin d ab raat 9 baje leni hai', med(['09:00']), [], true)
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes.map((c) => c.patch)).toEqual([{ times: ['21:00'] }])
  // Twice a day: which one is meant is not known.
  vi.mocked(llm).mockReset()
  replies({ reply: 'ok', add: ['vitamin d raat 9 baje'] })
  expect((await ask('vitamin d ab raat 9 baje leni hai', med(['09:00', '20:00']), [], true)).agentPlan).toBeUndefined()
})

test('"60 it was, fix it" sets the amount even when Gemma changes nothing', async () => {
  const withTea = [...records, rec('expense', { id: 'tea', title: 'Chai', amount: 40, kind: 'spent', category: 'Food', at: now })]
  for (const said of ['chai 60 ki thi, theek kar do', 'the chai was 60, fix it']) {
    vi.mocked(llm).mockReset()
    replies({ reply: 'Done.', change: [] }, { reply: 'Done.', change: [] })
    expect((await ask(said, withTea, [], true)).agentPlan?.changes.map((c) => c.patch), said).toEqual([{ amount: 60 }])
  }
})

test('asked to read a note, the note itself is shown', async () => {
  const withNote = [...records, rec('note', { id: 'list', title: 'Groceries', body: 'Milk, bread' })]
  replies({ reply: 'Here is your groceries note.', run: ['open_notes'] })
  expect((await ask('read my groceries note', withNote, [], true)).text).toBe('Groceries\nMilk, bread')
})

test('who owes whom is answered from the records, never by the model', async () => {
  const withUdhaar = [...records, rec('expense', { id: 'u1', title: 'Rahul', person: 'Rahul', amount: 500, kind: 'lent', category: 'Udhaar', at: now }),
    rec('expense', { id: 'u2', title: 'Ramesh', person: 'Ramesh', amount: 300, kind: 'borrowed', category: 'Udhaar', at: now })]
  const r = await ask('mera kitna udhaar baaki hai?', withUdhaar)
  expect(r.text).toBe('• Rahul owes you ₹500\n• You owe Ramesh ₹300')
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
})

test('a setting by name is never turned into a task', async () => {
  replies({ reply: 'Night review 10 baje set kar diya.', add: ['कल रात 10 बजे Night review'] })
  const r = await ask('night review thoda late kar do', records)
  expect(r.proposals).toEqual([])
  expect(r.text).toMatch(/did not understand that setting/)
  vi.mocked(llm).mockReset()
  // Said plainly, the setting is read from the words at once, without the model.
  expect(await ask('night review 10 baje kar do', records)).toMatchObject({ settings: [{ key: 'nightTime', value: '22:00' }], usedModel: false })
  expect(await ask('morning brief 7:30 kar do', records)).toMatchObject({ settings: [{ key: 'morningTime', value: '07:30' }] })
  expect(await ask('budget 20k kar do', records)).toMatchObject({ settings: [{ key: 'monthlyBudget', value: '20k' }] })
  expect(await ask('auto sms band kar do', records)).toMatchObject({ settings: [{ key: 'smsAuto', value: 'false' }] })
  expect(await ask('phone backup off kar do', records)).toMatchObject({ settings: [{ key: 'phoneBackup', value: 'false' }] })
  expect((await ask('phone backup off kar do', records)).runs).toBeUndefined()
  // A wrong one is said, never applied.
  const bad = await ask('night review 25 baje kar do', records)
  expect(bad.settings).toBeUndefined()
  expect(bad.text).toMatch(/Night review needs a time like 08:00/)
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
})

test('a time Gemma dropped from one of several adds comes back from the user words', async () => {
  replies({ reply: 'ok', add: ['milk', 'Papa ko call'] })
  const r = await ask('buy milk and call papa at 8pm', records)
  expect(r.proposals.map((p) => new Date(p.fields.due as number).getHours() || null)).toEqual([null, 20])
})

test('an English field edit goes to Gemma instead of making a new bill', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'amount', value: '15500' }] })
  const r = await ask('set rent amount to 15500', records)
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes[0].patch).toEqual({ amount: 15500 })
})

test('nothing changed means no "done" reply', async () => {
  replies({ look: { kind: 'task', query: 'gym' } }, { reply: 'Kal ka gym cancel kar diya.', change: [{ do: 'trash', ref: 'r1' }] })
  const r = await ask('kal ka gym cancel kar do', records)
  expect(r.agentPlan).toBeUndefined()
  expect(r.text).toMatch(/^Nothing was changed/)
})

test('a delete asks plainly, without claiming it is already done', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'Rent delete kar diya.', change: [{ do: 'trash', ref: 'r1' }] })
  const r = await ask('rent wala bill delete kar do', records)
  expect(r.text).toBe('Delete this? Confirm below.')
})

test('screens open by name, not by searching records', async () => {
  replies({ reply: 'Settings khol raha hoon.', run: 'open_settings' })
  const r = await ask('open settings', records)
  expect(r.runs).toEqual(['open_settings'])
  expect(r.recordPlan).toBeUndefined()
})

test('writing into a note adds to it and never wipes what was there', async () => {
  const withNote = [...records, rec('note', { id: 'pass', title: 'Passport', body: 'in the blue file' })]
  replies({ look: { kind: 'note', query: 'passport' } }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'body', value: 'Passport renewal 2030 mein hai' }] })
  const r = await ask('passport wale note mein likh do ki renewal 2030 mein hai', withNote)
  expect(r.agentPlan?.changes[0].patch).toEqual({ body: 'in the blue file\nPassport renewal 2030 mein hai' })
  vi.mocked(llm).mockReset()
  replies({ look: { kind: 'note', query: 'passport' } }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'body', value: 'locker 2' }] })
  expect((await ask('passport note ka text badal ke locker 2 kar do', withNote)).agentPlan?.changes[0].patch).toEqual({ body: 'locker 2' })
})

test('app jobs the user did not name are not run', async () => {
  replies({ reply: 'ok', add: ['milk', 'call papa at 8pm'], run: ['sms_scan'] })
  const r = await ask('buy milk and call papa at 8pm', records)
  expect(r.runs).toBeUndefined()
  expect(r.proposals).toHaveLength(2)
})

test('a medicine marked done is stopped', async () => {
  const withMed = [...records, rec('med', { id: 'd3', name: 'Vitamin D', times: ['09:00'], active: true, taken: {} })]
  replies({ look: { kind: 'med', query: 'vitamin' } }, { reply: 'ok', change: [{ do: 'complete', ref: 'r1' }] })
  const r = await ask('vitamin d band kar do', withMed)
  expect(r.agentPlan?.changes).toMatchObject([{ record: { id: 'd3' }, patch: { active: false } }])
})

test('naming a kind ("mere notes") hands Gemma those records even when no name matches', async () => {
  const withNotes = [...records, rec('note', { id: 'n1', title: 'Ember test', body: 'gemma check' }), rec('note', { id: 'n2', title: 'Groceries', body: 'atta, doodh' })]
  replies({ reply: 'Do notes hain: Ember test aur Groceries.' })
  await ask('mere notes padh ke batao unme kya kya hai', withNotes)
  const prompt = vi.mocked(llm).mock.calls[0][1]
  expect(prompt).toContain('Ember test')
  expect(prompt).toContain('atta, doodh')
  expect(prompt).not.toContain('4471') // secret notes still never shown
})

test('a question where Gemma only searched gets an answer from the records', async () => {
  replies({ look: { kind: 'bill', when: 'week', query: 'zzz' } }, { look: { kind: 'bill', query: 'zzz' } }, { look: { kind: 'bill', query: 'zzz' } }, { look: { kind: 'bill', query: 'zzz' } })
  const r = await ask('is hafte kaunse bills due hain?', [])
  expect(r.text).toBe('No bills due this week.')
})

test('replies never show the short refs, only record names', async () => {
  replies({ look: { kind: 'bill', query: 'rent' } }, { reply: 'Note r1 update kar diya.', change: [{ do: 'set', ref: 'r1', field: 'amount', value: '16000' }] })
  expect((await ask('rent ka amount 16000 kar do', records)).text).toBe('Rent update kar diya.')
})

test('empty or null fields from a small model are read as not given', () => {
  expect(parseAgentTurn('{"reply":"ok","add":[],"change":[{"do":"trash","ref":"r1","when":"","value":"","field":null}],"run":null,"setting":null}'))
    .toMatchObject({ change: [{ do: 'trash', ref: 'r1' }] })
})

test('clear slips of a small model are read the way they were meant', () => {
  // amount with "settle" is a field change, never "settled"
  expect(parseAgentTurn('{"reply":"ok","change":[{"do":"settle","ref":"r1","when":"today","field":"amount","value":"700"}]}')?.change).toEqual([{ do: 'set', ref: 'r1', when: 'today', field: 'amount', value: '700' }])
  expect(parseAgentTurn('{"change":[{"do":"change","ref":"r1","field":"category","value":"Snacks"}]}')?.change).toMatchObject([{ do: 'set', field: 'category' }])
  expect(parseAgentTurn('{"change":[{"do":"set","ref":"r1","priority":"High"},{"do":"add","ref":"r1","notes":"pan card"}]}')?.change).toMatchObject([{ do: 'set', field: 'priority', value: 'High' }, { do: 'set', field: 'notes', value: 'pan card' }])
  expect(parseAgentTurn('{"reply":"ok","open_money":[],"add":[]}')).toMatchObject({ run: ['open_money'] })
  expect(parseAgentTurn('{"change":[{"do":"explode","ref":"r1"}]}')).toBeNull()
})

test('a task time asked as "remind", clock times and exact dates are understood', async () => {
  const { setField } = await import('./fields')
  const at = new Date(2026, 11, 15, 10)
  const task = rec('task', { id: 't', title: 'KYC', due: at.getTime() + 864e5 }) as never
  expect(new Date((setField(task, 'remind', 'kal 10 baje', at) as { patch: { due: number } }).patch.due).getHours()).toBe(10)
  expect(setField(rec('med', { id: 'm', name: 'D3', times: ['09:00'], active: true, taken: {} }) as never, 'times', '9 AM, 9 PM', at)).toMatchObject({ patch: { times: ['09:00', '21:00'] } })
  const bill = rec('bill', { id: 'b', title: 'Wifi', due: new Date(2026, 11, 17, 18, 30).getTime() }) as never
  const d = new Date((setField(bill, 'due date', '2026-12-25', at) as { patch: { due: number } }).patch.due)
  expect([d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([11, 25, 18, 30])
})

test('spending totals are counted, not guessed, and raw JSON is never shown', async () => {
  const r = await ask('aaj kitna kharcha hua?', records)
  expect(r.text).toMatch(/^Spent today ₹\d+, this month ₹\d+/)
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
  vi.mocked(llm).mockResolvedValue('```json {"reply":"x","open_money" } }```')
  const r2 = await ask('kuch batao yaar mujhe', records)
  expect(r2.text).not.toMatch(/[{}`]/)
})

test('a setting Gemma did not set never becomes a task card', async () => {
  replies({ reply: 'Morning brief kar diya.', run: ['open_tasks'] })
  const r = await ask('morning brief jaldi kar do', records)
  expect(r.proposals).toEqual([])
  expect(r.text).toMatch(/did not understand that setting/)
})

test('jobs said plainly run at once; drive backup is not a phone backup', async () => {
  expect(await ask('backup le lo', records)).toMatchObject({ runs: ['backup'], usedModel: false })
  expect(await ask('drive pe backup kar do', records)).toMatchObject({ runs: ['drive_backup'] })
  expect(await ask('money dikhao', records)).toMatchObject({ runs: ['open_money'] })
  expect(await ask('calendar sync karo', records)).toMatchObject({ runs: ['calendar_sync'] })
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
})

test('Hindi script is read in its Roman form', async () => {
  const r = await ask('बैकअप ले लो', records)
  expect(r.runs).toEqual(['backup'])
  expect((await ask('मेरा कितना उधार बाकी है?', records)).text).toMatch(/owes you|You owe|Nobody owes/)
})

test('a step said as its own key, a job among settings, pin, and a dotted field are read', () => {
  expect(parseAgentTurn('{"reply":"ok","settle":[{"ref":"r1"}]}')?.change).toEqual([{ do: 'settle', ref: 'r1' }])
  expect(parseAgentTurn('{"setting":[{"key":"monthlyBudget","value":"15000"},{"run":["open_money"]}]}')).toMatchObject({ setting: [{ key: 'monthlyBudget' }], run: ['open_money'] })
  expect(parseAgentTurn('{"change":[{"do":"pin","ref":"r1","field":"pin","value":"true"}]}')?.change).toEqual([{ do: 'set', ref: 'r1', field: 'pinned', value: 'true' }])
})

test('the same step on records the user did not name asks which one', async () => {
  replies({ reply: 'Bill pay kar diya.', change: [{ do: 'settle', ref: 'r1' }, { do: 'settle', ref: 'r2' }] })
  const r = await ask('is hafte ke bill paid kar do', records)
  expect(r.agentPlan).toBeUndefined()
  expect(r.text).toMatch(/which one\?/)
})

test('a new item Gemma made for a named note goes into that note', async () => {
  replies({ reply: 'Add kar diya.', add: ['milk to passport'] })
  const r = await ask('add milk to passport note', [...records, rec('note', { id: 'pass', title: 'Passport', body: 'in the blue file' })])
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes[0]).toMatchObject({ record: { type: 'note' } })
  expect(r.agentPlan?.changes[0].label).toMatch(/milk/)
})

test('the answer schema matches what the parser accepts', async () => {
  const { AGENT_SCHEMA } = await import('./agent')
  expect(AGENT_SCHEMA.properties.change.items.properties.do.enum).toEqual(['complete', 'move', 'rename', 'append', 'set', 'trash', 'settle'])
  expect(AGENT_SCHEMA.properties.change.items.properties.field.enum).toEqual(expect.arrayContaining(['amount', 'due', 'notes', 'body', 'times', 'active', 'pinned', 'place']))
  expect(vi.mocked(llm).getMockName).toBeDefined()
})

test('more slips: trash refs as strings, empty keys, a time given as when, a place via move', () => {
  expect(parseAgentTurn('{"reply":"x","trash":["r1"]}')?.change).toEqual([{ do: 'trash', ref: 'r1' }])
  expect(parseAgentTurn('{"change":[{"do":"trash","ref":"r1","when":"","":"r1"}]}')?.change).toEqual([{ do: 'trash', ref: 'r1' }])
  expect(parseAgentTurn('{"change":[{"do":"set","ref":"r1","when":"Thu Dec 25 2026","field":"due"}]}')?.change).toEqual([{ do: 'set', ref: 'r1', when: 'Thu Dec 25 2026', field: 'due', value: 'Thu Dec 25 2026' }])
  expect(parseAgentTurn('{"change":[{"do":"move","ref":"r1","field":"place","value":"almari"}]}')?.change).toMatchObject([{ do: 'set', field: 'place' }])
})

test('asked to change, Gemma changing nothing is reminded once', async () => {
  replies({ reply: 'Gym weekly kar diya.', change: [] }, { reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'repeat', value: 'weekly' }] })
  const r = await ask('gym ko weekly repeat kar do', records)
  expect(r.agentPlan?.changes[0]).toMatchObject({ patch: { repeat: 'weekly' } })
  expect(vi.mocked(llm)).toHaveBeenCalledTimes(2)
})

test('where a named thing is kept is read from its record', async () => {
  const r = await ask('yaar mera passport kidhar rakha tha', [...records, rec('note', { id: 'pass', title: 'Passport', body: 'in the blue file' })])
  expect(r.text).toMatch(/Passport: in the blue file/)
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
})

test('reminder off with no value, append to an amount, and spoken medicine times', async () => {
  replies({ reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'remind', value: null }] })
  const r = await ask('gym ka reminder band kar do', records)
  expect(r.agentPlan?.changes[0]).toMatchObject({ patch: { remind: false } })
  expect(parseAgentTurn('{"change":[{"do":"append","ref":"r1","field":"amount","value":"150"}]}')?.change).toMatchObject([{ do: 'set', field: 'amount' }])
  expect(parseAgentTurn('{"reply":"x","setting":[{"key":"r1","value":"x"}]}')).toBeNull()
  const { setField } = await import('./fields')
  expect(setField(rec('med', { id: 'm', name: 'D', times: ['09:00'], active: true, taken: {} }) as never, 'times', '9 baje aur raat 9 baje')).toMatchObject({ patch: { times: ['09:00', '21:00'] } })
})

test('a correction never also adds a copy of the record', async () => {
  replies({ reply: 'ok', add: ['150 chai kharcha'], change: [{ do: 'set', ref: 'r1', field: 'amount', value: '150' }] })
  const r = await ask('chai wala kharcha 150 ka tha, theek kar do', [...records, rec('expense', { id: 'chai', title: 'Chai', amount: 120, kind: 'spent', category: 'Food', at: Date.now() - 864e5 })])
  expect(r.proposals).toEqual([])
  expect(r.agentPlan?.changes[0]).toMatchObject({ patch: { amount: 150 } })
})

test('wrongly closed brackets from a small model are mended', async () => {
  const { balanceBrackets } = await import('./agent')
  expect(parseAgentTurn('```json { "add":[], "change":[{"do":"set","ref":"r1","field":"category","value":"Snacks"} }, "run":[], "reply":"ok" } ```')?.change).toEqual([{ do: 'set', ref: 'r1', field: 'category', value: 'Snacks' }])
  expect(parseAgentTurn('{ "reply":"ok","add":[],"change":[{"do":"pin","ref":"r1","field":"note"}]} }')?.change).toEqual([{ do: 'set', ref: 'r1', field: 'pinned', value: 'true' }])
  expect(parseAgentTurn('{ "reply":"x","setting":[{"key":"monthlyBudget","value":"15000"},{"run":["open_money"]],"add":[],"change":[]} }')).toMatchObject({ setting: [{ key: 'monthlyBudget', value: '15000' }], run: ['open_money'] })
  expect(parseAgentTurn('{ "reply":"x","setting":[{"key":"monthlyBudget","value":"15000"},{"run":["open_money"]} }')).toMatchObject({ run: ['open_money'] })
  expect(balanceBrackets('{"reply":"a ] } [ text"}')).toBe('{"reply":"a ] } [ text"}')
})

test('"reminder band" put on repeat still turns the reminder off', async () => {
  replies({ reply: 'ok', change: [{ do: 'set', ref: 'r1', field: 'repeat', value: 'off' }] })
  const r = await ask('gym ka reminder band kar do', records)
  expect(r.agentPlan?.changes[0]).toMatchObject({ patch: { remind: false } })
})

test('job names never reach the user; spending questions are counted; fenced broken JSON is mended', async () => {
  replies({ reply: 'Details ke liye open_money use karo.' })
  expect((await ask('rent ke baare mein kuch batao yaar', records)).text).toMatch(/Money screen/)
  vi.mocked(llm).mockReset()
  expect((await ask('tell me this month spending and where I spent them', records)).text).toMatch(/^Spent today ₹\d+, this month ₹\d+/)
  expect(vi.mocked(llm)).not.toHaveBeenCalled()
  expect(parseAgentTurn('```json { "reply":"x","setting":[{"key":"monthlyBudget","value":"15000"},{"run":["open_money"]} } ```')).toMatchObject({ run: ['open_money'], setting: [{ key: 'monthlyBudget' }] })
})
