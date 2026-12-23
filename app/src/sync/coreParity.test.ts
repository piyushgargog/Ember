// The Rust core (rust/core) and this app must read each other's files and merge the same way.
//  - EMBER_WRITE_FIXTURES=1 writes rust/core/tests/fixtures/from-web.json, which `cargo test -p ember-core` replays.
//  - Without it, this checks from-core.json, which the Rust tests write the same way.
// Every key here is made for the test.
import 'fake-indexeddb/auto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { beforeAll, expect, test, vi } from 'vitest'
import { b64, createVault, formatRecovery, openJSON, rand, ready, sealJSON, unb64, type VaultHeader } from '../crypto/core'
import { db, deviceId, getMeta, setMeta, type EncRow, type VV } from '../db/db'
import { dropLocal, ensureInboxKey, inboxKeyTag, openDrops } from '../lib/inbox'
import { loadFile, saveFile, useVault } from '../store/vault'
import type { AnyRecord } from '../types'
import { keepConflictCopies, makeBundle, mergeBundle, mergeRows, reloadIfUnlocked, type Bundle } from './backup'
import { syncDrive } from './drive'

const { device, remote } = vi.hoisted(() => ({
  device: { id: '' },
  remote: { files: new Map<string, { id: string; name: string; body: string; modifiedTime: string; headRevisionId: string }>(), rev: 0 },
}))
vi.mock('../db/db', async (original) => ({ ...await original<typeof import('../db/db')>(), deviceId: async () => device.id }))
vi.mock('./google', () => ({ getToken: async () => '', signedInEmail: () => undefined, cachedBackgroundDriveFile: async () => undefined, enableBackgroundDrive: async () => {}, gfetch: vi.fn() }))
vi.mock('./serverNative', () => ({ cachedServerFile: async () => undefined, enableServerBackground: async () => {}, serverOutbox: {} }))
vi.mock('./reminderPush', () => ({ wakePhoneForDriveSync: async () => {} }))
vi.mock('../lib/reminders', () => ({ rescheduleNative: async () => {} }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('./server', () => ({
  serverLink: async () => ({ url: 'https://ember.test', device: 'web', token: '', name: 'web' }),
  serverFiles: {
    list: async () => [...remote.files.values()].map(({ body, ...file }) => { void body; return file }),
    download: async (id: string) => { const file = remote.files.get(id); if (!file) throw new Error('404'); return file.body },
    upload: async (name: string, body: string, existing?: string, create?: string) => {
      const id = existing ?? create ?? `web-${++remote.rev}`
      const rev = String(++remote.rev)
      remote.files.set(id, { id, name, body, modifiedTime: new Date(remote.rev * 1000).toISOString(), headRevisionId: rev })
      return id
    },
    remove: async (id: string) => { remote.files.delete(id) },
    newId: async () => `web-${++remote.rev}`,
  },
}))

const FIXTURES = new URL('../../../rust/core/tests/fixtures/', import.meta.url)
const FROM_WEB = new URL('from-web.json', FIXTURES), FROM_CORE = new URL('from-core.json', FIXTURES)
const writing = !!process.env.EMBER_WRITE_FIXTURES
const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)]

async function useDevice(id: string, header: VaultHeader, key: Uint8Array) {
  useVault.getState().lock()
  await Promise.all([db.records.clear(), db.files.clear(), db.meta.clear()])
  device.id = id
  await setMeta('header', header)
  await useVault.getState().openWith(key.slice())
}

/** Every row with its content readable, in id order. */
async function rowsOf(key: Uint8Array) {
  const rows = await db.records.toArray()
  return rows.map((row) => {
    const record = openJSON<Record<string, unknown>>(key, row.box, 'rec/' + row.id)
    if (record.purged) delete record.updatedAt
    return { id: row.id, updatedAt: row.updatedAt, vv: row.vv ?? null, record }
  }).sort((a, b) => (a.id < b.id ? -1 : 1))
}

const TITLES = ['chai 20', 'kal subah doodh lana', 'क्षेत्र वाला काम', 'Ramesh ko 500 dene hain 😀', 'tab\t"quote" \\ \u2028 end', 'half \ud83d']
function randomRow(key: Uint8Array, id: string, devices: string[]): EncRow {
  const updatedAt = 1_766_000_000_000 + Math.floor(Math.random() * 3) * 1000
  const record = Math.random() < 0.1 ? { id, purged: true, updatedAt } : {
    id, type: pick(['task', 'note', 'expense']), title: pick(TITLES), amount: pick([80, 80.55, 0.1, 2.675]), createdAt: 1, updatedAt,
    calEventId: 'cal-1', fromTheFuture: { keep: [1, null, 'x'] },
  }
  if (Math.random() < 0.05) { const med = record as Record<string, unknown>; med.name = med.title; delete med.title }
  const vv: VV = {}
  for (const d of [...devices].sort(() => Math.random() - 0.5)) if (Math.random() < 0.7) vv[d] = 1 + Math.floor(Math.random() * 3)
  return { id, box: sealJSON(key, record, 'rec/' + id), updatedAt, ...(Math.random() < 0.1 ? {} : { vv }) }
}

