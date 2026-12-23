import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { AnyRecord } from '../types'

const dk = new Uint8Array(32).fill(7)
const state: { records: Record<string, AnyRecord> } = { records: {} }
let failSave = false
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('../store/vault', () => ({
  newId: () => 'random', dataKey: () => dk.slice(),
  useVault: { getState: () => ({ records: state.records, save: async (r: AnyRecord) => { if (failSave) throw new Error('disk full'); state.records = { ...state.records, [r.id]: r } } }) },
}))
vi.mock('./server', () => ({ serverLink: async () => undefined, serverInbox: {}, upgradeDeviceLogin: async () => null }))
vi.mock('./serverNative', () => ({ enableServerBackground: async () => {} }))
const { inboxAfterUnlock, lockedNote } = await import('./inboxSync')
const { dropLocal, ensureInboxKey } = await import('../lib/inbox')
const { ready } = await import('../crypto/core')
const { db } = await import('../db/db')

beforeAll(async () => { await ready() })
beforeEach(async () => { await db.meta.clear(); state.records = {}; failSave = false })

test('a note written while locked is a saved record after unlock, once', async () => {
  await ensureInboxKey(dk.slice())
  await dropLocal('300 chai pe kharch')
  const { added, failed } = await inboxAfterUnlock()
  expect(failed).toBe(0)
  expect(added).toHaveLength(1)
  expect(Object.values(state.records)).toMatchObject([{ type: 'expense', kind: 'spent', amount: 300 }])
  expect((await inboxAfterUnlock()).added).toHaveLength(0)
  expect(Object.keys(state.records)).toHaveLength(1)
})

test('if saving fails the note waits for the next unlock', async () => {
  await ensureInboxKey(dk.slice())
  await dropLocal('kal 5 baje dentist')
  failSave = true
  expect(await inboxAfterUnlock()).toEqual({ added: [], drafts: [], failed: 1 })
  failSave = false
  expect((await inboxAfterUnlock()).added).toMatchObject([{ type: 'task' }])
})

test('text shared from another app is only a draft; nothing is saved', async () => {
  await ensureInboxKey(dk.slice())
  await dropLocal('500 Ramesh ko dena hai', true)
  expect(await inboxAfterUnlock()).toEqual({ added: [], drafts: ['500 Ramesh ko dena hai'], failed: 0 })
  expect(state.records).toEqual({})
})

test('times count from when it was written; links and long text become notes', () => {
  const at = new Date(2026, 11, 23, 13, 0).getTime()
  expect(lockedNote('10 minute baad gas band karna', at).fields.due).toBe(at + 600e3)
  expect(lockedNote('Dekh ye https://example.com/a', at)).toMatchObject({ type: 'note', fields: { body: 'Dekh ye https://example.com/a' } })
  expect(lockedNote('doodh\nbread\neggs', at)).toMatchObject({ type: 'note', fields: { title: 'doodh', body: 'doodh\nbread\neggs' } })
  expect(lockedNote('har 2 ghante paani peena', at).fields.every).toMatchObject({ from: '08:00', to: '22:00' })
})
