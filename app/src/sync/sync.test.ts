import 'fake-indexeddb/auto'
import { beforeAll, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
import { createVault, ready, rand, sealJSON } from '../crypto/core'
import { compareVV, db, deviceId, setMeta, type EncRow } from '../db/db'
import { useVault } from '../store/vault'
import { makeBundle, mergeBundle, mergeRows, keepConflictCopies } from './backup'
import type { Task } from '../types'

const task = (id: string, title: string, updatedAt: number): Task => ({ id, type: 'task', title, done: false, remind: false, repeat: 'none', priority: 'normal', createdAt: 1, updatedAt } as Task)
let dk: Uint8Array
const remoteRow = (t: Task, vv: Record<string, number>): EncRow => ({ id: t.id, box: sealJSON(dk, t, 'rec/' + t.id), updatedAt: t.updatedAt, vv })

beforeAll(async () => { await ready(); dk = rand(32); await useVault.getState().openWith(dk.slice()) })

test('version vectors', () => {
  expect(compareVV({ a: 2 }, { a: 1 })).toBe('newer')
  expect(compareVV({ a: 1 }, { a: 1, b: 1 })).toBe('older')
  expect(compareVV({ a: 2 }, { a: 1, b: 1 })).toBe('concurrent')
  expect(compareVV({}, {})).toBe('same')
})

test('a newer edit from another device replaces ours; an older one is ignored', async () => {
  const me = await deviceId()
  await useVault.getState().save(task('t1', 'Buy milk', 100))
  const local = (await db.records.get('t1'))!
  // the other device saw our edit and changed it again
  const r1 = await mergeRows([remoteRow(task('t1', 'Buy milk + bread', 200), { ...local.vv, other: 1 })], [])
  expect(r1.losers).toHaveLength(0)
  expect((await db.records.get('t1'))!.vv).toEqual({ [me]: 1, other: 1 })
  // a stale copy from before is ignored
  const r2 = await mergeRows([remoteRow(task('t1', 'Old title', 50), { [me]: 1 })], [])
  expect(r2.changed).toBe(0)
})

test('independent edits on two devices keep both versions', async () => {
  const me = await deviceId()
  await useVault.getState().save(task('t2', 'Call bank', 100)) // vv {me:1}
  await useVault.getState().save({ ...task('t2', 'Call bank about card', 100) }) // vv {me:2}
  const r = await mergeRows([remoteRow(task('t2', 'Call bank today', Date.now() + 1000), { [me]: 1, other: 1 })], [])
  expect(r.losers).toHaveLength(1)
  await useVault.getState().openWith(dk.slice())
  expect(await keepConflictCopies(r.losers)).toBe(1)
  const all = Object.values(useVault.getState().records) as Task[]
  expect(all.find((t) => t.id === 't2')!.title).toBe('Call bank today')
  expect(all.some((t) => t.title === 'Conflict copy — Call bank about card')).toBe(true)
  // running the same conflict again (e.g. on the other device) does not multiply copies
  expect(await keepConflictCopies(r.losers)).toBe(0)
})

test('a permanently deleted record does not come back from another device', async () => {
  const me = await deviceId()
  await useVault.getState().save(task('t3', 'Delete me', 100))
  const before = (await db.records.get('t3'))!
  await useVault.getState().purge('t3')
  // another device still has the old copy and sends it
  const r = await mergeRows([{ ...before }], [])
  expect(r.changed).toBe(0)
  await useVault.getState().openWith(dk.slice())
  expect(useVault.getState().records['t3']).toBeUndefined()
  expect((await db.records.get('t3'))!.vv![me]).toBe(2)
})

test('a changed backup record timestamp fails authentication before import', async () => {
  const sample = createVault({ password: 'A test vault password', prf: rand(32), credId: 'test', prfSalt: '', label: 'Test', kdf: { ops: 1, mem: 1024 * 1024 } })
  await setMeta('header', sample.header)
  const backup = await makeBundle()
  const before = await db.records.toArray()
  const changed = { ...backup, records: backup.records.map((row) => ({ ...row, updatedAt: row.updatedAt + 1 })) }
  await expect(mergeBundle(changed)).rejects.toThrow('Backup integrity check failed')
  expect(await db.records.toArray()).toEqual(before)
  await expect(mergeBundle(backup)).resolves.toBe(0)
})

test('a legacy backup recovers missing authenticated records without replacing local ones', async () => {
  const sample = createVault({ password: 'A second test vault password', prf: rand(32), credId: 'legacy', prfSalt: '', label: 'Test', kdf: { ops: 1, mem: 1024 * 1024 } })
  await setMeta('header', sample.header)
  const before = (await db.records.get('t3'))!
  const missing = task('legacy-missing', 'Legacy test note', 12)
  const backup = {
    format: 'tracker-backup-v1' as const, exportedAt: 50, header: sample.header, files: [],
    records: [remoteRow(task('t3', 'Old record', 40), { old: 2 }), { ...remoteRow(missing, { old: 1 }), updatedAt: 999 }],
  }
  await expect(mergeBundle(backup)).resolves.toBe(1)
  const restored = await db.records.get(missing.id)
  expect(restored?.updatedAt).toBe(missing.updatedAt)
  expect(restored?.vv).toEqual({ [await deviceId()]: 1 })
  expect(await db.records.get('t3')).toEqual(before)
})

test('a damaged settings box does not lock the user out of their records', async () => {
  await ready()
  const v = createVault({ password: 'A third test vault password', prf: rand(32), credId: 'damaged', prfSalt: '', label: 'Test', kdf: { ops: 1, mem: 1024 * 1024 } })
  const t = { id: 'kept-task', type: 'task', title: 'Still here', repeat: 'none', priority: 'normal', done: false, createdAt: 1, updatedAt: 1 } as Task
  await db.records.put({ id: t.id, box: sealJSON(v.dk, t, 'rec/' + t.id), updatedAt: 1, vv: { x: 1 } })
  await setMeta('settings', sealJSON(rand(32), { theme: 'x' }, 'settings')) // sealed with a different key: cannot open
  await useVault.getState().openWith(v.dk)
  expect(useVault.getState().status).toBe('unlocked')
  expect((useVault.getState().records['kept-task'] as Task | undefined)?.title).toBe('Still here')
})
