import { Capacitor, registerPlugin } from '@capacitor/core'
import { db, getMeta, setMeta, delMeta } from '../db/db'
import {
  ready, createVault, unlockWithFactors, unlockWithRecovery, rewrap, formatSecretKey, parseSecretKey,
  formatRecovery, rand, b64, unb64, seal, open, pinKey, type VaultHeader, type Box,
} from '../crypto/core'
import { createPasskey, assertAny, getRpId } from '../crypto/passkey'
import { useVault } from '../store/vault'
import { browserUnlockAvailable, enrollBrowserUnlock, openBrowserUnlock, removeBrowserUnlock } from './browserUnlock'

const FULL_UNLOCK_EVERY = 14 * 864e5
const MAX_PIN_TRIES = 5
const LOCAL_WEB_PASSKEY = 'localWebPasskey'

type ProtectedFactor = { iv: string; box: string }
type PinMeta = { salt: string; wrapped: Box; tries: number } & ({ protectedFactor: ProtectedFactor } | { deviceSecret: string })
const PinProtection = registerPlugin<{
  protect(o: { salt: string; factor: string }): Promise<ProtectedFactor>
  unprotect(o: ProtectedFactor & { salt: string }): Promise<{ factor: string }>
}>('PinProtection')

async function readPin(): Promise<(PinMeta & { protectedFactor: ProtectedFactor }) | undefined> {
  const saved = await getMeta<PinMeta>('pin')
  if (!saved) return
  if (!Capacitor.isNativePlatform()) {
    await delMeta('pin')
    return
  }
  if ('protectedFactor' in saved) return saved
  const protectedFactor = await PinProtection.protect({ salt: saved.salt, factor: saved.deviceSecret })
  return db.transaction('rw', db.meta, async () => {
    const latest = await getMeta<PinMeta>('pin')
    if (!latest || 'protectedFactor' in latest) return latest
    if (saved.salt !== latest.salt || saved.wrapped.c !== latest.wrapped.c) return
    const migrated = { salt: saved.salt, wrapped: saved.wrapped, tries: latest.tries, protectedFactor }
    await setMeta('pin', migrated)
    return migrated
  })
}

async function derivePinKey(pin: string, meta: { salt: string; protectedFactor: ProtectedFactor }) {
  const { factor } = await PinProtection.unprotect({ salt: meta.salt, ...meta.protectedFactor })
  const bytes = unb64(factor)
  try { return pinKey(pin, unb64(meta.salt), bytes) } finally { bytes.fill(0) }
}

export async function setupVault(password: string, label: string) {
  await ready()
  const pk = await createPasskey(label)
  let v: ReturnType<typeof createVault> | undefined
  try {
    v = createVault({ password, prf: pk.prf, credId: pk.credId, prfSalt: pk.prfSalt, label })
    await setMeta('header', v.header)
    await setMeta('secretKey', formatSecretKey(v.secretKey))
    await setMeta('lastFullUnlock', Date.now())
    return { dk: v.dk, secretKey: formatSecretKey(v.secretKey), recovery: formatRecovery(v.recovery) }
  } finally { pk.prf.fill(0); v?.secretKey.fill(0); v?.recovery.fill(0) }
}

/** Import a header (e.g. from Google Drive / a backup) on a new device. */
export async function importHeader(h: VaultHeader) { await setMeta('header', h) }

export async function setPin(dk: Uint8Array, pin: string) {
  await ready()
  if (!Capacitor.isNativePlatform()) throw new Error('Use the browser device passphrase for local unlock.')
  if (!/^\d{6,12}$/.test(pin)) throw new Error('Use a PIN with 6 to 12 digits.')
  const salt = rand(16), deviceSecret = rand(32)
  const k = pinKey(pin, salt, deviceSecret)
  try {
    const wrapped = seal(k, dk, 'dk/pin')
    const protectedFactor = await PinProtection.protect({ salt: b64(salt), factor: b64(deviceSecret) })
    await setMeta('pin', { salt: b64(salt), protectedFactor, wrapped, tries: 0 } satisfies PinMeta)
  } finally { k.fill(0); deviceSecret.fill(0) }
}

export async function quickUnlockAvailable() {
  const pin = await readPin().catch(() => undefined)
  return { pin: !!pin, needFull: !pin || !(await pinUnlockCurrent()) }
}

async function pinUnlockCurrent() {
  const last = await getMeta<number>('lastFullUnlock')
  const now = Date.now()
  return Number.isFinite(last) && last! <= now && now - last! <= FULL_UNLOCK_EVERY
}

let pinQueue: Promise<unknown> = Promise.resolve()
/** PIN checks run one after another: a burst of calls can never evaluate more guesses than the limit allows. */
function checkPin(pin: string): Promise<Uint8Array> {
  const run = pinQueue.then(() => checkPinNow(pin))
  pinQueue = run.catch(() => null)
  return run
}

