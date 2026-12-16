// Your own Ember server (server/ in the repo, one click on Cloudflare). It holds only sealed sync files.
// A device connects once with the server's setup code and keeps its own token on this device.
// The Android app talks to it through native HTTP, so the WebView's strict CSP stays unchanged.
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { delMeta, getMeta, setMeta } from '../db/db'
import { parseGoogleServicesFile, pqSign, pqSignPublic } from '../crypto/rust'
import { b64, rand, unb64 } from '../crypto/core'

/**
 * `token` is the device token from pairing. After the post-quantum upgrade the device also keeps `signSeed`
 * (its hybrid ML-DSA-65 + Ed25519 signing seed) and signs in for 1-hour sessions; the server then retires the token.
 */
export interface ServerLink { url: string; token: string; device: string; name: string; signSeed?: string; pq?: 'pending' | 'active'; pqSkipUntil?: number }
export interface RemoteFile { id: string; name: string; modifiedTime: string; headRevisionId?: string }

const META = 'emberServer'
let cached: ServerLink | null | undefined

export class ServerError extends Error {
  readonly status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

/** "ember.alice.workers.dev" → "https://ember.alice.workers.dev". Plain http only for this computer. */
export function serverOrigin(input: string) {
  let text = input.trim()
  if (!text) throw new Error('Type your Ember server address.')
  if (!/^[a-z]+:\/\//i.test(text)) text = 'https://' + text
  let url: URL
  try { url = new URL(text) } catch { throw new Error('That is not a web address.') }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('Your Ember server address must start with https://')
  if (url.username || url.password) throw new Error('Remove the user name from the server address.')
  return url.origin
}

export const serverHost = (origin: string) => new URL(origin).hostname

interface Reply { status: number; text: string; headers: Record<string, string> }

async function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const method = init.method ?? 'GET'
  if (Capacitor.isNativePlatform() && !url.startsWith(location.origin)) {
    const r = await CapacitorHttp.request({ url, method, headers: init.headers ?? {}, data: init.body, responseType: 'text', connectTimeout: 20_000, readTimeout: 120_000 })
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]))
    return { status: r.status, text: typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? ''), headers }
  }
  const r = await fetch(url, { method, headers: init.headers, body: init.body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
  return { status: r.status, text: await r.text(), headers: Object.fromEntries([...r.headers.entries()].map(([k, v]) => [k.toLowerCase(), v])) }
}

function errorOf(reply: Reply) {
  let message = `Ember server error ${reply.status}`
  try { const parsed = JSON.parse(reply.text) as { error?: unknown }; if (typeof parsed.error === 'string') message = parsed.error } catch { /* not JSON */ }
  return new ServerError(message, reply.status)
}

/** Checks that the address really is an Ember server. */
export async function probeServer(origin: string) {
  let reply: Reply
  try { reply = await request(`${origin}/.well-known/ember.json`) } catch { throw new Error('Could not reach that server. Check the address and your internet.') }
  let info: { app?: unknown; api?: unknown } = {}
  try { info = JSON.parse(reply.text) } catch { /* handled below */ }
  if (reply.status !== 200 || info.app !== 'ember' || info.api !== 1) throw new Error('That address is not an Ember server.')
}

export async function serverLink(): Promise<ServerLink | undefined> {
  if (cached === undefined) cached = (await getMeta<ServerLink>(META)) ?? null
  return cached ?? undefined
}

/** Connects this device with the setup code and remembers its device token here. */
export async function pairServer(address: string, code: string, name: string): Promise<ServerLink> {
  const url = serverOrigin(address)
  await probeServer(url)
  const reply = await request(`${url}/api/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.trim(), name }) })
  if (reply.status !== 200) throw errorOf(reply)
  const { token, device } = JSON.parse(reply.text) as { token?: unknown; device?: unknown }
  if (typeof token !== 'string' || typeof device !== 'string') throw new Error('The Ember server sent an unexpected reply.')
  const link = { url, token, device, name }
  await setMeta(META, link)
  cached = link
  return link
}

export async function forgetServer() {
  const link = await serverLink()
  if (link) await api('DELETE', `devices/${encodeURIComponent(link.device)}`).catch(() => null)
  await delMeta(META)
  cached = null
}

async function saveLink(link: ServerLink) {
  await setMeta(META, link)
  cached = link
}

let session: { url: string; device: string; token: string; expires: number } | null = null

/** Forget the in-memory link and session (they are read again from storage on next use). */
export function resetServerCache() { cached = undefined; session = null; signingIn = null }

/** The sign-in in flight, shared: many calls at startup wait for one login instead of each signing in. */
let signingIn: { key: string; promise: Promise<string> } | null = null

/**
 * The bearer for a request: a session from a signed login once this device has its key, else the device token.
 * Until the first signed login succeeds the server still accepts the token, so a failed sign-in never cuts sync.
 */
async function authToken(link: ServerLink, fresh = false): Promise<string> {
  if (!link.signSeed) return link.token
  const now = Date.now()
  if (!fresh && session && session.url === link.url && session.device === link.device && session.expires - 60_000 > now) return session.token
  const key = `${link.url}\n${link.device}`
  if (signingIn?.key === key) return signingIn.promise
  const promise = signIn(link, link.signSeed).finally(() => { if (signingIn?.promise === promise) signingIn = null })
  signingIn = { key, promise }
  return promise
}

async function signIn(link: ServerLink, signSeed: string): Promise<string> {
  const now = Date.now()
  const seed = unb64(signSeed)
  let sig: Uint8Array
  try { sig = pqSign(seed, 'device-login', `ember-login/v1\n${link.device}\n${now}`) } finally { seed.fill(0) }
  const reply = await request(`${link.url}/api/v1/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: link.device, t: now, sig: b64(sig) }) })
  if (reply.status !== 200) return link.token
  const { token, expires } = JSON.parse(reply.text) as { token: string; expires: number }
  session = { url: link.url, device: link.device, token, expires }
  if (link.pq !== 'active') await saveLink({ ...link, pq: 'active' })
  return token
}

