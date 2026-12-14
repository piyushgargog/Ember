import type { VaultItem } from '../types'

export type PasswordIssue = 'reused' | 'weak'

const COMMON = /^(?:password|passw0rd|qwerty|qwertyuiop|asdfgh|iloveyou|admin|welcome|letmein|abc123|111111|123123|000000|1234567890?|12345678?9?|987654321?)\d*$/i

/** Weak: short, very common, one kind of character under 16 long, or under 12 long with fewer than three kinds. */
export function weakPassword(password: string): boolean {
  if (password.length < 8 || COMMON.test(password)) return true
  if (/^(.)\1+$/.test(password)) return true
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length
  return (kinds === 1 && password.length < 16) || (password.length < 12 && kinds < 3)
}

/** Checked only in memory, on this device; nothing about the passwords leaves the vault. */
export function passwordIssues(items: VaultItem[]): Map<string, PasswordIssue[]> {
  const byPassword = new Map<string, string[]>()
  for (const item of items) {
    if (item.secureSpace || !item.password) continue
    byPassword.set(item.password, [...(byPassword.get(item.password) ?? []), item.id])
  }
  const issues = new Map<string, PasswordIssue[]>()
  for (const [password, ids] of byPassword) {
    const found: PasswordIssue[] = [...(ids.length > 1 ? ['reused' as const] : []), ...(weakPassword(password) ? ['weak' as const] : [])]
    if (found.length) for (const id of ids) issues.set(id, found)
  }
  return issues
}