async function checkPinNow(pin: string) {
  await ready()
  if (!(await pinUnlockCurrent())) throw new Error('Unlock with your password and passkey to use the PIN again.')
  const m = await readPin()
  if (!m) throw new Error('Set a PIN first')
  const k = await derivePinKey(pin, m)
  let dk: Uint8Array | undefined
  try { dk = open(k, m.wrapped, 'dk/pin') } catch { /* registered below */ }
  finally { k.fill(0) }
  try {
    const tries = await db.transaction('rw', db.meta, async () => {
      const current = await getMeta<PinMeta>('pin')
      if (!current || current.salt !== m.salt || current.wrapped.c !== m.wrapped.c || !(await pinUnlockCurrent())) {
        throw new Error('PIN unlock changed. Unlock with your password and passkey.')
      }
      const tries = dk ? 0 : current.tries + 1
      if (tries >= MAX_PIN_TRIES) {
        await delMeta('pin')
        await delMeta('bioEnrolled')
      } else await setMeta('pin', { ...current, tries })
      return tries
    })
    if (dk) return dk
    if (tries >= MAX_PIN_TRIES) throw new Error('Too many wrong PINs. PIN removed. Unlock with your password and passkey.')
    throw new Error(`Wrong PIN (${MAX_PIN_TRIES - tries} tries left)`)
  } catch (error) {
    dk?.fill(0)
    throw error
  }
}

export async function unlockWithPin(pin: string) {
  await useVault.getState().openWith(await checkPin(pin))
}

/** Fingerprint enrollment and normal unlock share the same PIN attempt limit. */
export async function verifyPin(pin: string) {
  const key = await checkPin(pin)
  key.fill(0)
}

export async function unlockFull(password: string, secretKeyInput?: string, onThisDevice = false, devicePassphrase?: string) {
  await ready()
  const h = await getMeta<VaultHeader>('header')
  if (!h) throw new Error('No vault on this device')
  const skStr = secretKeyInput || (await getMeta<string>('secretKey'))
  if (!skStr) throw new Error('Secret Key needed')
  const sk = parseSecretKey(skStr)
  const preferred = onThisDevice ? await getMeta<string>(LOCAL_WEB_PASSKEY) : undefined
  const allowed = onThisDevice ? h.passkeys.filter((key) => key.credId === preferred) : h.passkeys
  if (!allowed.length) throw new Error('No passkey is registered for this computer. Use another passkey.')
  let prf: Uint8Array | undefined
  try {
    const passkey = await assertAny(allowed, onThisDevice)
    prf = passkey.prf
    const dk = unlockWithFactors(h, password, sk, passkey.credId, prf)
    if (devicePassphrase !== undefined) await enrollBrowserUnlock(h, dk, password, devicePassphrase, sk)
    if (secretKeyInput) await setMeta('secretKey', formatSecretKey(sk))
    await setMeta('lastFullUnlock', Date.now())
    await useVault.getState().openWith(dk)
    return dk
  } finally { prf?.fill(0); sk.fill(0) }
}

export async function hasBrowserUnlock() {
  const header = await getMeta<VaultHeader>('header')
  return !!header && !!(await getMeta<string>('secretKey')) && browserUnlockAvailable(header)
}

export async function unlockInThisBrowser(password: string, devicePassphrase: string) {
  await ready()
  const header = await getMeta<VaultHeader>('header')
  const sk = await getMeta<string>('secretKey')
  if (!header || !sk) throw new Error('Local unlock is unavailable. Use your passkey to unlock.')
  const secretKey = parseSecretKey(sk)
  try {
    const dk = await openBrowserUnlock(header, password, devicePassphrase, secretKey)
    await setMeta('lastFullUnlock', Date.now())
    await useVault.getState().openWith(dk)
  } finally { secretKey.fill(0) }
}

export async function hasLocalSecretKey() { return !!(await getMeta<string>('secretKey')) }

export async function hasLocalWebPasskey() {
  const preferred = await getMeta<string>(LOCAL_WEB_PASSKEY)
  return !!preferred && !!(await getMeta<VaultHeader>('header'))?.passkeys.some((key) => key.credId === preferred)
}

/** Recovery: recovery code -> data key, then set fresh password + new passkey. */
export async function recover(code: string, newPassword: string, label: string) {
  await ready()
  const h = await getMeta<VaultHeader>('header')
  if (!h) throw new Error('No vault header on this device — restore from Drive/backup first')
  const dk = unlockWithRecovery(h, code)
  const skStr = await getMeta<string>('secretKey')
  const sk = skStr ? parseSecretKey(skStr) : rand(20)
  let nh: VaultHeader
  let skText: string
  try {
    const pk = await createPasskey(label)
    try { nh = rewrap(h, dk, newPassword, sk, pk.prf, pk.credId, pk.prfSalt, label) } finally { pk.prf.fill(0) }
    skText = formatSecretKey(sk)
  } catch (e) { dk.fill(0); throw e } finally { sk.fill(0) }
  await db.transaction('rw', db.meta, async () => {
    const current = await getMeta<VaultHeader>('header')
    if (current?.salt !== h.salt || current.recovery.c !== h.recovery.c) throw new Error('The vault changed during recovery. Start recovery again.')
    await setMeta('header', nh)
    await removeBrowserUnlock()
    await delMeta('pin')
    await delMeta('bioEnrolled')
    await delMeta(LOCAL_WEB_PASSKEY)
    await setMeta('secretKey', skText)
    await setMeta('lastFullUnlock', Date.now())
  })
  if (skStr) await useVault.getState().openWith(dk) // otherwise the caller shows the new Secret Key first
  return { dk, secretKey: skText, secretKeyChanged: !skStr }
}

