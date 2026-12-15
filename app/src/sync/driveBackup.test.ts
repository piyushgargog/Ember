import { beforeEach, expect, test, vi } from 'vitest'

const calls: { url: string; method: string; body?: string }[] = []
let files: { id: string; name: string; size: string }[] = []
const settings: Record<string, unknown> = {}

vi.mock('../lib/build', () => ({ STANDALONE: false }))
vi.mock('./backup', () => ({ makeBundle: vi.fn(async () => ({ format: 'ember-backup-v2', records: [] })), restoreBackupText: vi.fn(async () => 3) }))
vi.mock('../store/vault', () => ({ useVault: { getState: () => ({ settings, updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) } }) } }))
vi.mock('./google', () => ({
  gfetch: vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined })
    if (!init.method && url.includes('alt=media')) return new Response('{"format":"ember-backup-v2"}')
    if (!init.method) return new Response(JSON.stringify({ files }))
    return new Response('{"id":"new"}')
  }),
}))

const { driveBackupsToDelete, listDriveBackups, maybeDailyDriveBackup, restoreDriveBackup } = await import('./driveBackup')
const day = (d: string) => new Date(`${d}T10:00:00`).getTime()

beforeEach(() => { calls.length = 0; files = []; for (const k of Object.keys(settings)) delete settings[k] })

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
