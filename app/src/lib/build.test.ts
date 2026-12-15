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

test('with a server, only the public app takes Calendar access from the server', async () => {
  const serverGoogleToken = vi.fn(async () => ({ accessToken: 'from-server', expiresAt: Date.now() + 3600_000 }))
  vi.doMock('../sync/server', () => ({ serverLink: async () => ({ url: 'https://ember.example.workers.dev', token: 't' }), serverGoogleToken }))

  vi.stubEnv('VITE_EMBER_STANDALONE', '1')
  expect(await (await import('../sync/google')).getToken(false, 'calendar')).toBe('from-server')
  expect(serverGoogleToken).toHaveBeenCalledTimes(1)

  vi.resetModules()
  vi.stubEnv('VITE_EMBER_STANDALONE', '')
  // The personal build signs in with its own Google project (no native sign-in here, so it fails differently).
  await expect((await import('../sync/google')).getToken(false, 'calendar')).rejects.toThrow()
  expect(serverGoogleToken).toHaveBeenCalledTimes(1)
  vi.doUnmock('../sync/server')
})
