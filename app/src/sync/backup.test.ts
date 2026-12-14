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

test('after a recovery elsewhere, this device adopts the new header whatever its clock says', async () => {
  const { setMeta, getMeta } = await import('../db/db')
  const { mergeHeader, headerIsNewer } = await import('./backup')
  const pk = (addedAt: number) => ({ credId: 'c' + addedAt, addedAt }) as never
  const old = { v: 1, salt: 'S1', recovery: { n: 'n', c: 'same-vault' }, createdAt: 2000, passkeys: [pk(2000)] } as never as import('../crypto/core').VaultHeader
  const recovered = { ...old, salt: 'S2', epoch: 1, passkeys: [pk(1500)] } // made on a phone whose clock was behind
  expect(headerIsNewer(recovered, old)).toBe(true)
  expect(headerIsNewer(old, recovered)).toBe(false)
  await setMeta('header', old)
  await mergeHeader(recovered)
  expect((await getMeta<{ salt: string }>('header'))?.salt).toBe('S2')
  await mergeHeader(old) // the stale copy never wins back
  expect((await getMeta<{ salt: string }>('header'))?.salt).toBe('S2')
  await mergeHeader({ ...recovered, salt: 'S3', epoch: 2, recovery: { n: 'n', c: 'another-vault' } })
  expect((await getMeta<{ salt: string }>('header'))?.salt).toBe('S2')
})

test('a v2 backup relabelled as the legacy format is refused', async () => {
  const { mergeBundle } = await import('./backup')
  await expect(mergeBundle({ format: 'tracker-backup-v1', auth: 'x', records: [], files: [], header: {} } as never)).rejects.toThrow(/integrity/)
})
