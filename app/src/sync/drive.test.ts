import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { createVault, rand, ready, rewrap, sealJSON, type VaultHeader } from '../crypto/core'
import { db, getMeta, setMeta } from '../db/db'
import { loadFile, saveFile, useVault } from '../store/vault'
import type { Task } from '../types'
import { DriveVaultMismatchError, fetchHeaderFromDrive, syncDrive, syncPasskeyRegistration } from './drive'
import { cachedBackgroundDriveFile, gfetch } from './google'

const { device } = vi.hoisted(() => ({ device: { id: 'phone' } }))
vi.mock('../db/db', async (original) => ({ ...await original<typeof import('../db/db')>(), deviceId: async () => device.id }))
vi.mock('./google', () => ({
  getToken: async () => 'mock-token',
  signedInEmail: () => 'mock@example.test',
  signedIn: () => true,
  cachedBackgroundDriveFile: vi.fn(async () => undefined),
  enableBackgroundDrive: async () => {},
  gfetch: vi.fn(),
}))
vi.mock('../lib/reminders', () => ({ rescheduleNative: async () => {} }))
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))

interface RemoteFile { id: string; name: string; body: string; modifiedTime: string; headRevisionId: string }
const remote = new Map<string, RemoteFile>()
let revision = 0
let failHeaderWrite = false
let failBatchResponse = false
let reserved = 0
const put = (name: string, body: string, id?: string) => {
  revision++
  const file = { id: id ?? String(revision), name, body, modifiedTime: new Date(revision * 1000).toISOString(), headRevisionId: String(revision) }
  remote.set(file.id, file)
  return file
}
const byName = (name: string) => [...remote.values()].find((file) => file.name === name)
const vault = (label: string) => createVault({
  password: 'local test password', prf: rand(32), credId: label, prfSalt: '', label, kdf: { ops: 1, mem: 1024 * 1024 },
})
const task = (id: string, title: string): Task => ({
  id, title, type: 'task', remind: false, done: false, priority: 'normal', repeat: 'none', createdAt: 1, updatedAt: 1,
})

async function useDevice(id: string, header: VaultHeader, key: Uint8Array) {
  useVault.getState().lock()
  await Promise.all([db.records.clear(), db.files.clear(), db.meta.clear()])
  device.id = id
  await setMeta('header', header)
  await useVault.getState().openWith(key.slice())
}

beforeAll(async () => { await ready() })
beforeEach(() => {
  remote.clear()
  revision = 0
  failHeaderWrite = false
  failBatchResponse = false
  reserved = 0
  vi.mocked(cachedBackgroundDriveFile).mockReset()
  vi.mocked(gfetch).mockReset()
  vi.mocked(gfetch).mockImplementation(async (url, init) => {
    const u = new URL(url)
    const id = u.pathname.split('/').at(-1)!
    if (id === 'generateIds') return Response.json({ ids: [`reserved-${++reserved}`] })
    if (u.searchParams.has('spaces')) {
      return Response.json({ files: [...remote.values()].map(({ body, ...meta }) => meta) })
    }
    if (init?.method === 'DELETE') { remote.delete(id); return new Response(null, { status: 204 }) }
    if (init?.method === 'PATCH') {
      if (failHeaderWrite) throw new Error('Drive interrupted')
      put(remote.get(id)!.name, String(init.body), id)
      return new Response()
    }
    if (init?.method === 'POST') {
      const parts = String(init.body).split('\r\n')
      const { name, id: reservedId } = JSON.parse(parts[3]) as { name: string; id?: string }
      if (failHeaderWrite && name === 'ember-vault.json') throw new Error('Drive interrupted')
      if (reservedId && remote.has(reservedId)) throw new Error('Google API 409: file already exists')
      const uploaded = put(name, parts[7], reservedId)
      if (failBatchResponse && reservedId) throw new Error('Connection lost after upload')
      return Response.json({ id: uploaded.id })
    }
    const file = remote.get(id)
    if (!file) throw new Error('Drive missing file')
    return new Response(file.body)
  })
})

test('recognizes an uploaded batch when the connection drops before the response', async () => {
  const local = vault('local')
  await useDevice('phone', local.header, local.dk)
  await useVault.getState().save(task('one', 'Draft'))
  failBatchResponse = true
  await expect(syncDrive()).resolves.toMatchObject({ pushed: 1 })
  expect([...remote.keys()].filter((id) => id.startsWith('reserved-'))).toEqual(['reserved-1'])
  await expect(syncDrive()).resolves.toMatchObject({ pushed: 0 })
  expect(reserved).toBe(1)
})

test('publishes and verifies a new passkey entry alongside the existing one', async () => {
  const local = vault('phone')
  await useDevice('phone', local.header, local.dk)
  await syncDrive()
  const updated = rewrap(local.header, local.dk, 'local test password', local.secretKey, rand(32), 'new-passkey', '', 'New passkey', true)
  await setMeta('header', updated)
  await expect(syncPasskeyRegistration('new-passkey')).resolves.toBe(true)
  const remoteHeader = await fetchHeaderFromDrive()
  expect(remoteHeader.passkeys.map((key) => key.credId)).toEqual(['phone', 'new-passkey'])
  expect(remoteHeader.recovery).toEqual(local.header.recovery)
})

