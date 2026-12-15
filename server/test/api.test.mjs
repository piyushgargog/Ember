// Runs the real worker locally (workerd) and checks pairing, auth, files, limits and the web app.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { unstable_startWorker } from 'wrangler'

const CODE = 'test-setup-code-orange-kite'
let worker, base
const call = (path, init = {}) => worker.fetch(new URL(path, base), init)
const authed = (token, init = {}) => ({ ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })

before(async () => {
  // Use a local web build (set EMBER_WEB_DIR, default ../app/dist) so tests never download anything.
  process.env.EMBER_WEB_DIR ??= new URL('../../app/dist', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  writeFileSync('.dev.vars', `EMBER_SETUP_CODE=${CODE}\n`)
  worker = await unstable_startWorker({ config: 'wrangler.jsonc', build: { }, dev: { persist: false, server: { port: 0 } } })
  base = (await worker.url).toString()
})
after(async () => { await worker?.dispose(); rmSync('.dev.vars', { force: true }) })

async function pair(name = 'Phone', code = CODE) {
  const r = await call('/api/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name }) })
  return { status: r.status, body: await r.json() }
}

test('identifies itself and publishes assetlinks for the release app', async () => {
  assert.deepEqual(await (await call('/.well-known/ember.json')).json(), { app: 'ember', api: 1 })
  const links = await (await call('/.well-known/assetlinks.json')).json()
  assert.equal(links[0].target.package_name, 'app.ember')
  assert.match(links[0].target.sha256_cert_fingerprints[0], /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  assert.ok(links[0].relation.includes('delegate_permission/common.get_login_creds'))
})

test('refuses everything without a device token', async () => {
  assert.equal((await call('/api/v1/files')).status, 401)
  assert.equal((await call('/api/v1/files', authed('made-up-token'))).status, 401)
  assert.equal((await call('/api/v1/files/abcdefgh12345678', { method: 'PUT', body: 'x', headers: { 'X-Ember-Name': 'a.bin' } })).status, 401)
})

test('pairs with the setup code, stores, lists, replaces and deletes files', async () => {
  const { status, body } = await pair()
  assert.equal(status, 200)
  const token = body.token
  const id = 'a'.repeat(32)
  const big = 'z'.repeat(3 * 1024 * 1024 + 17) // spans several 1 MiB chunks
  let r = await call(`/api/v1/files/${id}`, authed(token, { method: 'PUT', body: big, headers: { 'X-Ember-Name': 'batch.bin', 'If-None-Match': '*' } }))
  assert.equal(r.status, 200)
  r = await call(`/api/v1/files/${id}`, authed(token, { method: 'PUT', body: 'again', headers: { 'X-Ember-Name': 'batch.bin', 'If-None-Match': '*' } }))
  assert.equal(r.status, 412, 'create-only write must not overwrite')
  assert.equal(await (await call(`/api/v1/files/${id}`, authed(token))).text(), big)
  const first = (await (await call('/api/v1/files', authed(token))).json()).files.find((f) => f.id === id)
  r = await call(`/api/v1/files/${id}`, authed(token, { method: 'PUT', body: 'small', headers: { 'X-Ember-Name': 'batch.bin', 'If-Match': `"${first.rev}"` } }))
  assert.equal(r.status, 200)
  r = await call(`/api/v1/files/${id}`, authed(token, { method: 'PUT', body: 'stale', headers: { 'X-Ember-Name': 'batch.bin', 'If-Match': `"${first.rev}"` } }))
  assert.equal(r.status, 412, 'stale revision must be refused')
  const second = (await (await call('/api/v1/files', authed(token))).json()).files.find((f) => f.id === id)
  assert.notEqual(second.modifiedTime, first.modifiedTime)
  assert.equal(await (await call(`/api/v1/files/${id}`, authed(token))).text(), 'small')
  assert.equal((await call(`/api/v1/files/${id}`, authed(token, { method: 'DELETE' }))).status, 200)
  assert.equal((await call(`/api/v1/files/${id}`, authed(token))).status, 404)
  assert.equal((await call('/api/v1/files/..%2f..%2fx', authed(token))).status, 400)
})

test('a removed device loses access; others keep it', async () => {
  const a = (await pair('A')).body, b = (await pair('B')).body
  assert.equal((await call(`/api/v1/devices/${b.device}`, authed(a.token, { method: 'DELETE' }))).status, 200)
  assert.equal((await call('/api/v1/me', authed(b.token))).status, 401)
  assert.equal((await call('/api/v1/me', authed(a.token))).status, 200)
})

test('wrong setup codes are limited', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await pair('x', 'wrong-code-wrong-code')).status, 403)
  assert.equal((await pair('x', 'wrong-code-wrong-code')).status, 429)
  assert.equal((await pair('x')).status, 429, 'even the right code waits during the lockout')
})

test('serves the web app with security headers, and joins split large files', async () => {
  const r = await call('/')
  assert.equal(r.status, 200)
  assert.match(await r.text(), /<div id="root">/)
  assert.equal(r.headers.get('x-frame-options'), 'DENY')
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
  const parts = JSON.parse(readFileSync('public/genai-wasm/genai_wasm_internal.wasm.parts.json', 'utf8'))
  const wasm = await call('/genai-wasm/genai_wasm_internal.wasm')
  assert.equal(wasm.status, 200)
  assert.equal(wasm.headers.get('content-type'), 'application/wasm')
  const bytes = new Uint8Array(await wasm.arrayBuffer())
  assert.equal(bytes.length, parts.size)
  assert.deepEqual([...bytes.slice(0, 4)], [0, 0x61, 0x73, 0x6d])
  assert.ok(existsSync('public/genai-wasm/genai_wasm_internal.wasm.part1'))
})
