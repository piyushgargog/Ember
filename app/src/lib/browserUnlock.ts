import { b64, deriveKEK, open, pinKey, rand, S, seal, unb64, type Box, type VaultHeader } from '../crypto/core'
import { db, delMeta, getMeta, setMeta } from '../db/db'

const META = 'browserUnlock'
const MAX_ATTEMPTS = 5
const context = new TextEncoder().encode('ember/browser-unlock/v1')
type Enrollment = {
  deviceKey: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  body: ArrayBuffer
  vaultSalt: string
  recoveryBox: string
  attempts: number
}
type ProtectedData = { factor: string; deviceSalt: string; salt: string; wrapped: Box }

async function enrollmentFor(header: VaultHeader) {
  const enrollment = await getMeta<Enrollment>(META)
  if (enrollment?.vaultSalt !== header.salt || enrollment.recoveryBox !== header.recovery.c) return
  return enrollment
}

export async function browserUnlockAvailable(header: VaultHeader) {
  return !!(await enrollmentFor(header))
}

export async function enrollBrowserUnlock(header: VaultHeader, dk: Uint8Array, password: string, devicePassphrase: string, secretKey: Uint8Array) {
  if (devicePassphrase.trim().length < 12 || devicePassphrase.trim().toLowerCase() === password.trim().toLowerCase()) {
    throw new Error('Use a separate device passphrase with at least 12 characters.')
  }
  const deviceKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = new Uint8Array(rand(12))
  const factor = rand(32)
  const salt = rand(16)
  const deviceSalt = rand(16)
  const deviceSecret = pinKey(devicePassphrase, deviceSalt, factor)
  const kek = deriveKEK(password, secretKey, deviceSecret, salt, header.kdf)
  try {
    const payload: ProtectedData = { factor: b64(factor), deviceSalt: b64(deviceSalt), salt: b64(salt), wrapped: seal(kek, dk, 'dk/browser') }
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context }, deviceKey, new TextEncoder().encode(JSON.stringify(payload)))
    await db.transaction('rw', db.meta, async () => {
      const current = await getMeta<VaultHeader>('header')
      if (current?.salt !== header.salt || current.recovery.c !== header.recovery.c) throw new Error('The vault changed. Unlock again before enabling local unlock.')
      await setMeta(META, { deviceKey, iv, body, vaultSalt: header.salt, recoveryBox: header.recovery.c, attempts: 0 } satisfies Enrollment)
      await delMeta('pin')
    })
  } finally { S().memzero(kek); S().memzero(factor); S().memzero(deviceSecret) }
}

export async function openBrowserUnlock(header: VaultHeader, password: string, devicePassphrase: string, secretKey: Uint8Array) {
  const openLocal = () => attemptBrowserUnlock(header, password, devicePassphrase, secretKey)
  return navigator.locks ? navigator.locks.request('ember-browser-unlock', openLocal) : openLocal()
}

async function attemptBrowserUnlock(header: VaultHeader, password: string, devicePassphrase: string, secretKey: Uint8Array) {
  const enrollment = await enrollmentFor(header)
  if (!enrollment) throw new Error('Local unlock is unavailable. Use your passkey to unlock and set it up again.')
  let dk: Uint8Array | undefined
  try {
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: enrollment.iv, additionalData: context }, enrollment.deviceKey, enrollment.body)
    const { factor, deviceSalt, salt, wrapped } = JSON.parse(new TextDecoder().decode(clear)) as ProtectedData
    new Uint8Array(clear).fill(0)
    const deviceFactor = unb64(factor)
    const deviceSecret = pinKey(devicePassphrase, unb64(deviceSalt), deviceFactor)
    const kek = deriveKEK(password, secretKey, deviceSecret, unb64(salt), header.kdf)
    try {
      dk = open(kek, wrapped, 'dk/browser')
    } finally { S().memzero(kek); S().memzero(deviceFactor); S().memzero(deviceSecret) }
  } catch { /* Account for failure against the current enrollment below. */ }
  try {
    const attempts = await db.transaction('rw', db.meta, async () => {
      const local = await getMeta<VaultHeader>('header')
      const current = await enrollmentFor(header)
      if (!current || local?.salt !== header.salt || local.recovery.c !== header.recovery.c
        || !S().memcmp(current.iv, enrollment.iv)) {
        throw new Error('Local unlock changed. Use your passkey to unlock.')
      }
      const attempts = dk ? 0 : current.attempts + 1
      if (attempts >= MAX_ATTEMPTS) await delMeta(META)
      else if (attempts !== current.attempts) await setMeta(META, { ...current, attempts })
      return attempts
    })
    if (dk) return dk
    if (attempts >= MAX_ATTEMPTS) throw new Error('Local unlock was removed after 5 failed attempts. Use your passkey to unlock.')
    throw new Error(`Local unlock failed. ${MAX_ATTEMPTS - attempts} attempts left.`)
  } catch (error) {
    if (dk) S().memzero(dk)
    throw error
  }
}

export const removeBrowserUnlock = () => delMeta(META)
