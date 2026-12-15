// Runs the real worker locally (workerd) and checks pairing, auth, files, live updates, push setup, limits and the web app.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { unstable_startWorker } from 'wrangler'

const CODE = 'test-setup-code-orange-kite'
let worker, base, google

// A stand-in for Google's token endpoint and Drive's hidden app folder, on this machine only.
async function startFakeGoogle() {
  const drive = new Map() // id -> { name, bytes }
  let next = 1
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body.toString())
      if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'openid email https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/drive.appdata' })
      return json(200, { access_token: 'access-2', expires_in: 3600 })
    }
    if (url.pathname === '/revoke') return json(200, {})
    if (req.headers.authorization !== 'Bearer access-1' && req.headers.authorization !== 'Bearer access-2') return json(401, {})
    const id = url.pathname.split('/').pop()
    if (req.method === 'GET' && url.pathname === '/drive/v3/files') return json(200, { files: [...drive].map(([id, f]) => ({ id, name: f.name })) })
    if (req.method === 'DELETE') { const had = drive.delete(id); return json(had ? 204 : 404, {}) }
    if (req.method === 'PATCH') { if (!drive.has(id)) return json(404, {}); drive.get(id).bytes = body; return json(200, { id }) }
    if (req.method === 'POST' && url.searchParams.get('uploadType') === 'multipart') {
      const boundary = '--' + /boundary=(.+)$/.exec(req.headers['content-type'])[1]
      const parts = []
      let at = body.indexOf(boundary)
      while (at >= 0) {
        const start = body.indexOf('\r\n\r\n', at) + 4
        const end = body.indexOf('\r\n' + boundary, start)
        if (start < 4 || end < 0) break
        parts.push(body.subarray(start, end))
        at = end + 2
      }
      const meta = JSON.parse(parts[0].toString())
      assert.deepEqual(meta.parents, ['appDataFolder'], 'only the hidden app folder')
      const newId = 'd' + next++
      drive.set(newId, { name: meta.name, bytes: Buffer.from(parts[1]) })
      return json(200, { id: newId })
    }
    json(400, { error: 'unexpected ' + req.method + ' ' + req.url })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, drive, base: `http://127.0.0.1:${server.address().port}` }
}
const call = (path, init = {}) => worker.fetch(new URL(path, base), init)
const authed = (token, init = {}) => ({ ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } })

