import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const testState = vi.hoisted(() => ({
  relay: 'https://relay.example.invalid/',
  key: new Uint8Array(32),
  fetch: vi.fn<typeof fetch>(),
  readBinding: vi.fn(),
  decryptBinding: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
vi.mock('../crypto/core', () => ({ openJSON: testState.decryptBinding, sealJSON: () => ({}) }))
vi.mock('../db/db', () => ({ getMeta: () => ({ box: {}, savedAt: Date.now() }), setMeta: vi.fn(), delMeta: vi.fn() }))
vi.mock('../store/vault', () => ({ dataKey: () => testState.key }))
vi.mock('./drive', () => ({ readReminderPushBinding: testState.readBinding, writeReminderPushBinding: vi.fn() }))
vi.mock('./google', () => ({ signedIn: () => true }))
vi.mock('./driveOAuth', () => ({ hasBackgroundDrive: () => false }))
vi.mock('./server', () => ({ serverLink: async () => undefined }))
vi.mock('./serverNative', () => ({ NativeServer: {}, enableServerBackground: vi.fn() }))
vi.mock('./relayEndpoint', () => ({
  defaultRelay: testState.relay,
  isAppsScriptRelay: () => false,
  trustedRelay: (url: string) => url === testState.relay ? url : undefined,
}))

import { startDriveSignals } from './reminderPush'

const original = { relay: testState.relay, route: 'a'.repeat(32), sender: 's'.repeat(43) }

function bodyOf(call: number) {
  const options = testState.fetch.mock.calls[call][1]
  return JSON.parse(String(options?.body))
}

function pendingRequest(_url: RequestInfo | URL, options?: RequestInit) {
  return new Promise<Response>((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  testState.fetch.mockReset()
  testState.readBinding.mockReset()
  testState.decryptBinding.mockReset().mockReturnValue(original)
  vi.stubGlobal('fetch', testState.fetch)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('aborts an authenticated live request when the vault locks', async () => {
  testState.fetch.mockResolvedValueOnce(Response.json({ ok: true, revision: 17 })).mockImplementation(pendingRequest)
  const sync = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const stop = startDriveSignals(sync)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(sync).toHaveBeenCalledTimes(1)
    expect(testState.fetch).toHaveBeenCalledTimes(2)
    expect(bodyOf(1)).toEqual({ action: 'drive-wait', route: original.route, sender: original.sender, after: 17 })
    const options = testState.fetch.mock.calls[1][1]
    expect(options).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' })
    stop?.()
    expect(options?.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(testState.fetch).toHaveBeenCalledTimes(2)
    expect(sync).toHaveBeenCalledTimes(1)
  } finally { stop?.() }
})

test('refreshes a rotated pairing after the live relay denies the cached credential', async () => {
  const rotated = { relay: testState.relay, route: 'b'.repeat(32), sender: 't'.repeat(43) }
  testState.readBinding.mockResolvedValue(rotated)
  testState.fetch.mockResolvedValueOnce(Response.json({ ok: false, error: 'unauthorized' })).mockImplementation(pendingRequest)
  const sync = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const stop = startDriveSignals(sync)
  try {
    await vi.advanceTimersByTimeAsync(15_000)
    expect(testState.readBinding).toHaveBeenCalledTimes(1)
    expect(testState.fetch).toHaveBeenCalledTimes(2)
    expect(bodyOf(1)).toEqual({ action: 'drive-wait', route: rotated.route, sender: rotated.sender })
    expect(sync).not.toHaveBeenCalled()
  } finally { stop?.() }
})