async function api(method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  const link = await serverLink()
  if (!link) throw new Error('Connect your Ember server first.')
  const send = async (fresh: boolean) => request(`${link.url}/api/v1/${path}`, { method, body: init.body, headers: { Authorization: `Bearer ${await authToken(link, fresh)}`, ...init.headers } })
  let reply = await send(false)
  if (reply.status === 401 && link.signSeed) reply = await send(true) // session ran out: sign in again once
  if (reply.status < 200 || reply.status >= 300) throw errorOf(reply)
  return reply
}

/**
 * One-time upgrade to post-quantum sign-in: makes this device's signing key, registers it with the old token, then
 * signs in. The server retires the old token only after that sign-in works. An older server (no such endpoint) is
 * left alone and asked again a day later.
 */
export async function upgradeDeviceLogin(onUpgraded?: (link: ServerLink) => Promise<void>) {
  const run = async () => {
    const link = await serverLink()
    if (!link) return
    if (link.signSeed) {
      if (link.pq === 'active') return
      // Registered but never signed in (e.g. two windows raced): register this seed again, then sign in.
      const seed = unb64(link.signSeed)
      let pk: string
      try { pk = b64(pqSignPublic(seed)) } finally { seed.fill(0) }
      const again = await request(`${link.url}/api/v1/device/keys`, { method: 'PUT', headers: { Authorization: `Bearer ${link.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ pk }) })
      if (again.status === 200) await authToken(link, true)
      return
    }
    if (link.pqSkipUntil && Date.now() < link.pqSkipUntil) return
    const seed = rand(32)
    try {
      const pk = b64(pqSignPublic(seed))
      const reply = await request(`${link.url}/api/v1/device/keys`, { method: 'PUT', headers: { Authorization: `Bearer ${link.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ pk }) })
      if (reply.status !== 200) {
        if (reply.status >= 400 && reply.status < 500 && reply.status !== 401) await saveLink({ ...link, pqSkipUntil: Date.now() + 864e5 })
        return
      }
      const next: ServerLink = { ...link, signSeed: b64(seed), pq: 'pending', pqSkipUntil: undefined }
      await saveLink(next)
      await onUpgraded?.(next) // hand the seed to Android's background sync before the old token is retired
      await authToken(next, true)
    } finally { seed.fill(0) }
  }
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (locks) await locks.request('ember-device-login-upgrade', run)
  else await run()
}

