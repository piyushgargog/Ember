// Ember server: one Cloudflare Worker in the owner's own account.
//  - serves the Ember web app (static assets in ./public)
//  - proves to Android that the Ember app may create passkeys for this domain (assetlinks.json)
//  - stores encrypted sync files in a Durable Object (SQLite). The server never sees keys or plaintext:
//    every file is sealed on the device before upload.
// Devices connect once with the setup code (a Cloudflare secret). Each device then gets its own token.
// Changing the setup code in Cloudflare disconnects every device.
import { DurableObject } from 'cloudflare:workers'

interface Env {
  ASSETS: Fetcher
  VAULT: DurableObjectNamespace<VaultStore>
  EMBER_SETUP_CODE?: string
  ANDROID_APPS?: string
}

const API = '/api/v1/'
const CHUNK = 1024 * 1024
const MAX_FILE = 64 * 1024 * 1024
const MAX_TOTAL = 900 * 1024 * 1024
const MAX_DEVICES = 50
const MAX_FAILURES = 10
const FAILURE_WINDOW = 15 * 60 * 1000
const ID = /^[A-Za-z0-9_-]{8,128}$/

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), microphone=(self)',
  'Strict-Transport-Security': 'max-age=31536000',
}
// Bearer tokens only, no cookies: any origin may call the API, but only with a device token.
const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Ember-Name, If-Match, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag, X-Ember-Modified',
  'Access-Control-Max-Age': '86400',
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } })
const fail = (status: number, error: string, extra: Record<string, string> = {}) => json({ error }, status, extra)

function withHeaders(response: Response, headers: Record<string, string>) {
  const out = new Response(response.body, response)
  for (const [key, value] of Object.entries(headers)) out.headers.set(key, value)
  return out
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function sameText(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b)
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y)
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const codeHash = (code: string) => sha256('ember-setup-code:' + code)

