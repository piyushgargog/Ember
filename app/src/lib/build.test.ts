import { afterEach, expect, test, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' }, registerPlugin: () => ({}) }))

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

test('the public standalone app never reaches the developer relay or Google sign-in', async () => {
  vi.stubEnv('VITE_EMBER_STANDALONE', '1')
  const { trustedRelay } = await import('../sync/relayEndpoint')
  expect(trustedRelay('https://script.google.com/macros/s/abcDEF123_-/exec')).toBeUndefined()
  const { getToken } = await import('../sync/google')
  await expect(getToken(true, 'drive')).rejects.toThrow(/keeps everything on this phone/)
  await expect(getToken(true, 'calendar')).rejects.toThrow(/keeps everything on this phone/)
})

test('the personal build still allows them', async () => {
  vi.stubEnv('VITE_EMBER_STANDALONE', '')
  const { trustedRelay } = await import('../sync/relayEndpoint')
  expect(trustedRelay('https://script.google.com/macros/s/abcDEF123_-/exec')).toBe('https://script.google.com/macros/s/abcDEF123_-/exec')
})
