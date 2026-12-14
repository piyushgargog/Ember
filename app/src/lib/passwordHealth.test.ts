import { expect, test } from 'vitest'
import { passwordIssues, weakPassword } from './passwordHealth'
import type { VaultItem } from '../types'

const item = (id: string, password?: string, extra: Partial<VaultItem> = {}): VaultItem =>
  ({ id, type: 'vault', title: id, kind: 'login', password, attachments: [], createdAt: 0, updatedAt: 0, ...extra })

test('weak passwords: short, common, repeated or simple', () => {
  for (const p of ['abc', 'password123', 'qwerty', '1234567890', 'aaaaaaaaaaaaaa', 'sunshinebeach']) expect(weakPassword(p), p).toBe(true)
  for (const p of ['Tr4in-Lamp-Oven', 'correct horse battery staple', 'k9#Lm2$pQz']) expect(weakPassword(p), p).toBe(false)
})

test('reused passwords are flagged on every item that shares them; Secure Space and empty ones are ignored', () => {
  const issues = passwordIssues([
    item('bank', 'Tr4in-Lamp-Oven'), item('mail', 'Tr4in-Lamp-Oven'), item('shop', 'qwerty'),
    item('fine', 'k9#Lm2$pQz'), item('id-card'), item('space', 'qwerty', { secureSpace: { v: 1, entryId: 'x', box: { n: '', c: '' } as never } }),
  ])
  expect(issues.get('bank')).toEqual(['reused'])
  expect(issues.get('mail')).toEqual(['reused'])
  expect(issues.get('shop')).toEqual(['weak'])
  expect(issues.has('fine')).toBe(false)
  expect(issues.has('id-card')).toBe(false)
  expect(issues.has('space')).toBe(false)
})
