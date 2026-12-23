import { expect, test, vi } from 'vitest'
vi.mock('../store/vault', () => ({ dataKey: () => new Uint8Array(32), useVault: { subscribe: () => () => null, getState: () => ({ status: 'unlocked', settings: {} }) } }))
const { gmailRefusal } = await import('./google')

test('a refusal says what to do', () => {
  expect(gmailRefusal({ error: { code: 403, message: 'Gmail API has not been used in project 12345 before or it is disabled.', details: [{ reason: 'SERVICE_DISABLED' }] } })).toMatch(/API is off in your Google project 12345/)
  expect(gmailRefusal({ error: { code: 403, errors: [{ reason: 'accessNotConfigured' }] } })).toMatch(/API is off in your Google project\./)
  expect(gmailRefusal({ error: { code: 403, message: 'Request had insufficient authentication scopes.', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } })).toMatch(/tick the box/)
  expect(gmailRefusal({ error: { code: 403, message: 'Something else' } })).toBe('Google did not allow reading Gmail: Something else')
  expect(gmailRefusal(null)).toMatch(/no reason given/)
})
