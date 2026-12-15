import { beforeEach, expect, test, vi } from 'vitest'

// Tests run in Node: a minimal document for the visibility events.
const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
vi.stubGlobal('document', doc)

const calls: { url: string; method: string; body?: string }[] = []
let files: { id: string; name: string; size: string }[] = []
const settings: Record<string, unknown> = {}

vi.mock('../lib/build', () => ({ STANDALONE: false }))
vi.mock('./backup', () => ({ makeBundle: vi.fn(async () => ({ format: 'ember-backup-v2', records: [] })), restoreBackupText: vi.fn(async () => 3) }))
const vault = { status: 'unlocked', records: {} as Record<string, unknown>, settings, updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) } }
const listeners = new Set<(s: typeof vault, p: typeof vault) => void>()
const setVault = (patch: Partial<typeof vault>) => { const prev = { ...vault }; Object.assign(vault, patch); listeners.forEach((fn) => fn(vault, prev)) }
const meta: Record<string, unknown> = {}
vi.mock('../db/db', () => ({ getMeta: async (k: string) => meta[k], setMeta: async (k: string, v: unknown) => { meta[k] = v }, delMeta: async (k: string) => { delete meta[k] } }))
vi.mock('../store/vault', () => ({ useVault: { getState: () => vault, subscribe: (fn: (s: typeof vault, p: typeof vault) => void) => { listeners.add(fn); return () => listeners.delete(fn) } } }))
vi.mock('./google', () => ({
  gfetch: vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined })
    if (!init.method && url.includes('alt=media')) return new Response('{"format":"ember-backup-v2"}')
    if (!init.method) return new Response(JSON.stringify({ files }))
    return new Response('{"id":"new"}')
  }),
}))

const { driveBackupsToDelete, listDriveBackups, maybeDailyDriveBackup, restoreDriveBackup, startInstantDriveBackup } = await import('./driveBackup')
const day = (d: string) => new Date(`${d}T10:00:00`).getTime()

beforeEach(() => { calls.length = 0; files = []; for (const k of Object.keys(settings)) delete settings[k]; for (const k of Object.keys(meta)) delete meta[k]; vault.status = 'unlocked'; vault.records = {}; meta.driveBackupSignature = '0:0' })

test('keeps the newest 30 days and ignores files that are not backups', async () => {
  files = Array.from({ length: 32 }, (_, i) => ({ id: `f${i}`, name: `ember-backup-2026-11-${String(i + 1).padStart(2, '0')}.json`, size: '10' }))
  files.push({ id: 'sync', name: '0123456789abcdef0123456789abcdef.bin', size: '1' })
  const list = await listDriveBackups()
  expect(list).toHaveLength(32)
  expect(list[0].day).toBe('2026-11-32')
  expect(driveBackupsToDelete(list).map((b) => b.id)).toEqual(['f1', 'f0'])
})

test('uploads once a day into the hidden app folder, then prunes the oldest', async () => {
  files = Array.from({ length: 30 }, (_, i) => ({ id: `old${i}`, name: `ember-backup-2026-10-${String(i + 1).padStart(2, '0')}.json`, size: '10' }))
  expect(await maybeDailyDriveBackup(false, day('2026-12-15'))).toBe(true)
  const post = calls.find((c) => c.method === 'POST')!
  expect(post.url).toContain('uploadType=multipart')
  expect(post.body).toContain('"name":"ember-backup-2026-12-15.json"')
  expect(post.body).toContain('"parents":["appDataFolder"]')
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([expect.stringContaining('/old0')])
  expect(settings.lastDriveBackup).toBe(day('2026-12-15'))

  calls.length = 0
  expect(await maybeDailyDriveBackup(false, day('2026-12-15') + 3600_000)).toBe(false)
  expect(calls).toHaveLength(0)
})

