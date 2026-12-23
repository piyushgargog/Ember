// The live answer while typing: from the rules alone, for English and Hinglish.
import { beforeAll, expect, test, vi } from 'vitest'
const llm = vi.hoisted(() => vi.fn())
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm, stripTurnMarkers: (s: string) => s }))
import { preview } from './assistant'
import { ready } from '../crypto/core'
import type { AnyRecord } from '../types'

beforeAll(async () => { await ready() })
const base = { createdAt: 1, updatedAt: 1, tags: [] }
const records = [{ ...base, id: 'p', type: 'item', title: 'Passport', place: 'Almari' }, { ...base, id: 'g', type: 'task', title: 'Gym', repeat: 'none', priority: 'normal', done: false, remind: false }] as unknown as AnyRecord[]

test.each(['passport kaha hai', 'passport kaha rakha hai?', 'where is my passport'])('answers "%s" from the records', async (typed) => {
  const r = await preview(typed, records)
  expect(r.proposals).toEqual([])
  expect(r.text).toContain('Almari')
})
test.each(['kal 6 baje cake lana', 'doctor se puchna kab aana hai', 'buy milk tomorrow'])('"%s" is something to add', async (typed) => {
  expect((await preview(typed, records)).proposals).toHaveLength(1)
})
test('a change says what it would do, and Gemma is never asked', async () => {
  expect((await preview('mark gym done', records)).taskPlan?.choices[0].id).toBe('g')
  expect(llm).not.toHaveBeenCalled()
})
