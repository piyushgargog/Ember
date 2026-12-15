// Your own Ember server (server/ in the repo, one click on Cloudflare). It holds only sealed sync files.
// A device connects once with the server's setup code and keeps its own token on this device.
// The Android app talks to it through native HTTP, so the WebView's strict CSP stays unchanged.
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { delMeta, getMeta, setMeta } from '../db/db'

export interface ServerLink { url: string; token: string; device: string; name: string }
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

async function api(method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  const link = await serverLink()
  if (!link) throw new Error('Connect your Ember server first.')
  const reply = await request(`${link.url}/api/v1/${path}`, { method, body: init.body, headers: { Authorization: `Bearer ${link.token}`, ...init.headers } })
  if (reply.status < 200 || reply.status >= 300) throw errorOf(reply)
  return reply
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