/** Authorize another site with the Recovery Kit while keeping the existing credentials. */
export async function addSitePasskeyFromRecovery(code: string, secretKeyInput: string, password: string) {
  await ready()
  const header = await getMeta<VaultHeader>('header')
  if (!header) throw new Error('Fetch the vault from Drive first.')
  if (!password.trim()) throw new Error('Enter the master password for this passkey.')
  const secretKey = parseSecretKey(secretKeyInput)
  let dk: Uint8Array | undefined
  let prf: Uint8Array | undefined
  let opened = false
  try {
    dk = unlockWithRecovery(header, code)
    // The phone uses the passkey domain saved with this vault (your Ember server), else the build default.
    const rpId = Capacitor.isNativePlatform() ? (await getRpId()) || undefined : undefined
    const label = rpId ? 'Phone' : 'This site'
    const passkey = await createPasskey(label, false, rpId)
    prf = passkey.prf
    const next = rewrap(header, dk, password, secretKey, prf, passkey.credId, passkey.prfSalt, label, true)
    const entry = next.passkeys.find((candidate) => candidate.credId === passkey.credId)!
    await db.transaction('rw', db.meta, async () => {
      const current = await getMeta<VaultHeader>('header')
      if (!current || current.salt !== header.salt || current.recovery.c !== header.recovery.c) throw new Error('The vault changed. Fetch it from Drive and retry.')
      await setMeta('header', { ...current, passkeys: [...current.passkeys.filter((candidate) => candidate.credId !== entry.credId), entry] })
      if (rpId) await setMeta('rpId', rpId)
      await setMeta('secretKey', formatSecretKey(secretKey))
      await setMeta('lastFullUnlock', Date.now())
    })
    await useVault.getState().openWith(dk)
    opened = true
    return await publishPasskeyRegistration(entry.credId)
  } finally {
    secretKey.fill(0)
    prf?.fill(0)
    if (!opened) dk?.fill(0)
  }
}

/**
 * Register another passkey (new phone, backup security key). Needs the password again.
 * With moveToRpId (Android only), the new passkey is made for that domain, the phone's own server, and the
 * phone then unlocks with it. The old passkey proves the factors first, so the move needs no Recovery Code.
 */
export async function addPasskey(password: string, label: string, onThisDevice = false, onCreate?: () => void, moveToRpId?: string) {
  await ready()
  const h = (await getMeta<VaultHeader>('header'))!
  const sk = parseSecretKey((await getMeta<string>('secretKey'))!)
  const { credId, prf } = await assertAny(h.passkeys)
  let dk: Uint8Array
  try { dk = unlockWithFactors(h, password, sk, credId, prf) } catch (e) { sk.fill(0); throw e } finally { prf.fill(0) } // proves all factors
  let newPrf: Uint8Array | undefined
  try {
    onCreate?.()
    const pk = await createPasskey(label, onThisDevice, moveToRpId)
    newPrf = pk.prf
    const nh = rewrap(h, dk, password, sk, pk.prf, pk.credId, pk.prfSalt, label, true)
    await db.transaction('rw', db.meta, async () => {
      const current = await getMeta<VaultHeader>('header')
      if (!current || current.recovery.c !== h.recovery.c || current.salt !== h.salt) throw new Error('The vault changed during registration. Unlock again and retry.')
      await setMeta('header', {
        ...current,
        passkeys: [...current.passkeys.filter((key) => key.credId !== pk.credId), nh.passkeys.find((key) => key.credId === pk.credId)!],
      })
      if (onThisDevice) await setMeta(LOCAL_WEB_PASSKEY, pk.credId)
      if (moveToRpId) await setMeta('rpId', moveToRpId)
    })
    return await publishPasskeyRegistration(pk.credId)
  } finally { dk.fill(0); sk.fill(0); newPrf?.fill(0) }
}

async function publishPasskeyRegistration(credentialId: string) {
  try {
    const { signedIn } = await import('../sync/google')
    if (!signedIn() && !(Capacitor.isNativePlatform() && useVault.getState().settings.googleEmail)) return false
    const { syncPasskeyRegistration } = await import('../sync/drive')
    return await syncPasskeyRegistration(credentialId)
  } catch { return false }
}

export const getHeader = () => getMeta<VaultHeader>('header')
export const setHeader = (h: VaultHeader) => setMeta('header', h)