export class VaultStore extends DurableObject<Env> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT NOT NULL, modified INTEGER NOT NULL, rev INTEGER NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, n));
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, code_hash TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL);
    `)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.slice(API.length).split('/').map(decodeURIComponent)
    const method = request.method
    if (path[0] === 'pair' && method === 'POST') return this.pair(request)

    const device = await this.device(request)
    if (!device) return fail(401, 'This device is not connected to this Ember server. Connect it again with the setup code.')

    if (path[0] === 'me' && method === 'GET') return json({ device: device.id, name: device.name })
    if (path[0] === 'devices' && path.length === 1 && method === 'GET') {
      const rows = this.sql.exec<{ id: string; name: string; created: number; seen: number }>('SELECT id, name, created, seen FROM devices ORDER BY created').toArray()
      return json({ devices: rows.map((row) => ({ ...row, current: row.id === device.id })) })
    }
    if (path[0] === 'devices' && path.length === 2 && method === 'DELETE') {
      this.sql.exec('DELETE FROM devices WHERE id = ?', path[1])
      return json({ ok: true })
    }
    if (path[0] === 'files' && path.length === 1 && method === 'GET') {
      const rows = this.sql.exec<{ id: string; name: string; modified: number; rev: number; size: number }>('SELECT id, name, modified, rev, size FROM files').toArray()
      return json({ files: rows.map((row) => ({ id: row.id, name: row.name, modifiedTime: new Date(row.modified).toISOString(), rev: String(row.rev), size: row.size })) })
    }
    if (path[0] === 'files' && path.length === 2) {
      const id = path[1]
      if (!ID.test(id)) return fail(400, 'Invalid file id.')
      if (method === 'GET') return this.read(id)
      if (method === 'PUT') return this.write(id, request)
      if (method === 'DELETE') {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('DELETE FROM chunks WHERE id = ?', id)
          this.sql.exec('DELETE FROM files WHERE id = ?', id)
        })
        return json({ ok: true })
      }
    }
    return fail(404, 'Not found.')
  }

  private async pair(request: Request) {
    const setup = this.env.EMBER_SETUP_CODE ?? ''
    if (setup.length < 12) return fail(503, 'This server has no setup code yet. In Cloudflare, add a secret named EMBER_SETUP_CODE (12 or more characters) to this Worker.')
    const now = Date.now()
    this.sql.exec('DELETE FROM failures WHERE at < ?', now - FAILURE_WINDOW)
    const failures = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM failures').one().n
    if (failures >= MAX_FAILURES) return fail(429, 'Too many wrong setup codes. Try again in 15 minutes.', { 'Retry-After': '900' })
    let body: { code?: unknown; name?: unknown }
    try { body = await request.json() } catch { return fail(400, 'Send the setup code as JSON.') }
    const code = typeof body.code === 'string' ? body.code : ''
    const name = (typeof body.name === 'string' ? body.name : 'Device').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Device'
    if (!sameText(await codeHash(code), await codeHash(setup))) {
      this.sql.exec('INSERT INTO failures (at) VALUES (?)', now)
      return fail(403, 'That setup code is not right.')
    }
    const count = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM devices').one().n
    if (count >= MAX_DEVICES) return fail(409, 'This server already has 50 devices. Remove one in Settings first.')
    const token = randomToken()
    const id = (await sha256('ember-device:' + token)).slice(0, 16)
    this.sql.exec('INSERT INTO devices (id, token_hash, code_hash, name, created, seen) VALUES (?, ?, ?, ?, ?, ?)',
      id, await sha256(token), await codeHash(setup), name, now, now)
    return json({ token, device: id })
  }

  private async device(request: Request) {
    const auth = request.headers.get('Authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!token || token.length > 200) return
    const setup = this.env.EMBER_SETUP_CODE ?? ''
    if (setup.length < 12) return
    const row = this.sql.exec<{ id: string; name: string; code_hash: string; seen: number }>(
      'SELECT id, name, code_hash, seen FROM devices WHERE token_hash = ?', await sha256(token)).toArray()[0]
    // A token made under an older setup code stops working once the code changes.
    if (!row || !sameText(row.code_hash, await codeHash(setup))) return
    const now = Date.now()
    if (now - row.seen > 3_600_000) this.sql.exec('UPDATE devices SET seen = ? WHERE id = ?', now, row.id)
    return row
  }

  private read(id: string) {
    const file = this.sql.exec<{ rev: number; modified: number; size: number }>('SELECT rev, modified, size FROM files WHERE id = ?', id).toArray()[0]
    if (!file) return fail(404, 'No such file.')
    const parts = this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM chunks WHERE id = ? ORDER BY n', id).toArray()
    const out = new Uint8Array(file.size)
    let offset = 0
    for (const part of parts) { out.set(new Uint8Array(part.data), offset); offset += part.data.byteLength }
    return new Response(out, { headers: {
      'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
      ETag: `"${file.rev}"`, 'X-Ember-Modified': new Date(file.modified).toISOString(),
    } })
  }

  private async write(id: string, request: Request) {
    const name = decodeURIComponent(request.headers.get('X-Ember-Name') ?? '')
    if (!name || name.length > 200 || /[\u0000-\u001f/\\]/.test(name)) return fail(400, 'Invalid file name.')
    const length = Number(request.headers.get('Content-Length') ?? 0)
    if (length > MAX_FILE) return fail(413, 'File is too large for this server.')
    const body = new Uint8Array(await request.arrayBuffer())
    if (body.length > MAX_FILE) return fail(413, 'File is too large for this server.')
    const existing = this.sql.exec<{ rev: number; modified: number; size: number }>('SELECT rev, modified, size FROM files WHERE id = ?', id).toArray()[0]
    if (request.headers.get('If-None-Match') === '*' && existing) return fail(412, 'This file already exists.')
    const ifMatch = request.headers.get('If-Match')
    if (ifMatch && (!existing || ifMatch.replace(/"/g, '') !== String(existing.rev))) return fail(412, 'This file changed on the server. Sync again.')
    const used = this.sql.exec<{ n: number | null }>('SELECT SUM(size) AS n FROM files').one().n ?? 0
    if (used - (existing?.size ?? 0) + body.length > MAX_TOTAL) return fail(507, 'Your Ember server is full. Delete old attachments or remove a device’s old data.')
    // Every write gets a later time than the one before, so devices always notice a change.
    const modified = Math.max(Date.now(), (existing?.modified ?? 0) + 1)
    const rev = (existing?.rev ?? 0) + 1
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM chunks WHERE id = ?', id)
      let n = 0, offset = 0
      do {
        this.sql.exec('INSERT INTO chunks (id, n, data) VALUES (?, ?, ?)', id, n++, body.subarray(offset, offset + CHUNK))
        offset += CHUNK
      } while (offset < body.length)
      this.sql.exec('INSERT OR REPLACE INTO files (id, name, modified, rev, size) VALUES (?, ?, ?, ?, ?)', id, name, modified, rev, body.length)
    })
    return json({ id, rev: String(rev), modifiedTime: new Date(modified).toISOString() })
  }
}

function assetLinks(env: Env) {
  const apps = (env.ANDROID_APPS ?? '').split(';').map((entry) => entry.trim()).filter(Boolean).flatMap((entry) => {
    const [pkg, cert] = entry.split('=').map((part) => part.trim())
    if (!/^[A-Za-z][\w.]*$/.test(pkg ?? '') || !/^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(cert ?? '')) return []
    return [{
      relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
      target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: [cert.toUpperCase()] },
    }]
  })
  return json(apps, 200, { 'Cache-Control': 'public, max-age=300' })
}

const TYPES: Record<string, string> = { wasm: 'application/wasm', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', task: 'application/octet-stream' }

async function asset(request: Request, env: Env) {
  const response = await env.ASSETS.fetch(request)
  if (response.status !== 404 || request.method !== 'GET') return response
  // A file above Cloudflare's 25 MiB asset limit is stored in parts (see scripts/fetch-web.mjs).
  const url = new URL(request.url)
  const manifest = await env.ASSETS.fetch(new URL(url.pathname + '.parts.json', url))
  if (!manifest.ok) return response
  const { parts, size } = await manifest.json<{ parts: number; size: number }>()
  if (!Number.isInteger(parts) || parts < 1 || parts > 16) return response
  const { readable, writable } = new FixedLengthStream(size)
  ;(async () => {
    for (let n = 0; n < parts; n++) {
      const part = await env.ASSETS.fetch(new URL(`${url.pathname}.part${n}`, url))
      if (!part.ok || !part.body) throw new Error('missing part')
      await part.body.pipeTo(writable, { preventClose: true })
    }
    await writable.close()
  })().catch((error) => writable.abort(error))
  const ext = url.pathname.split('.').pop() ?? ''
  return new Response(readable, { headers: {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
  } })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    // Behind a proxy or tunnel the request may arrive as http although the visitor used https.
    const viaHttps = request.headers.get('X-Forwarded-Proto') === 'https'
    if (url.protocol === 'http:' && !local && !viaHttps) return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301)

    if (url.pathname.startsWith(API)) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
      const store = env.VAULT.get(env.VAULT.idFromName('vault'))
      const response = await store.fetch(request)
      return withHeaders(response, { ...CORS, ...SECURITY_HEADERS })
    }
    if (url.pathname === '/.well-known/ember.json') return json({ app: 'ember', api: 1 }, 200, { ...CORS, 'Cache-Control': 'no-store' })
    if (url.pathname === '/.well-known/assetlinks.json') return assetLinks(env)

    const response = await asset(request, env)
    const headers: Record<string, string> = { ...SECURITY_HEADERS, 'Content-Security-Policy': "frame-ancestors 'none'" }
    if (url.pathname === '/' || url.pathname.endsWith('.html')) headers['Cache-Control'] = 'no-cache'
    else if (url.pathname.startsWith('/assets/') && response.ok) headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    return withHeaders(response, headers)
  },
}
