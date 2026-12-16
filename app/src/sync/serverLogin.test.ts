import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  CapacitorHttp: {},
  registerPlugin: () => ({ configure: vi.fn(async () => undefined) }),
}))

import { ready, unb64 } from '../crypto/core'
import { pqVerify } from '../crypto/rust'
import { db, getMeta, setMeta } from '../db/db'
import { resetServerCache, serverDevices, upgradeDeviceLogin, type ServerLink } from './server'

const URL_ = 'https://ember.example.dev'
const TOKEN = 'device-token-aaaaaaaaaaaaaaaaaaaa'

/** A tiny stand-in for server/src/lib.rs: the token works until the first good signed login retires it. */
function fakeServer(opts: { old?: boolean } = {}) {
  const state = { pk: null as Uint8Array | null, active: false, sessions: new Map<string, number>(), used: new Set<string>(), logins: 0, now: Date.now() }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(`${URL_}/api/v1/`, '')
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization?.replace('Bearer ', '')
    if (path === 'login' && init?.method === 'POST') {
      if (opts.old) return json(404, { error: 'No such route.' })
      const { device, t, sig } = JSON.parse(String(init.body)) as { device: string; t: number; sig: string }
      const ok = state.pk && Math.abs(state.now - t) < 120_000 && !state.used.has(sig) && pqVerify(state.pk, 'device-login', `ember-login/v1\n${device}\n${t}`, unb64(sig))
      if (!ok) return json(401, { error: 'Sign-in refused.' })
      state.used.add(sig); state.active = true; state.logins++
      const token = `session-${state.logins}-aaaaaaaaaaaaaaaaaaaa`
      state.sessions.set(token, state.now + 3_600_000)
      return json(200, { token, expires: state.now + 3_600_000 })
    }
    const authed = (auth === TOKEN && !state.active) || (!!auth && (state.sessions.get(auth) ?? 0) > state.now)
    if (!authed) return json(401, { error: 'Not connected.' })
    if (path === 'device/keys') {
      if (opts.old) return json(404, { error: 'No such route.' })
      state.pk = unb64(JSON.parse(String(init!.body)).pk)
      return json(200, { ok: true })
    }
    if (path === 'devices') return json(200, { devices: [] })
    return json(404, {})
  }) as typeof fetch
  return state
}

const link = async () => (await getMeta<ServerLink>('emberServer'))!

beforeAll(async () => { await ready() })
beforeEach(async () => {
  await db.meta.clear()
  await setMeta('emberServer', { url: URL_, token: TOKEN, device: '0123456789abcdef', name: 'Laptop' } satisfies ServerLink)
  resetServerCache()
})

test('an older server keeps the device on its token and is asked again a day later', async () => {
  fakeServer({ old: true })
  await upgradeDeviceLogin()
  const l = await link()
  expect(l.signSeed).toBeUndefined()
  expect(l.pqSkipUntil).toBeGreaterThan(Date.now())
  await expect(serverDevices()).resolves.toEqual([])
})

test('upgrade: key registered, signed sign-in, old token retired, sessions used after', async () => {
  const server = fakeServer()
  const handedToAndroid: ServerLink[] = []
  await upgradeDeviceLogin(async (next) => { handedToAndroid.push(next) })
  const l = await link()
  expect(l.pq).toBe('active')
  expect(unb64(l.signSeed!).length).toBe(32)
  expect(handedToAndroid[0].signSeed).toBe(l.signSeed) // Android got the seed before the token was retired
  expect(server.active).toBe(true)
  await expect(serverDevices()).resolves.toEqual([]) // works with the session, old token no longer does
  expect(server.logins).toBe(1)
  // The session runs out: one fresh signed login, then the call goes through.
  server.now += 3_700_000
  vi.setSystemTime(server.now)
  await expect(serverDevices()).resolves.toEqual([])
  expect(server.logins).toBe(2)
  vi.useRealTimers()
})

test('a failed sign-in never cuts the device off: it stays on its token and retries later', async () => {
  const server = fakeServer()
  server.now += 10 * 60_000 // the server's clock is 10 minutes ahead: every signature is "too old"
  await upgradeDeviceLogin()
  const l = await link()
  expect(l.pq).toBe('pending')
  expect(server.active).toBe(false)
  await expect(serverDevices()).resolves.toEqual([]) // still works with the token
  server.now = Date.now()
  await upgradeDeviceLogin() // next unlock: registers the same seed again and signs in
  expect((await link()).pq).toBe('active')
  expect(server.active).toBe(true)
})

test('many calls at once share one sign-in', async () => {
  const server = fakeServer()
  await upgradeDeviceLogin()
  expect(server.logins).toBe(1)
  resetServerCache() // like a fresh app start: no session in memory
  await Promise.all(Array.from({ length: 8 }, () => serverDevices()))
  expect(server.logins).toBe(2)
})
