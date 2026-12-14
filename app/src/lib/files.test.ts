import { expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }))
import { safeFileName } from './files'

test('shared file names cannot point outside the share folder', () => {
  expect(safeFileName('../../databases/x.db')).toBe('x.db')
  expect(safeFileName('..\\..\\evil.pdf')).toBe('evil.pdf')
  expect(safeFileName('Passport scan.pdf')).toBe('Passport scan.pdf')
  expect(safeFileName('...hidden')).toBe('hidden')
  expect(safeFileName('')).toBe('file')
})
