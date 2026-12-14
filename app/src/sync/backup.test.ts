import 'fake-indexeddb/auto'
import { expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
import { phoneBackupsToDelete } from './backup'

test('phone backups: only Ember backup files count, the newest 7 stay', () => {
  const names = ['notes.txt', 'ember-backup-2026-12-01.json', ...Array.from({ length: 8 }, (_, i) => `ember-backup-2026-12-${String(i + 5).padStart(2, '0')}.json`), 'ember-backup-2026-12-03 (1).json']
  expect(phoneBackupsToDelete(names)).toEqual(['ember-backup-2026-12-01.json', 'ember-backup-2026-12-05.json'])
  expect(phoneBackupsToDelete(['ember-backup-2026-12-01.json'])).toEqual([])
})