beforeAll(async () => { await ready() })

test.runIf(writing)('writes what the web app makes, for the Rust core', async () => {
  const made = createVault({ password: 'test only password', prf: rand(32), credId: 'test', prfSalt: '', label: 'Test', kdf: { ops: 1, mem: 1024 * 1024 } })
  const { dk } = made
  const header = { ...made.header, epoch: 2, fromTheFuture: true } as VaultHeader
  const me = 'aaaaaaaaaaaaaaaaaaaaaaaa', other = 'bbbbbbbbbbbbbbbbbbbbbbbb', third = 'cccccccccccccccccccccccc'

  const merges = []
  for (let n = 0; n < 60; n++) {
    await useDevice(me, header, dk)
    const ids = ['r0', 'r1', 'r2', 'r3']
    const before = ids.filter(() => Math.random() < 0.8).map((id) => randomRow(dk, id, [me, other, third]))
    const incoming = [...ids, pick(ids)].map((id) => randomRow(dk, id, [me, other, third]))
    await db.records.bulkPut(before)
    await reloadIfUnlocked()
    const { changed, losers } = await mergeRows(incoming, [])
    await reloadIfUnlocked()
    const conflicts = await keepConflictCopies(losers)
    merges.push({ before, incoming, changed, conflicts, after: await rowsOf(dk) })
  }

  // One device's sync files: a snapshot, then a batch with an edit, a permanent delete and an attachment.
  remote.files.clear()
  await useDevice(other, header, dk)
  const base = { type: 'task', done: false, remind: false, repeat: 'none', priority: 'normal', createdAt: 1, updatedAt: 1 }
  for (const [n, title] of TITLES.entries()) await useVault.getState().save({ ...base, id: 'web' + n, title, fromTheFuture: n } as unknown as AnyRecord)
  await syncDrive()
  await useVault.getState().save({ ...useVault.getState().records.web0, title: 'chai 25' } as AnyRecord)
  await useVault.getState().purge('web1')
  const file = await saveFile(new Blob(['receipt'], { type: 'text/plain' }))
  await syncDrive()
  const drive = { files: [...remote.files.values()].map((f) => ({ ...f, body: f.body.trimEnd() })), rows: await rowsOf(dk), file: file.id }
  const backup = JSON.stringify(await makeBundle())

  const pk = await ensureInboxKey(dk)
  await dropLocal('kal 7 baje doodh')
  await dropLocal('https://example.com', true)
  const inbox = { key: await getMeta('inboxKey'), drops: await getMeta('inboxDrops'), tag: inboxKeyTag(dk, 'server-device', pk), notes: [] as unknown[] }
  await openDrops(dk, async (text, _at, id, shared) => { inbox.notes.push({ text, id, shared }) })

  writeFileSync(FROM_WEB, JSON.stringify({ key: b64(dk), recoveryCode: formatRecovery(made.recovery), header, device: me, merges, drive, backup, inbox }, null, 1) + '\n')
  expect(merges.some((m) => m.conflicts > 0)).toBe(true)
}, 60_000)

test.runIf(!writing && existsSync(FROM_CORE))('reads what the Rust core makes', async () => {
  const made = JSON.parse(readFileSync(FROM_CORE, 'utf8')) as {
    key: string; header: VaultHeader; backup: string; attachment: string; records: Record<string, AnyRecord>; deleted: string
    files: { id: string; name: string; body: string; modifiedTime: string }[]
  }
  const key = unb64(made.key)
  remote.files.clear()
  remote.rev = 1000
  for (const f of made.files) remote.files.set(f.id, { ...f, headRevisionId: f.modifiedTime })
  await useDevice('dddddddddddddddddddddddd', made.header, key)
  await expect(syncDrive()).resolves.toMatchObject({ conflicts: 0, unreadable: 0 })
  expect(useVault.getState().records).toEqual(made.records)
  expect(await (await loadFile(made.attachment, 'text/plain'))!.text()).toBe('receipt')
  expect(openJSON(key, (await db.records.get(made.deleted))!.box, 'rec/' + made.deleted)).toMatchObject({ purged: true })
  expect(await getMeta('header')).toEqual(made.header) // its header tag is valid, and nothing in it was lost

  await useDevice(await deviceId(), made.header, key)
  await mergeBundle(JSON.parse(made.backup) as Bundle)
  await reloadIfUnlocked()
  expect(useVault.getState().records).toEqual(made.records)
})