before(async () => {
  // Use a local web build (set EMBER_WEB_DIR, default ../app/dist) so tests never download anything.
  process.env.EMBER_WEB_DIR ??= new URL('../../app/dist', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  google = await startFakeGoogle()
  writeFileSync('.dev.vars', `EMBER_SETUP_CODE=${CODE}\nEMBER_GOOGLE_TEST_BASE=${google.base}\n`)
  worker = await unstable_startWorker({ config: 'wrangler.jsonc', build: { }, dev: { persist: false, server: { port: 0 } } })
  base = (await worker.url).toString()
})
after(async () => { await worker?.dispose(); google?.server.close(); rmSync('.dev.vars', { force: true }) })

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

test('an open app hears about a change at once (long-poll)', async () => {
  const a = (await pair('Web')).body, b = (await pair('Phone')).body
  const rev = Number((await call('/api/v1/files', authed(b.token))).headers.get('x-ember-rev'))
  assert.ok(Number.isInteger(rev))
  const stale = await call(`/api/v1/wait?after=${rev - 1}`, authed(b.token))
  assert.equal((await stale.json()).rev, rev, 'an old revision returns at once')
  const started = Date.now()
  const waiting = call(`/api/v1/wait?after=${rev}`, authed(b.token)).then((r) => r.json())
  await new Promise((resolve) => setTimeout(resolve, 300))
  await call(`/api/v1/files/${'w'.repeat(32)}`, authed(a.token, { method: 'PUT', body: 'x', headers: { 'X-Ember-Name': 'w.bin', 'If-None-Match': '*' } }))
  assert.equal((await waiting).rev, rev + 1)
  assert.ok(Date.now() - started < 3000, 'the waiting app is woken by the change, not by the timeout')
  assert.equal((await call(`/api/v1/wait?after=${rev}`)).status, 401)
})

test('an open web page hears about a change at once (WebSocket)', async () => {
  const a = (await pair('Web')).body, b = (await pair('Phone')).body
  const live = base.replace(/^http/, 'ws') + 'api/v1/live'
  const socket = new WebSocket(live, ['ember-live', a.token])
  const messages = []
  let notify
  socket.onmessage = (event) => { messages.push(JSON.parse(event.data)); notify?.() }
  // Waits until at least `count` messages have arrived (a message may arrive before we start waiting).
  const received = (count) => new Promise((resolve, reject) => {
    const check = () => { if (messages.length >= count) resolve() }
    notify = check
    check()
    setTimeout(() => reject(new Error('no live message')), 5000)
  })
  await received(1)
  assert.equal(socket.protocol, 'ember-live')
  const first = messages[0].rev
  await call(`/api/v1/files/${'s'.repeat(32)}`, authed(b.token, { method: 'PUT', body: 'x', headers: { 'X-Ember-Name': 's.bin', 'If-None-Match': '*' } }))
  await received(2)
  assert.deepEqual(messages[1], { rev: first + 1, from: b.device })
  socket.close()
  const refused = new WebSocket(live, ['ember-live', 'not-a-real-token'])
  const outcome = await new Promise((resolve) => { refused.onopen = () => resolve('open'); refused.onerror = () => resolve('refused') })
  assert.equal(outcome, 'refused')
})

test('push tokens, encrypted reminders and the Google project setup', async () => {
  const phone = (await pair('Phone')).body, web = (await pair('Web')).body
  let config = await (await call('/api/v1/config', authed(phone.token))).json()
  assert.equal(config.push, null)
  assert.equal(config.google.configured, false)
  assert.ok(config.redirect.endsWith('/api/v1/google/callback'))
  assert.equal((await call('/api/v1/push', authed(phone.token, { method: 'PUT', body: JSON.stringify({ token: 'bad token' }) }))).status, 400)
  assert.equal((await call('/api/v1/push', authed(phone.token, { method: 'PUT', body: JSON.stringify({ token: 'f'.repeat(40) + ':APA91b' + 'x'.repeat(100) }) }))).status, 200)
  config = await (await call('/api/v1/config', authed(phone.token))).json()
  assert.equal(config.thisDevicePush, true)
  const reminder = { nonce: 'n'.repeat(16), ciphertext: 'c'.repeat(64) }
  assert.deepEqual(await (await call('/api/v1/push/reminder', authed(web.token, { method: 'POST', body: JSON.stringify(reminder) }))).json(), { ready: false, delivered: 0 })
  assert.equal((await call('/api/v1/push/reminder', authed(web.token, { method: 'POST', body: JSON.stringify({ nonce: 'x', ciphertext: '<script>' }) }))).status, 400)

  const google = {
    clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret-value-123',
    firebase: { appId: '1:123456789012:android:abcdef1234567890', apiKey: 'AIza' + 'B'.repeat(35), projectId: 'ember-test-proj', senderId: '123456789012' },
  }
  const save = (body) => call('/api/v1/google/config', authed(web.token, { method: 'PUT', body: JSON.stringify(body) }))
  assert.equal((await save({ ...google, code: 'wrong-code-wrong-code' })).status, 403, 'the setup code is needed to change the Google project')
  assert.equal((await save({ ...google, code: CODE, clientId: 'nope' })).status, 400)
  assert.equal((await save({ ...google, code: CODE, firebase: { ...google.firebase, senderId: '999999999' } })).status, 400)
  assert.equal((await save({ ...google, code: CODE })).status, 200)
  const text = await (await call('/api/v1/config', authed(phone.token))).text()
  assert.ok(!text.includes(google.clientSecret), 'the client secret is never sent back')
  config = JSON.parse(text)
  assert.deepEqual(config.push, google.firebase)
  assert.equal(config.google.configured, true)
  assert.equal(config.google.connected, false)
  assert.equal(config.thisDevicePush, false, 'a new Firebase project drops old push tokens')
  assert.equal((await save({ clientId: google.clientId, firebase: google.firebase, code: CODE })).status, 200, 'the secret can be kept when the client stays the same')

  const start = await (await call('/api/v1/google/start', authed(web.token, { method: 'POST' }))).json()
  const url = new URL(start.url)
  assert.equal(url.origin, 'https://accounts.google.com')
  assert.equal(url.searchParams.get('client_id'), google.clientId)
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.ok(url.searchParams.get('redirect_uri').endsWith('/api/v1/google/callback'))
  assert.ok(url.searchParams.get('scope').includes('https://www.googleapis.com/auth/calendar'))
  assert.ok(url.searchParams.get('scope').includes('https://www.googleapis.com/auth/firebase.messaging'))
  const state = url.searchParams.get('state')
  assert.equal((await call(`/api/v1/google/callback?state=forged&code=x`)).status, 400)
  const denied = await call(`/api/v1/google/callback?state=${state}&error=access_denied`)
  assert.equal(denied.status, 400)
  assert.match(denied.headers.get('content-security-policy'), /default-src 'none'/)
  assert.match(await denied.text(), /not connected/)
  assert.match(await (await call(`/api/v1/google/callback?state=${state}&code=x`)).text(), /expired/, 'a state works only once')
  assert.equal((await call('/api/v1/google/token', authed(phone.token))).status, 409)
  assert.equal((await call('/api/v1/google/config', authed(web.token, { method: 'DELETE', body: JSON.stringify({ code: CODE }) }))).status, 200)
  config = await (await call('/api/v1/config', authed(phone.token))).json()
  assert.equal(config.google.configured, false)
  assert.equal(config.push, null)
})

test('with Google connected, the server keeps Ember\'s hidden Drive folder the same as itself', async () => {
  const web = (await pair('Web')).body
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 100)) }
    assert.fail('timed out waiting for ' + what)
  }
  // What Drive sync left behind before the server existed, plus a dated backup the server must not touch.
  google.drive.set('old-header', { name: 'ember-vault.json', bytes: Buffer.from('old header') })
  google.drive.set('backup', { name: 'ember-backup-2026-12-15.json', bytes: Buffer.from('backup') })

  const put = (id, name, bytes) => call(`/api/v1/files/${id}`, authed(web.token, { method: 'PUT', headers: { Authorization: `Bearer ${web.token}`, 'X-Ember-Name': name, 'Content-Type': 'application/octet-stream' }, body: bytes }))
  // Saved before Google was connected: it must reach Drive without waiting for another change.
  const early = 'b'.repeat(32) + '.bin'
  assert.equal((await put('file-early-1', early, Buffer.from('early'))).status, 200)

  const save = await call('/api/v1/google/config', authed(web.token, { method: 'PUT', body: JSON.stringify({ code: CODE, clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com', clientSecret: 'GOCSPX-test-secret-value-123' }) }))
  assert.equal(save.status, 200)
  const start = await (await call('/api/v1/google/start', authed(web.token, { method: 'POST' }))).json()
  const url = new URL(start.url)
  assert.ok(url.searchParams.get('scope').split(' ').includes('https://www.googleapis.com/auth/drive.appdata'))
  const back = await call(`/api/v1/google/callback?state=${url.searchParams.get('state')}&code=ok`)
  assert.equal(back.status, 200, await back.text())
  await until(() => [...google.drive.values()].some((f) => f.name === early), 'the first copy right after connecting')
  await call('/api/v1/files/file-early-1', authed(web.token, { method: 'DELETE' }))
  const batch = 'a'.repeat(32) + '.bin'
  const sealed = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256))
  assert.equal((await put('file-header-1', 'ember-vault.json', Buffer.from('header v1'))).status, 200)
  assert.equal((await put('file-batch-1', batch, sealed)).status, 200)

  const byName = (name) => [...google.drive].filter(([, f]) => f.name === name)
  await until(() => byName(batch).length === 1 && google.drive.get('old-header').bytes.toString() === 'header v1', 'the first copy')
  assert.ok(byName(batch)[0][1].bytes.equals(sealed), 'sealed bytes arrive unchanged')
  assert.equal(byName('ember-vault.json').length, 1, 'the existing Drive header is updated, not duplicated')
  assert.equal(google.drive.get('backup').bytes.toString(), 'backup', 'dated backups are left alone')
  let config = await (await call('/api/v1/config', authed(web.token))).json()
  assert.equal(config.google.drive, true)
  await until(() => config.drive?.pending === 0 || (call('/api/v1/config', authed(web.token)).then((r) => r.json()).then((c) => { config = c }), false), 'the status')

  assert.equal((await put('file-header-1', 'ember-vault.json', Buffer.from('header v2'))).status, 200)
  assert.equal((await call('/api/v1/files/file-batch-1', authed(web.token, { method: 'DELETE' }))).status, 200)
  await until(() => byName(batch).length === 0 && google.drive.get('old-header').bytes.toString() === 'header v2', 'the change and the removal')

  await call('/api/v1/files/file-header-1', authed(web.token, { method: 'DELETE' }))
  assert.equal((await call('/api/v1/google/config', authed(web.token, { method: 'DELETE', body: JSON.stringify({ code: CODE }) }))).status, 200)
})

test('wrong setup codes are limited', async () => {
  // One wrong code was already tried in the Google setup test, so the lockout comes one try sooner.
  for (let i = 0; i < 9; i++) assert.equal((await pair('x', 'wrong-code-wrong-code')).status, 403)
  assert.equal((await pair('x', 'wrong-code-wrong-code')).status, 429)
  assert.equal((await pair('x')).status, 429, 'even the right code waits during the lockout')
})

test('serves the web app with security headers, and joins split large files', async () => {
  const privacy = await call('/privacy.html')
  assert.equal(privacy.status, 200, 'the privacy page Google asks for before publishing')
  assert.match(await privacy.text(), /Ember privacy policy/)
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