/** The locked inbox through your server: published keys of this vault's devices and sealed drops between them. */
export const serverInbox = {
  publishKey: async (pk: string, tag: string) => { await api('PUT', 'inbox/key', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pk, tag }) }) },
  keys: async () => (JSON.parse((await api('GET', 'inbox/keys')).text) as { keys: { device: string; name: string; pk: string; tag: string }[] }).keys,
  send: async (to: string, w: string) => { await api('POST', 'inbox/drops', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, w }) }) },
  list: async () => (JSON.parse((await api('GET', 'inbox/drops')).text) as { drops: { id: string; w: string; at: number }[] }).drops,
  remove: async (id: string) => { await api('DELETE', `inbox/drops/${encodeURIComponent(id)}`) },
}

export async function serverDevices() {
  return (JSON.parse((await api('GET', 'devices')).text) as { devices: { id: string; name: string; created: number; seen: number; current: boolean }[] }).devices
}

export async function serverRemoveDevice(id: string) { await api('DELETE', `devices/${encodeURIComponent(id)}`) }

const randomId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')

/** The same small file API the Drive sync uses: list, download, upload, remove. */
export const serverFiles = {
  async check() { await api('GET', 'me') },
  async list(): Promise<RemoteFile[]> {
    const { files } = JSON.parse((await api('GET', 'files')).text) as { files: { id: string; name: string; modifiedTime: string; rev: string }[] }
    return files.map((f) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime, headRevisionId: f.rev }))
  },
  async download(id: string) { return (await api('GET', `files/${encodeURIComponent(id)}`)).text },
  async upload(name: string, body: string, existingId?: string, createId?: string) {
    const id = existingId ?? createId ?? randomId()
    const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8', 'X-Ember-Name': encodeURIComponent(name) }
    if (!existingId) headers['If-None-Match'] = '*'
    await api('PUT', `files/${encodeURIComponent(id)}`, { headers, body })
    return id
  },
  async remove(id: string) { await api('DELETE', `files/${encodeURIComponent(id)}`).catch(() => null) },
  newId: async () => randomId(),
}

// ---- Live updates, phone alerts and Google (all optional, all through your own server) ----

export interface FirebaseOptions { appId: string; apiKey: string; projectId: string; senderId: string }
export interface ServerConfig {
  push: FirebaseOptions | null; pushReady: boolean; pushDevices: number; thisDevicePush: boolean; pushError: string | null
  google: { configured: boolean; clientId: string | null; connected: boolean; email: string | null; calendar: boolean; push: boolean; drive?: boolean }
  /** The server's copy in the owner's Drive (older servers leave it out). */
  drive?: { at?: number | null; pending?: number; error?: string } | null
  redirect: string
}

export async function serverConfig(): Promise<ServerConfig> { return JSON.parse((await api('GET', 'config')).text) }

/** Reads the Android app entry for app.ember from a Firebase google-services.json file (parsed in Rust). */
export function parseGoogleServices(text: string, packageName = 'app.ember'): FirebaseOptions {
  return parseGoogleServicesFile(text, packageName)
}