test('blocks a different vault, then explicitly publishes the phone and restores it in the browser', async () => {
  const old = vault('old')
  const phone = vault('phone')
  put('header.json', JSON.stringify(old.header))
  const legacy = put('a'.repeat(32) + '.bin', JSON.stringify(sealJSON(old.dk, {
    kind: 'snapshot', device: 'old', rows: [], files: [], header: old.header, seq: 1,
  }, 'drive/v2')))
  await useDevice('phone', phone.header, phone.dk)
  await useVault.getState().save(task('note1', 'Phone record plaintext'))
  const attachment = await saveFile(new Blob(['Attachment plaintext'], { type: 'text/plain' }))
  await expect(syncDrive()).rejects.toBeInstanceOf(DriveVaultMismatchError)
  expect(remote.size).toBe(2)

  await expect(syncDrive({ publishPhoneVault: true })).resolves.toMatchObject({ pushed: 1, unreadable: 1 })
  expect(remote.get(legacy.id)).toBe(legacy)
  expect(byName('header.json')?.body).toBe(JSON.stringify(old.header))
  expect([...remote.values()].every((f) => !/Phone record plaintext|Attachment plaintext/.test(f.body))).toBe(true)

  // A stale web client can still touch the legacy filename. New restores prefer the new header.
  put('header.json', JSON.stringify(old.header), byName('header.json')!.id)
  const restored = await fetchHeaderFromDrive()
  expect(restored.recovery.c).toBe(phone.header.recovery.c)
  await useDevice('web', restored, phone.dk)
  await setMeta('syncAfterUnlock', true)
  vi.mocked(cachedBackgroundDriveFile).mockResolvedValue('invalid staged ciphertext')
  await expect(syncDrive()).resolves.toMatchObject({ pulled: 2, unreadable: 1 })
  expect(useVault.getState().records.note1).toMatchObject({ title: 'Phone record plaintext' })
  expect(await (await loadFile(attachment.id, 'text/plain'))?.text()).toBe('Attachment plaintext')
  expect(await getMeta('syncAfterUnlock')).toBeUndefined()

  await useVault.getState().save(task('web-note', 'Web record plaintext'))
  await expect(syncDrive()).resolves.toMatchObject({ pushed: 1 })
  await useDevice('phone', phone.header, phone.dk)
  await expect(syncDrive()).resolves.toMatchObject({ pulled: 3 })
  expect(useVault.getState().records['web-note']).toMatchObject({ title: 'Web record plaintext' })
})

test('keeps the previous restore header until publishing succeeds and retries safely', async () => {
  const old = vault('old')
  const phone = vault('phone')
  put('ember-vault.json', JSON.stringify(old.header))
  await useDevice('phone', phone.header, phone.dk)
  await useVault.getState().save(task('note1', 'Retry after outage'))
  failHeaderWrite = true
  await expect(syncDrive({ publishPhoneVault: true })).rejects.toThrow('Drive interrupted')
  expect((await fetchHeaderFromDrive()).recovery.c).toBe(old.header.recovery.c)
  expect(await getMeta('driveMine')).toBeUndefined()
  failHeaderWrite = false
  await syncDrive({ publishPhoneVault: true })
  expect((await fetchHeaderFromDrive()).recovery.c).toBe(phone.header.recovery.c)
  expect([...remote.values()].filter((f) => f.name.startsWith('archived-header-'))).toHaveLength(1)
})

test('does not overwrite newer recovery wraps with an old device header', async () => {
  const local = vault('phone')
  const newer = { ...local.header, salt: 'new salt', passkeys: [
    { ...local.header.passkeys[0], addedAt: local.header.passkeys[0].addedAt + 1000 },
  ] }
  const current = put('ember-vault.json', JSON.stringify(newer))
  await useDevice('phone', local.header, local.dk)
  await syncDrive()
  expect(byName('ember-vault.json')).toBe(current)
})

test('ignores a passkey injected into the plaintext Drive header and re-tags it', async () => {
  const local = vault('phone')
  await useDevice('phone', local.header, local.dk)
  await syncDrive()
  const file = byName('ember-vault.json')!
  const stored = JSON.parse(file.body) as VaultHeader & { auth?: string }
  expect(typeof stored.auth).toBe('string')
  const injected = { ...stored, passkeys: [...stored.passkeys, { ...stored.passkeys[0], credId: 'attacker', label: 'Attacker' }] }
  put('ember-vault.json', JSON.stringify(injected), file.id)
  await syncDrive()
  expect((await getMeta<VaultHeader>('header'))!.passkeys.map((key) => key.credId)).toEqual(['phone'])
  const repaired = JSON.parse(byName('ember-vault.json')!.body) as VaultHeader
  expect(repaired.passkeys.map((key) => key.credId)).toEqual(['phone'])
})

test('merges a passkey from an authentic header written by another device', async () => {
  const local = vault('phone')
  await useDevice('laptop', local.header, local.dk)
  await syncDrive()
  const updated = rewrap(local.header, local.dk, 'local test password', local.secretKey, rand(32), 'laptop-key', '', 'Laptop', true)
  await setMeta('header', updated)
  await syncDrive()
  await useDevice('phone', local.header, local.dk)
  await syncDrive()
  expect((await getMeta<VaultHeader>('header'))!.passkeys.map((key) => key.credId)).toEqual(['phone', 'laptop-key'])
})
