const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email'
const DRIVE_SESSION = 'DRIVE_SESSION_'

function driveOAuth(input) {
  const properties = PropertiesService.getScriptProperties()
  const clientId = properties.getProperty('DRIVE_OAUTH_CLIENT_ID')
  const clientSecret = properties.getProperty('DRIVE_OAUTH_CLIENT_SECRET')
  const redirectUri = properties.getProperty('DRIVE_OAUTH_REDIRECT_URI')
  const allowedEmail = properties.getProperty('DRIVE_OAUTH_ALLOWED_EMAIL')?.trim().toLowerCase()
  if (!/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(clientId || '') || !clientSecret?.trim()
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(allowedEmail || '')
      || !/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9/_-]*$/.test(redirectUri || '')) {
    return { ok: false, error: 'drive-not-configured' }
  }
  if (input.action === 'drive-config') return { ok: true, clientId, redirectUri }
  if (typeof input.session !== 'string' || !CAPABILITY.test(input.session)) return { ok: false, error: 'invalid-session' }
  const key = DRIVE_SESSION + digest(input.session)
  const cache = CacheService.getScriptCache()
  if (input.action === 'drive-disconnect') {
    return withDriveLock(() => {
      properties.deleteProperty(key)
      cache.remove(key)
      return { ok: true }
    })
  }
  const exchange = (grant) => exchangeDriveToken({ client_id: clientId, client_secret: clientSecret, ...grant })
  if (input.action === 'drive-connect') {
    if (typeof input.verifier !== 'string' || !CAPABILITY.test(input.verifier) || typeof input.code !== 'string' || !/^[A-Za-z0-9_./~-]{5,2048}$/.test(input.code)) {
      return { ok: false, error: 'invalid-code' }
    }
    if (!allowDriveConnect()) return { ok: false, error: 'busy' }
    const response = exchange({ grant_type: 'authorization_code', code: input.code, code_verifier: input.verifier, redirect_uri: redirectUri })
    if (!response?.refresh_token || !isDriveOnlyToken(response, true)) return { ok: false, error: 'drive-consent-needed' }
    const profile = UrlFetchApp.fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: 'Bearer ' + response.access_token }, muteHttpExceptions: true, followRedirects: false,
    })
    if (profile.getResponseCode() !== 200) return { ok: false, error: 'drive-account-unverified' }
    const info = JSON.parse(profile.getContentText())
    if (info.verified_email !== true || info.email?.toLowerCase() !== allowedEmail) return { ok: false, error: 'drive-account-unverified' }
    return withDriveLock(() => {
      const count = properties.getKeys().filter((name) => name.startsWith(DRIVE_SESSION)).length
      if (!properties.getProperty(key) && count >= 12) return { ok: false, error: 'drive-session-limit' }
      properties.setProperty(key, JSON.stringify({ account: allowedEmail, refresh: response.refresh_token }))
      const access = rememberDriveToken(cache, key, response, allowedEmail)
      return input.vaultBound === true ? { ok: true } : access
    })
  }
  if (input.action !== 'drive-token') return { ok: false, error: 'invalid-action' }
  const raw = properties.getProperty(key)
  if (!raw) return { ok: false, error: 'drive-consent-needed' }
  const session = JSON.parse(raw)
  if (session.account !== allowedEmail) return { ok: false, error: 'drive-consent-needed' }
  const saved = JSON.parse(cache.get(key) || 'null')
  if (input.renew !== true && saved?.expiresAt > Date.now() + 90000) return saved
  // A rejected access token can bypass cache, but cannot cause repeated Google calls.
  const reserved = withDriveLock(() => {
    if (properties.getProperty(key) !== raw || cache.get(key + '_refresh')) return false
    cache.put(key + '_refresh', '1', 10)
    return true
  })
  if (reserved !== true) {
    if (saved?.expiresAt > Date.now() + 90000) return saved
    return { ok: false, error: 'busy' }
  }
  const response = exchange({ grant_type: 'refresh_token', refresh_token: session.refresh })
  return withDriveLock(() => {
    if (properties.getProperty(key) !== raw) return { ok: false, error: 'drive-consent-needed' }
    if (response?.error === 'invalid_grant') {
      properties.deleteProperty(key)
      cache.remove(key)
      return { ok: false, error: 'drive-consent-needed' }
    }
    if (!isDriveOnlyToken(response, false)) return { ok: false, error: 'drive-token-unavailable' }
    if (response.refresh_token) properties.setProperty(key, JSON.stringify({ account: allowedEmail, refresh: response.refresh_token }))
    return rememberDriveToken(cache, key, response, allowedEmail)
  })
}

function withDriveLock(callback) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(1500)) return { ok: false, error: 'busy' }
  try { return callback() } finally { lock.releaseLock() }
}

function allowDriveConnect() {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(1500)) return false
  try {
    const cache = CacheService.getScriptCache()
    const key = 'drive-login-' + Math.floor(Date.now() / 60000)
    const count = Number(cache.get(key) || '0')
    if (count >= 12) return false
    cache.put(key, String(count + 1), 120)
    return true
  } finally { lock.releaseLock() }
}

function exchangeDriveToken(grant) {
  const response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', payload: grant, muteHttpExceptions: true, followRedirects: false,
  })
  return JSON.parse(response.getContentText())
}

function isDriveOnlyToken(response, requireScopes) {
  if (typeof response?.access_token !== 'string' || !Number.isFinite(response.expires_in) || response.expires_in < 60) return false
  if (!response.scope) return !requireScopes
  const scopes = response.scope.split(/\s+/)
  return scopes.includes(DRIVE_SCOPE) && scopes.every((scope) => scope === DRIVE_SCOPE || scope === EMAIL_SCOPE || scope === 'openid')
}

function rememberDriveToken(cache, key, response, account) {
  const record = { ok: true, accessToken: response.access_token, expiresAt: Date.now() + response.expires_in * 1000, account }
  cache.put(key, JSON.stringify(record), Math.min(3600, response.expires_in))
  return record
}
