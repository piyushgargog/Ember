import { beforeEach, expect, test, vi } from 'vitest'
import type { AnyRecord } from '../types'

// The store's own rule: a save that expects an older version is refused.
const state: { records: Record<string, AnyRecord> } = { records: {} }
let clock = 10, failOn = 0, saves = 0
vi.mock('../store/vault', () => ({
  newId: () => 'new',
  useVault: { getState: () => ({
    status: 'unlocked', records: state.records,
    save: async (r: AnyRecord, o?: { expectedUpdatedAt?: number }) => {
      if (++saves === failOn) throw new Error('disk full')
      if (o?.expectedUpdatedAt !== undefined && state.records[r.id]?.updatedAt !== o.expectedUpdatedAt) throw new Error('changed')
      state.records = { ...state.records, [r.id]: { ...r, updatedAt: ++clock } }
    },
    trash: async () => {},
  }) },
}))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./engine', () => ({ llm: vi.fn() }))
const { applyPlan, parseAgentTurn, planChanges, Refs } = await import('./agent')
const { withUndo } = await import('../lib/undo')
const { blank } = await import('../lib/blank')
const { ready } = await import('../crypto/core')
await ready()

const rent = () => state.records.rent as Extract<AnyRecord, { type: 'bill' }>
const twoChanges = () => {
  const refs = new Refs(); refs.show([rent()])
  return planChanges([{ do: 'set', ref: 'r1', field: 'amount', value: '16000' }, { do: 'set', ref: 'r1', field: 'remindDaysBefore', value: '3' }], refs, 'rent 16000 kar do aur 3 din pehle yaad dilana').changes
}
beforeEach(() => {
  saves = 0; failOn = 0
  state.records = { rent: { ...blank('bill'), id: 'rent', title: 'Rent', amount: 15000, remindDaysBefore: 1, due: Date.now() + 5 * 864e5, updatedAt: 1 } as AnyRecord }
})

test('two changes to one record are both saved, and one Undo puts both back', async () => {
  const undo = await withUndo(() => applyPlan(twoChanges()))
  expect([rent().amount, rent().remindDaysBefore]).toEqual([16000, 3])
  await undo()
  expect([rent().amount, rent().remindDaysBefore]).toEqual([15000, 1])
})

test('a change that fails halfway leaves nothing changed', async () => {
  failOn = 2
  await expect(withUndo(() => applyPlan(twoChanges()))).rejects.toThrow('disk full')
  expect([rent().amount, rent().remindDaysBefore]).toEqual([15000, 1])
})

test('a record changed since Gemma saw it is refused before anything is written', async () => {
  const plan = twoChanges()
  state.records = { rent: { ...rent(), updatedAt: 99 } }
  await expect(applyPlan(plan)).rejects.toThrow()
  expect(saves).toBe(0)
})

test('a field put among the settings, and a time without a field, are read as changes', () => {
  expect(parseAgentTurn('{"reply":"ok","change":[],"setting":[{"key":"r1","field":"remind","value":"off"}]}')?.change).toEqual([{ do: 'set', ref: 'r1', field: 'remind', value: 'off' }])
  expect(parseAgentTurn('{"reply":"ok","change":[{"do":"set","ref":"r1","when":"kal 6 baje"}]}')?.change).toEqual([{ do: 'move', ref: 'r1', when: 'kal 6 baje' }])
})
