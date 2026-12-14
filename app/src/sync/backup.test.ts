import 'fake-indexeddb/auto'
import { expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
import { phoneBackupsToDelete } from './backup'

test('phone backups: only Ember backup files count, the newest 7 stay', () => {
  const names = ['notes.txt', 'ember-backup-2026-12-01.json', ...Array.from({ length: 8 }, (_, i) => `ember-backup-2026-12-${String(i + 5).padStart(2, '0')}.json`), 'ember-backup-2026-12-03 (1).json']
  expect(phoneBackupsToDelete(names)).toEqual(['ember-backup-2026-12-01.json', 'ember-backup-2026-12-05.json'])
  expect(phoneBackupsToDelete(['ember-backup-2026-12-01.json'])).toEqual([])
})

test('a staged restore can be cancelled on an empty device, never once data exists', async () => {
  const { setMeta, getMeta, db } = await import('../db/db')
  const { cancelPendingRestore, hasPendingRestore } = await import('./backup')
  await setMeta('header', { v: 1 })
  await setMeta('pendingBackupRestore', { format: 'ember-backup-v2' })
  expect(await hasPendingRestore()).toBe(true)
  expect(await cancelPendingRestore()).toBe(true)
  expect(await getMeta('header')).toBeUndefined()
  expect(await hasPendingRestore()).toBe(false)

  await setMeta('header', { v: 1 })
  await setMeta('pendingBackupRestore', { format: 'ember-backup-v2' })
  await db.records.put({ id: 'r1' } as never)
  await expect(cancelPendingRestore()).rejects.toThrow(/already holds/)
  expect(await getMeta('header')).toBeDefined()
})
