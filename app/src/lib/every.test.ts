import { expect, test } from 'vitest'
import { everyLabel, everySlots, parseEvery } from './every'
import { parseQuick } from './parse'

test('interval phrases in Hinglish and English', () => {
  expect(parseEvery(' har 1 ghante paani peena ')?.every).toEqual({ minutes: 60 })
  expect(parseEvery(' har ghante pani ')?.every.minutes).toBe(60)
  expect(parseEvery(' har 15 min stretch ')?.every.minutes).toBe(15)
  expect(parseEvery(' har aadhe ghante aankh band ')?.every.minutes).toBe(30)
  expect(parseEvery(' har do ghante ')?.every.minutes).toBe(120)
  expect(parseEvery(' every 30 minutes drink water ')?.every.minutes).toBe(30)
  expect(parseEvery(' hourly ')?.every.minutes).toBe(60)
  expect(parseEvery(' har 5 min ')?.every.minutes).toBe(15) // never more often than every 15 minutes
  expect(parseEvery(' har roz gym ')).toBeNull()
  expect(parseEvery(' kal 5 baje call ')).toBeNull()
})

test('windows: spoken range, day parts and round the clock', () => {
  expect(parseEvery(' har 1 ghante subah 9 se raat 9 tak paani ')?.every).toEqual({ minutes: 60, from: '09:00', to: '21:00' })
  expect(parseEvery(' har 1 ghante 9 se 5 tak ')?.every).toMatchObject({ from: '09:00', to: '17:00' })
  expect(parseEvery(' every 2 hours from 10am to 6pm ')?.every).toMatchObject({ from: '10:00', to: '18:00' })
  expect(parseEvery(' har ghante subah se shaam tak ')?.every).toMatchObject({ from: '08:00', to: '20:00' })
  expect(parseEvery(' har 1 ghante 24 ghante ')?.every).toMatchObject({ from: '00:00', to: '24:00' })
  expect(parseEvery(' har ghante din raat ')?.every).toMatchObject({ from: '00:00', to: '24:00' })
})

test('quick add turns it into a task that asks for hours when none were said', () => {
  const p = parseQuick('mujhe har 1 ghante mein paani peene ki yaad dilana')
  expect(p.type).toBe('task')
  expect(p.fields.title).toBe('Paani peene')
  expect(p.fields.every).toEqual({ minutes: 60 })
  expect(p.summary).toBe('Every 1 hour. Choose the hours')
  expect(parseQuick('har 30 min subah 10 se shaam 6 tak stretch karna').summary).toBe('Every 30 min, 10 am–6 pm')
})

test('slots stay inside the window and align to its start', () => {
  const start = new Date(2026, 11, 14, 15, 17).getTime()
  const end = new Date(2026, 11, 15, 12, 0).getTime()
  const slots = everySlots({ minutes: 60, from: '09:00', to: '21:00' }, start, end).map((t) => new Date(t).toTimeString().slice(0, 5))
  expect(slots).toEqual(['16:00', '17:00', '18:00', '19:00', '20:00', '09:00', '10:00', '11:00'])
  expect(everySlots({ minutes: 60 }, start, end).length).toBeGreaterThan(0) // no hours chosen: rings 8 am–10 pm, never silently not at all
  expect(everySlots({ minutes: 15, from: '00:00', to: '24:00' }, start, start + 10 * 864e5, 150)).toHaveLength(150)
  expect(everyLabel({ minutes: 120, from: '00:00', to: '24:00' })).toBe('Every 2 hours, all day and night')
})

test('a night window runs past midnight, and is caught from the start of the next morning', () => {
  const night = { minutes: 120, from: '22:00', to: '02:00' }
  const start = new Date(2026, 11, 14, 0, 30).getTime(), end = new Date(2026, 11, 15, 0, 30).getTime()
  const hours = everySlots(night, start, end).map((t) => new Date(t).getHours())
  expect(hours).toEqual([22, 0])
  const p = parseEvery('har 2 ghante raat 10 se subah 2 tak paani')
  expect(p?.every).toMatchObject({ minutes: 120, from: '22:00', to: '02:00' })
  expect(parseEvery('har ghante 9 se 9 tak')?.every).toMatchObject({ from: '09:00', to: '21:00' })
})

test('a series saved without hours still rings, 8 am to 10 pm', () => {
  const start = new Date(2026, 11, 14, 16, 30).getTime(), end = new Date(2026, 11, 15, 0, 0).getTime()
  const hours = everySlots({ minutes: 60 }, start, end).map((t) => new Date(t).getHours())
  expect(hours).toEqual([17, 18, 19, 20, 21])
})

test('time windows are understood in English and Hinglish', () => {
  const cases: [string, string, string][] = [
    ['remind me to drink water in every 30 mins daily in the interval of 8am to 11pm', '08:00', '23:00'],
    ['every 45 min check posture between 10am and 6pm', '10:00', '18:00'],
    ['every hour stretch from 9 till 5', '09:00', '17:00'],
    ['every 30 min water between 9 and 6', '09:00', '18:00'],
    ['every hour drink water from morning to night', '08:00', '23:00'],
    ['every hour water from 10pm to 2am', '22:00', '02:00'],
    ['har ghante paani 10 baje se 6 baje ke beech', '10:00', '18:00'],
    ['har ghante paani 10 aur 6 ke beech', '10:00', '18:00'],
    ['har 2 ghante walk subah se shaam tak', '08:00', '20:00'],
    ['har ghante paani dopahar 2 se shaam 6 tak', '14:00', '18:00'],
  ]
  for (const [text, from, to] of cases) expect(parseEvery(text)?.every, text).toMatchObject({ from, to })
})