test('a second backup on the same day replaces that day\u2019s file', async () => {
  files = [{ id: 'today', name: 'ember-backup-2026-12-15.json', size: '10' }]
  await maybeDailyDriveBackup(true, day('2026-12-15'))
  expect(calls.find((c) => c.method === 'PATCH')?.url).toContain('/today?uploadType=media')
  expect(calls.some((c) => c.method === 'POST' || c.method === 'DELETE')).toBe(false)
})

test('restores a chosen backup through the normal merge', async () => {
  expect(await restoreDriveBackup('abc')).toBe(3)
  expect(calls[0].url).toContain('/abc?alt=media')
})

const uploads = () => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH').length

test('every change reaches Drive once, about 20 s after the last edit', async () => {
  vi.useFakeTimers()
  const stop = startInstantDriveBackup(20_000)
  try {
    setVault({ records: { a: 1 } })
    await vi.advanceTimersByTimeAsync(10_000)
    setVault({ records: { a: 1, b: 2 } }) // a second edit restarts the wait
    await vi.advanceTimersByTimeAsync(15_000)
    expect(uploads()).toBe(0)
    expect(meta.driveBackupDirty).toBe(true)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(uploads()).toBe(1)
    expect(meta.driveBackupDirty).toBeUndefined()
  } finally { stop(); vi.useRealTimers() }
})

test('opening the vault does not count as a change, and going to the background uploads at once', async () => {
  vi.useFakeTimers()
  vault.status = 'locked'
  const stop = startInstantDriveBackup(20_000)
  try {
    setVault({ status: 'unlocked', records: { a: 1 } })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(uploads()).toBe(0)

    setVault({ records: { a: 2 } })
    doc.visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(uploads()).toBe(1)
  } finally { stop(); vi.useRealTimers(); doc.visibilityState = 'visible' }
})

test('a change that never reached Drive is sent on the next start', async () => {
  meta.driveBackupDirty = true
  const stop = startInstantDriveBackup(20_000)
  try {
    await vi.waitFor(() => expect(uploads()).toBe(1))
    await vi.waitFor(() => expect(meta.driveBackupDirty).toBeUndefined())
  } finally { stop() }
})

test('the daily run and a change upload at the same moment write one file', async () => {
  // A Drive that remembers what was created: the second call starts only after the first finished.
  const seen = vi.mocked((await import('./google')).gfetch)
  const original = seen.getMockImplementation()
  seen.mockImplementation(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined })
    if (!init.method) return new Response(JSON.stringify({ files }))
    if (init.method === 'POST') files.push({ id: 'created', name: 'ember-backup-2026-12-16.json', size: '10' })
    return new Response('{"id":"created"}')
  })
  try {
    await Promise.all([maybeDailyDriveBackup(true, day('2026-12-16')), maybeDailyDriveBackup(true, day('2026-12-16'))])
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1)
  } finally { seen.mockImplementation(original!) }
})

test('a duplicate file for the same day is removed', async () => {
  files = [{ id: 'one', name: 'ember-backup-2026-12-17.json', size: '10' }, { id: 'two', name: 'ember-backup-2026-12-17.json', size: '10' }]
  await maybeDailyDriveBackup(true, day('2026-12-17'))
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([expect.stringContaining('/two')])
  expect(calls.find((c) => c.method === 'PATCH')?.url).toContain('/one?')
})

test('changes merged during unlock, while no watcher ran, are backed up when the watcher starts', async () => {
  const { vaultSignature } = await import('./driveBackup')
  vault.records = { a: { updatedAt: 5 } }
  meta.driveBackupSignature = vaultSignature()
  let stop = startInstantDriveBackup(20_000)
  await new Promise((r) => setTimeout(r, 20))
  stop()
  expect(uploads()).toBe(0) // nothing new since the last backup

  vault.records = { a: { updatedAt: 5 }, b: { updatedAt: 9 } } // synced in while Ember was closed
  stop = startInstantDriveBackup(20_000)
  try {
    await vi.waitFor(() => expect(uploads()).toBe(1))
    await vi.waitFor(() => expect(meta.driveBackupSignature).toBe('2:9'))
  } finally { stop() }
})
