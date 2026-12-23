// The English examples the app itself shows must work when typed as they are.
import { expect, test, vi } from 'vitest'
vi.mock('./engine', async (original) => ({ ...(await original<typeof import('./engine')>()), llm: async () => null }))
import { ask, preview } from './assistant'
import { parseQuick } from '../lib/parse'

const now = new Date(2026, 11, 24, 11, 0)
test.each([
  ['bank tomorrow at 10 am', { type: 'task', fields: { title: 'Bank', due: new Date(2026, 11, 25, 10).getTime() } }],
  ['spent 250 on lunch', { type: 'expense', fields: { kind: 'spent', amount: 250, title: 'Lunch' } }],
  ['lent Rahul 500', { type: 'expense', fields: { kind: 'lent', amount: 500, person: 'Rahul' } }],
  ['passport is in the top drawer', { type: 'item', fields: { title: 'Passport', place: 'top drawer' } }],
  ['passport kept in the locker', { type: 'item' }],
  ['my keys are under the bed', { type: 'item', fields: { title: 'Keys', place: 'under bed' } }],
  ['I put the charger in my blue bag', { type: 'item', fields: { title: 'Charger' } }],
  ['Rahul owes me 700', { type: 'expense', fields: { kind: 'lent', amount: 700, person: 'Rahul' } }],
  ['I owe Neha 300', { type: 'expense', fields: { kind: 'borrowed', amount: 300, person: 'Neha' } }],
  ['where is my passport in the drawer', { type: 'task' }],
  ['meeting is in Delhi', { type: 'task' }],
  ['put milk in the fridge at 6 pm', { type: 'task' }],
  ['medicine at 9 pm', { type: 'med', fields: { times: ['21:00'] } }],
  ['Buy milk tomorrow morning', { type: 'task', fields: { title: 'Buy milk' } }],
])('%s', (text, want) => { expect(parseQuick(text, now)).toMatchObject(want) })

test('examples about what is already there', async () => {
  const day = Date.now() + 864e5
  const base = { createdAt: 1, updatedAt: 1 }
  const records = [
    { ...base, id: 'p', type: 'item', title: 'Passport', place: 'Top drawer' },
    { ...base, id: 'g', type: 'task', title: 'Gym', due: day, done: false, repeat: 'none', remind: true },
  ] as never
  expect((await preview('where is my passport?', records)).text).toContain('Top drawer')
  expect((await ask('move gym to tomorrow at 7 am', records, [])).taskPlan).toBeTruthy()
  expect((await ask('set night review to 22:00', records, [])).settings).toEqual([{ key: 'nightTime', value: '22:00' }])
})

test('money coming back, said in English', async () => {
  const loan = { createdAt: 1, updatedAt: 1, id: 'l', type: 'expense', kind: 'lent', person: 'Rahul', title: 'Lent to Rahul', amount: 500, at: 1, category: 'Udhaar', settled: false } as never
  for (const said of ['Rahul paid me back 200', 'rahul returned 200', 'got 200 back from Rahul']) {
    expect((await preview(said, [loan])).repayPlan, said).toMatchObject({ person: 'Rahul', kind: 'lent', amount: 200 })
  }
})