/** Saves your own Google project on the server. The setup code proves you own the server. */
export async function serverSaveGoogle(input: { code: string; clientId: string; clientSecret?: string; firebase?: FirebaseOptions }) {
  await api('PUT', 'google/config', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
}
export async function serverRemoveGoogle(code: string) {
  await api('DELETE', 'google/config', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
}
export async function serverGoogleStart() { return (JSON.parse((await api('POST', 'google/start')).text) as { url: string }).url }
export async function serverGoogleDisconnect() { await api('DELETE', 'google') }
export async function serverGoogleToken() {
  return JSON.parse((await api('GET', 'google/token')).text) as { accessToken: string; expiresAt: number; email?: string }
}

export async function serverPushRegister(token: string) {
  await api('PUT', 'push', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
}
export async function serverPushRemove() { await api('DELETE', 'push') }
/** Hands an already encrypted reminder to the server, which forwards it to your phones through Firebase. */
export async function serverSendReminder(packet: { nonce: string; ciphertext: string }) {
  return JSON.parse((await api('POST', 'push/reminder', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(packet) })).text) as { ready: boolean; delivered: number }
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve()
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  signal.addEventListener('abort', done, { once: true })
})

/**
 * Calls onChange as soon as another device changes the vault on the server.
 * Web pages hold a WebSocket (no cost while idle). The Android app long-polls through native HTTP while it is open,
 * because the WebView's CSP allows no other address. A closed phone is woken by Firebase instead.
 */
export function watchServer(onChange: () => void, active: () => boolean = () => true) {
  const stop = new AbortController()
  const native = Capacitor.isNativePlatform()
  void (async () => {
    let failures = 0
    while (!stop.signal.aborted) {
      const link = await serverLink().catch(() => undefined)
      if (!link || !active()) { await pause(3_000, stop.signal); continue }
      try {
        if (native || !link.url.startsWith(location.origin)) await longPoll(link, onChange, active, stop.signal)
        else await socket(link, onChange, active, stop.signal)
        failures = 0
      } catch {
        failures++
        await pause(Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5)), stop.signal)
      }
    }
  })()
  return () => stop.abort()
}

async function longPoll(link: ServerLink, onChange: () => void, active: () => boolean, signal: AbortSignal) {
  let rev: number | undefined
  while (!signal.aborted && active() && (await serverLink())?.device === link.device) {
    let reply = await request(`${link.url}/api/v1/wait?after=${rev ?? -1}`, { headers: { Authorization: `Bearer ${await authToken(link)}` } })
    if (reply.status === 401 && link.signSeed) reply = await request(`${link.url}/api/v1/wait?after=${rev ?? -1}`, { headers: { Authorization: `Bearer ${await authToken(link, true)}` } })
    if (reply.status !== 200) throw errorOf(reply)
    const { rev: next, from } = JSON.parse(reply.text) as { rev: number; from?: string }
    if (rev !== undefined && next !== rev && from !== link.device) onChange()
    rev = next
  }
}

async function socket(link: ServerLink, onChange: () => void, active: () => boolean, signal: AbortSignal) {
  const token = await authToken(link)
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(link.url.replace(/^http/, 'ws') + '/api/v1/live', ['ember-live', token])
    let opened = false
    let rev: number | undefined
    const ping = setInterval(() => {
      if (!active()) ws.close(1000)
      else if (ws.readyState === WebSocket.OPEN) ws.send('ping')
    }, 30_000)
    const finish = () => { clearInterval(ping); signal.removeEventListener('abort', close) }
    const close = () => ws.close(1000)
    signal.addEventListener('abort', close, { once: true })
    ws.onopen = () => { opened = true }
    ws.onmessage = (event) => {
      if (event.data === 'pong') return
      try {
        const message = JSON.parse(String(event.data)) as { rev: number; from?: string }
        if (rev !== undefined && message.rev !== rev && message.from !== link.device) onChange()
        rev = message.rev
      } catch { /* ignore */ }
    }
    ws.onclose = (event) => { finish(); if (opened && event.code !== 4001) resolve(); else reject(new Error('Live connection refused')) }
    ws.onerror = () => { /* onclose follows */ }
  })
}
