// The way people actually talk, in English and Hinglish, through the whole assistant.
// The model is mocked to only chat back: every line must still give the right card.
import { beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn(async () => JSON.stringify({ reply: 'Sure!' })), stripTurnMarkers: (s: string) => s }))
import { ask } from './assistant'
import { ready } from '../crypto/core'

beforeAll(async () => { await ready() })
const NOW = new Date(2026, 11, 14, 16, 30)

const cases: [string, string, Record<string, unknown>][] = [
  ['remind me to call mom tomorrow at 6pm', 'task', { title: 'Call mom', due: new Date(2026, 11, 15, 18).getTime() }],
  ['kal shaam 6 baje mummy ko call karna yaad dilana', 'task', { due: new Date(2026, 11, 15, 18).getTime() }],
  ['20 min baad oven check karna', 'task', { title: 'Oven check' }],
  ['remind me every day at 9pm to take vitamins', 'task', { repeat: 'daily' }],
  ['every monday at 10am team meeting', 'task', { title: 'Team meeting', repeat: 'weekly', due: new Date(2026, 11, 21, 10).getTime() }],
  ['har somvar subah 10 baje meeting', 'task', { repeat: 'weekly', due: new Date(2026, 11, 21, 10).getTime() }],
  ['250 lunch pe kharch hue', 'expense', { title: 'Lunch', amount: 250, kind: 'spent' }],
  ['paid 1200 for electricity bill', 'expense', { title: 'Electricity bill', amount: 1200, kind: 'spent' }],
  ['got salary 50000', 'expense', { title: 'Salary', kind: 'income' }],
  ['rahul ko 500 udhaar diye', 'expense', { kind: 'lent', person: 'Rahul', amount: 500 }],
  ['borrowed 2000 from amit', 'expense', { kind: 'borrowed', person: 'Amit' }],
  ['netflix bill 199 every month on 5th', 'bill', { title: 'Netflix bill', amount: 199, repeat: 'monthly', due: new Date(2027, 0, 5, 9).getTime() }],
  ['my passport expires on 12 march 2030', 'date', { title: 'Passport', kind: 'expiry', date: new Date(2030, 2, 12).getTime() }],
  ["mom's birthday is on 4 june", 'date', { title: "Mom's birthday", kind: 'birthday' }],
  ['take crocin 500 twice a day after food', 'med', { name: 'Crocin', times: ['09:00', '21:00'] }],
  ['crocin din mein do baar khana khane ke baad', 'med', { name: 'Crocin', times: ['09:00', '21:00'] }],
  ['buy milk', 'task', { title: 'Buy milk' }],
  ['doodh lana hai', 'task', { title: 'Doodh lana' }],
  ['remind me to pay rent on the 1st of every month', 'bill', { title: 'Pay rent', repeat: 'monthly', due: new Date(2027, 0, 1, 9).getTime() }],
  ['remind me day after tomorrow at 11 to renew insurance', 'task', { title: 'Renew insurance', due: new Date(2026, 11, 16, 11).getTime() }],
  ['parso 11 baje insurance renew karna', 'task', { due: new Date(2026, 11, 16, 11).getTime() }],
  ['agle shukrawar shaam ko tickets book karni hai', 'task', { due: new Date(2026, 11, 18, 18).getTime() }],
  ['remind me at 7 to go to the gym', 'task', { title: 'Go gym', due: new Date(2026, 11, 14, 19).getTime() }],
  ['set a reminder for 8:30 tonight to call papa', 'task', { title: 'Call papa', due: new Date(2026, 11, 14, 20, 30).getTime() }],
  ['wake me up tomorrow at 6am', 'task', { due: new Date(2026, 11, 15, 6).getTime() }],
  ['har ravivar kamra saaf karna', 'task', { repeat: 'weekly', due: new Date(2026, 11, 20, 9).getTime() }],
  ['20 tareekh ko credit card ka 4500 bill bharna', 'bill', { title: 'Credit card bill', amount: 4500, due: new Date(2026, 11, 20, 9).getTime() }],
  ['petrol 500 dalwaya', 'expense', { title: 'Petrol', amount: 500, kind: 'spent' }],
  ['i gave 1000 to priya', 'expense', { kind: 'lent', person: 'Priya', amount: 1000 }],
  ['priya ne 500 wapas kiye', 'expense', { title: 'Priya', kind: 'income', amount: 500 }],
  ['driving licence 5/8/2031 ko expire ho raha hai', 'date', { title: 'Driving licence', kind: 'expiry', date: new Date(2031, 7, 5).getTime() }],
  ['subah shaam BP ki goli lena', 'med', { name: 'BP', times: ['09:00', '18:00'] }],
  ['submit assignment by friday 5pm', 'task', { title: 'Submit assignment', due: new Date(2026, 11, 18, 17).getTime() }],
  ['remind me every 2 hours to stretch from 10 am to 7 pm', 'task', { title: 'Stretch', every: { minutes: 120, from: '10:00', to: '19:00' } }],
  ['har 15 minute mein aankhon ko aaram dena 10 se 6 ke beech', 'task', { every: { minutes: 15, from: '10:00', to: '18:00' } }],
  ['remind me to drink water in every 30 mins daily in the interval of 8am to 11pm', 'task', { title: 'Drink water', every: { minutes: 30, from: '08:00', to: '23:00' } }],
]

test.each(cases)('%s', async (text, type, fields) => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW)
  try {
    const r = await ask(text, [])
    expect(r.proposals[0]?.type).toBe(type)
    expect(r.proposals[0].fields).toMatchObject(fields)
  } finally { vi.useRealTimers() }
})

// Typed by a real user on the web: "hi" and "Hi lol" became saved tasks. Chat is answered, never saved.
test.each(['hi', 'Hi', 'Hi lol', 'hii', 'hello', 'hey there', 'Hey Ember!', 'good morning', 'gm', 'thanks', 'thank you bhai', 'ok', 'okay thanks', 'hmm', 'haha', 'kaise ho', 'kya haal hai', 'how are you?', 'namaste ji', 'bye', 'test'])('chat is not saved: %s', async (line) => {
  const r = await ask(line, [])
  expect(r.proposals).toEqual([])
  expect(r.taskPlan ?? r.agentPlan ?? r.repayPlan).toBeUndefined()
  expect(r.text).toMatch(/What should I remember/)
})

// Lines that start like chat but are real things to keep still become cards.
test.each([
  ['hi ko 5 baje call karna', 'task'],
  ['ok kal 10 baje bank jaana', 'task'],
  ['thank you card kharidna', 'task'],
  ['good morning alarm 6 baje', 'task'],
  ['ok 200 chai pe kharch', 'expense'],
])('a real capture after a greeting word is kept: %s', async (line, type) => {
  const r = await ask(line, [])
  expect(r.proposals[0]?.type).toBe(type)
})
