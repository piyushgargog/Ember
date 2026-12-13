const HEX_32 = /^[a-f0-9]{32}$/
const CAPABILITY = /^[A-Za-z0-9_-]{43}$/
const FCM_TOKEN = /^[A-Za-z0-9:_-]{20,2048}$/
const CIPHERTEXT = /^[A-Za-z0-9_-]{23,3500}$/
const NONCE = /^[A-Za-z0-9_-]{16}$/
const DEPLOYMENT_ACTIVATION_HASH = ''

function authorizeRelay() {
  if (!ScriptApp.getOAuthToken()) throw new Error('FCM authorization did not complete')
}

function doGet() {
  return json({ ok: true })
}

function doPost(request) {
  try {
    const body = request?.postData?.contents
    if (!body || body.length > 5000) return json({ ok: false, error: 'invalid-request' })
    const input = JSON.parse(body)
    if (typeof input?.action === 'string' && input.action.startsWith('drive-')) return json(driveOAuth(input))
    if (input.action === 'register') return json(register(input))
    if (input.action === 'send') return json(send(input))
    return json({ ok: false, error: 'invalid-action' })
  } catch {
    return json({ ok: false, error: 'relay-error' })
  }
}

function json(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON)
}

function digest(value) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value, Utilities.Charset.UTF_8),
  ).replace(/=+$/, '')
}

function matchesSecret(secret, expectedHash) {
  if (typeof secret !== 'string' || !CAPABILITY.test(secret) || !expectedHash) return false
  const actual = digest(secret)
  if (actual.length !== expectedHash.length) return false
  let mismatch = 0
  for (let i = 0; i < actual.length; i++) mismatch |= actual.charCodeAt(i) ^ expectedHash.charCodeAt(i)
  return mismatch === 0
}

function register({ activation, route, sender, token }) {
  const properties = PropertiesService.getScriptProperties()
  if (!matchesSecret(activation, properties.getProperty('ACTIVATION_SHA256') || DEPLOYMENT_ACTIVATION_HASH)) return { ok: false, error: 'unauthorized' }
  if (!HEX_32.test(route) || !CAPABILITY.test(sender) || !FCM_TOKEN.test(token)) return { ok: false, error: 'invalid-device' }
  properties.setProperty('ACTIVE_DEVICE', JSON.stringify({ route, senderHash: digest(sender), token }))
  return { ok: true }
}

function send({ route, sender, nonce, ciphertext, wake }) {
  const rawDevice = PropertiesService.getScriptProperties().getProperty('ACTIVE_DEVICE')
  const device = rawDevice ? JSON.parse(rawDevice) : null
  if (!device || route !== device.route || !matchesSecret(sender, device.senderHash)) return { ok: false, error: 'unauthorized' }
  if (!NONCE.test(nonce) || !CIPHERTEXT.test(ciphertext)) return { ok: false, error: 'invalid-message' }

  const lock = LockService.getScriptLock()
  if (!lock.tryLock(1000)) return { ok: false, error: 'busy' }
  try {
    const cache = CacheService.getScriptCache()
    const minute = String(Math.floor(Date.now() / 60000))
    const count = Number(cache.get(minute) ?? 0)
    if (count >= 30) return { ok: false, error: 'rate-limited' }
    cache.put(minute, String(count + 1), 120)
  } finally { lock.releaseLock() }

  const project = PropertiesService.getScriptProperties().getProperty('FIREBASE_PROJECT_ID')
  if (!project || !/^[a-z][a-z0-9-]{4,29}$/.test(project)) return { ok: false, error: 'relay-not-configured' }
  const response = UrlFetchApp.fetch('https://fcm.googleapis.com/v1/projects/' + project + '/messages:send', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'x-goog-user-project': project },
    muteHttpExceptions: true,
    payload: JSON.stringify({ message: { token: device.token, android: wake === true ? { priority: 'NORMAL', ttl: '600s', collapse_key: 'drive-sync' } : { priority: 'HIGH', ttl: '600s' }, data: { nonce, ciphertext } } }),
  })
  return response.getResponseCode() === 200 ? { ok: true } : { ok: false, error: 'delivery-rejected' }
}
