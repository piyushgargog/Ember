// Core E2E crypto. Everything is encrypted on-device with libsodium.
// - Argon2id(password) + Secret Key + Passkey PRF  -> KEK  -> wraps random data key
// - Records: XChaCha20-Poly1305 with the data key, record id as associated data
import _sodium from 'libsodium-wrappers-sumo'

let sodium: typeof _sodium
export async function ready() {
  await _sodium.ready
  sodium = _sodium
  return sodium
}
export const S = () => sodium

export const b64 = (u: Uint8Array) => sodium.to_base64(u, sodium.base64_variants.ORIGINAL)
export const unb64 = (s: string) => sodium.from_base64(s, sodium.base64_variants.ORIGINAL)
export const rand = (n: number) => sodium.randombytes_buf(n)
export const utf8 = (s: string) => sodium.from_string(s)

// ---------- Crockford base32 for human-readable keys ----------
const ALPH = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function toB32(bytes: Uint8Array): string {
  let bits = 0, val = 0, out = ''
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8
    while (bits >= 5) { out += ALPH[(val >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += ALPH[(val << (5 - bits)) & 31]
  return out
}
export function fromB32(str: string, len: number): Uint8Array {
  const s = str.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  const out = new Uint8Array(len)
  let bits = 0, val = 0, i = 0
  for (const ch of s) {
    const v = ALPH.indexOf(ch)
    if (v < 0) throw new Error('Invalid character in key')
    val = (val << 5) | v; bits += 5
    if (bits >= 8) { if (i < len) out[i++] = (val >>> (bits - 8)) & 255; bits -= 8 }
  }
  if (i !== len) throw new Error('Key is too short')
  return out
}
const group = (s: string, n = 5) => s.match(new RegExp(`.{1,${n}}`, 'g'))!.join('-')
export const formatSecretKey = (b: Uint8Array) => 'SK-' + group(toB32(b))
export const parseSecretKey = (s: string) => fromB32(s.replace(/^SK-?/i, ''), 20)
export const formatRecovery = (b: Uint8Array) => 'RC-' + group(toB32(b))
export const parseRecovery = (s: string) => fromB32(s.replace(/^RC-?/i, ''), 32)

// ---------- AEAD ----------
export interface Box { n: string; c: string }
export function seal(key: Uint8Array, plain: Uint8Array, ad: string): Box {
  const n = rand(24)
  const c = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, utf8(ad), null, n, key)
  return { n: b64(n), c: b64(c) }
}
export function open(key: Uint8Array, box: Box, ad: string): Uint8Array {
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, unb64(box.c), utf8(ad), unb64(box.n), key)
}
export const sealJSON = (key: Uint8Array, v: unknown, ad: string) => seal(key, utf8(JSON.stringify(v)), ad)
export function openJSON<T>(key: Uint8Array, box: Box, ad: string): T {
  const bytes = open(key, box, ad)
  try { return JSON.parse(sodium.to_string(bytes)) } finally { sodium.memzero(bytes) }
}

// ---------- Key derivation ----------
export interface KdfParams { ops: number; mem: number }
export const DEFAULT_KDF: KdfParams = { ops: 3, mem: 256 * 1024 * 1024 }

export function argon(secret: string, salt: Uint8Array, kdf: KdfParams): Uint8Array {
  if (!kdf || !Number.isSafeInteger(kdf.ops) || kdf.ops < 1 || kdf.ops > 6
    || !Number.isSafeInteger(kdf.mem) || kdf.mem < 1024 * 1024 || kdf.mem > DEFAULT_KDF.mem) {
    throw new Error('Unsupported vault key derivation parameters')
  }
  return sodium.crypto_pwhash(32, secret, salt, kdf.ops, kdf.mem, sodium.crypto_pwhash_ALG_ARGON2ID13)
}

function ctxKey(label: string) { return sodium.crypto_generichash(32, utf8(label), null) }

/** Combine all three factors into the key-encryption key. Any one wrong -> different key. */
export function deriveKEK(password: string, secretKey: Uint8Array, prf: Uint8Array, salt: Uint8Array, kdf: KdfParams) {
  const pw = argon(password, salt, kdf)
  const mix = new Uint8Array(pw.length + secretKey.length + prf.length)
  mix.set(pw); mix.set(secretKey, pw.length); mix.set(prf, pw.length + secretKey.length)
  const kek = sodium.crypto_generichash(32, mix, ctxKey('tracker/kek/v1'))
  sodium.memzero(pw); sodium.memzero(mix)
  return kek
}
export const recoveryKEK = (rc: Uint8Array) => sodium.crypto_generichash(32, rc, ctxKey('tracker/recovery/v1'))

// ---------- Vault header (synced; contains only wrapped keys) ----------
export interface PasskeyEntry { credId: string; prfSalt: string; label: string; wrapped: Box; addedAt: number }
export interface VaultHeader {
  v: 1
  salt: string
  kdf: KdfParams
  passkeys: PasskeyEntry[]   // each passkey has its own 3-factor wrap
  recovery: Box              // data key wrapped by recovery code
  createdAt: number
}

export function wrapForPasskey(dk: Uint8Array, password: string, secretKey: Uint8Array, prf: Uint8Array,
  salt: Uint8Array, kdf: KdfParams, credId: string, prfSalt: string, label: string): PasskeyEntry {
  const kek = deriveKEK(password, secretKey, prf, salt, kdf)
  const wrapped = seal(kek, dk, 'dk/' + credId)
  sodium.memzero(kek)
  return { credId, prfSalt, label, wrapped, addedAt: Date.now() }
}

export function createVault(o: { password: string; prf: Uint8Array; credId: string; prfSalt: string; label: string; kdf?: KdfParams }) {
  const kdf = o.kdf ?? DEFAULT_KDF
  const dk = rand(32), secretKey = rand(20), recovery = rand(32), salt = rand(16)
  const entry = wrapForPasskey(dk, o.password, secretKey, o.prf, salt, kdf, o.credId, o.prfSalt, o.label)
  const header: VaultHeader = {
    v: 1, salt: b64(salt), kdf, passkeys: [entry],
    recovery: seal(recoveryKEK(recovery), dk, 'dk/recovery'), createdAt: Date.now(),
  }
  return { header, dk, secretKey, recovery }
}

export function unlockWithFactors(h: VaultHeader, password: string, secretKey: Uint8Array, credId: string, prf: Uint8Array) {
  const e = h.passkeys.find((p) => p.credId === credId)
  if (!e) throw new Error('This passkey is not registered with this vault')
  const kek = deriveKEK(password, secretKey, prf, unb64(h.salt), h.kdf)
  try { return open(kek, e.wrapped, 'dk/' + credId) }
  catch { throw new Error('Wrong password, Secret Key or passkey') }
  finally { sodium.memzero(kek) }
}

export function unlockWithRecovery(h: VaultHeader, code: string) {
  try { return open(recoveryKEK(parseRecovery(code)), h.recovery, 'dk/recovery') }
  catch { throw new Error('Wrong recovery code') }
}

/** Replace all passkey wraps (after recovery / password change). Same data key, new factors. */
export function rewrap(h: VaultHeader, dk: Uint8Array, password: string, secretKey: Uint8Array,
  prf: Uint8Array, credId: string, prfSalt: string, label: string, keepOthers = false): VaultHeader {
  const salt = keepOthers ? unb64(h.salt) : rand(16)
  const entry = wrapForPasskey(dk, password, secretKey, prf, salt, h.kdf, credId, prfSalt, label)
  return { ...h, salt: b64(salt), passkeys: keepOthers ? [...h.passkeys.filter((p) => p.credId !== credId), entry] : [entry] }
}

// ---------- Quick unlock (PIN, device-local only, never synced) ----------
export const PIN_KDF: KdfParams = { ops: 3, mem: 64 * 1024 * 1024 }
export function pinKey(pin: string, salt: Uint8Array, deviceSecret: Uint8Array, kdf = PIN_KDF) {
  const p = argon(pin, salt, kdf)
  const mix = new Uint8Array(64); mix.set(p); mix.set(deviceSecret, 32)
  const k = sodium.crypto_generichash(32, mix, ctxKey('tracker/pin/v1'))
  sodium.memzero(p); sodium.memzero(mix)
  return k
}

// ---------- Password generator ----------
export function generatePassword(len = 20, symbols = true) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789' + (symbols ? '!@#$%^&*-_=+?' : '')
  let out = ''
  for (let i = 0; i < len; i++) out += chars[sodium.randombytes_uniform(chars.length)]
  return out
}
