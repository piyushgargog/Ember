// The Rust vault engine preserves the existing on-device encrypted wire format.
// - Argon2id(password) + Secret Key + Passkey PRF  -> KEK  -> wraps random data key
// - Records: XChaCha20-Poly1305 with the data key, record id as associated data
import { b64, unb64, rand, utf8, decodeText, decryptBytes, encryptBytes, initVaultCrypto, passkeyKek, pinKek, randomUniform, recoveryKek } from './rust'

export async function ready() {
  await initVaultCrypto()
}
export { b64, rand, unb64, utf8 }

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
/**
 * Strict: only spaces and dashes may be added, the length must be exact and the unused bits of the last
 * character must be zero, so each key has exactly one spelling (O/0 and I/L/1 are still read as the same).
 */
export function fromB32(str: string, len: number): Uint8Array {
  const s = str.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (s.length !== Math.ceil((len * 8) / 5)) throw new Error(s.length < Math.ceil((len * 8) / 5) ? 'Key is too short' : 'Key is too long')
  const out = new Uint8Array(len)
  let bits = 0, val = 0, i = 0
  for (const ch of s) {
    const v = ALPH.indexOf(ch)
    if (v < 0) throw new Error('Invalid character in key')
    val = ((val << 5) | v) & 0xffff; bits += 5
    if (bits >= 8) { bits -= 8; out[i++] = (val >>> bits) & 255 }
  }
  if (i !== len || (val & ((1 << bits) - 1)) !== 0) { out.fill(0); throw new Error('This key has a typo. Check it against your Recovery Kit.') }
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
  const c = encryptBytes(key, n, plain, ad)
  return { n: b64(n), c: b64(c) }
}
export function open(key: Uint8Array, box: Box, ad: string): Uint8Array {
  return decryptBytes(key, unb64(box.n), unb64(box.c), ad)
}
export function sealJSON(key: Uint8Array, value: unknown, ad: string) {
  const bytes = utf8(JSON.stringify(value))
  try { return seal(key, bytes, ad) } finally { bytes.fill(0) }
}
export function openJSON<T>(key: Uint8Array, box: Box, ad: string): T {
  const bytes = open(key, box, ad)
  try { return JSON.parse(decodeText(bytes)) } finally { bytes.fill(0) }
}

// ---------- Key derivation ----------
export interface KdfParams { ops: number; mem: number }
export const DEFAULT_KDF: KdfParams = { ops: 3, mem: 256 * 1024 * 1024 }

// Real vaults use 256 MiB. Unit tests use tiny settings to stay fast; nothing else may go below 64 MiB,
// so an edited header can never make Ember re-wrap the key with a cheap password hash.
const KDF_MIN_MEM = import.meta.env?.MODE === 'test' ? 1024 * 1024 : 64 * 1024 * 1024

function validateKdf(kdf: KdfParams) {
  if (!kdf || !Number.isSafeInteger(kdf.ops) || kdf.ops < 1 || kdf.ops > 6
    || !Number.isSafeInteger(kdf.mem) || kdf.mem < KDF_MIN_MEM || kdf.mem > DEFAULT_KDF.mem) {
    throw new Error('Unsupported vault key derivation parameters')
  }
}

/** Combine all three factors into the key-encryption key. Any one wrong -> different key. */
export function deriveKEK(password: string, secretKey: Uint8Array, prf: Uint8Array, salt: Uint8Array, kdf: KdfParams) {
  validateKdf(kdf)
  return passkeyKek(password, secretKey, prf, salt, kdf.ops, kdf.mem)
}

// ---------- Vault header (synced; contains only wrapped keys) ----------
export interface PasskeyEntry { credId: string; prfSalt: string; label: string; wrapped: Box; addedAt: number }
export interface VaultHeader {
  v: 1
  salt: string
  kdf: KdfParams
  passkeys: PasskeyEntry[]   // each passkey has its own 3-factor wrap
  recovery: Box              // data key wrapped by recovery code
  createdAt: number
  epoch?: number             // +1 on every recovery; across devices the higher one is the current header
}

export function wrapForPasskey(dk: Uint8Array, password: string, secretKey: Uint8Array, prf: Uint8Array,
  salt: Uint8Array, kdf: KdfParams, credId: string, prfSalt: string, label: string): PasskeyEntry {
  const kek = deriveKEK(password, secretKey, prf, salt, kdf)
  try {
    const wrapped = seal(kek, dk, 'dk/' + credId)
    return { credId, prfSalt, label, wrapped, addedAt: Date.now() }
  } finally { kek.fill(0) }
}

export function createVault(o: { password: string; prf: Uint8Array; credId: string; prfSalt: string; label: string; kdf?: KdfParams }) {
  const kdf = o.kdf ?? DEFAULT_KDF
  const dk = rand(32), secretKey = rand(20), recovery = rand(32), salt = rand(16)
  const entry = wrapForPasskey(dk, o.password, secretKey, o.prf, salt, kdf, o.credId, o.prfSalt, o.label)
  const recoveryKey = recoveryKek(recovery)
  let recoveryBox: Box
  try { recoveryBox = seal(recoveryKey, dk, 'dk/recovery') } finally { recoveryKey.fill(0) }
  const header: VaultHeader = {
    v: 1, salt: b64(salt), kdf, passkeys: [entry],
    recovery: recoveryBox, createdAt: Date.now(),
  }
  return { header, dk, secretKey, recovery }
}

export function unlockWithFactors(h: VaultHeader, password: string, secretKey: Uint8Array, credId: string, prf: Uint8Array) {
  const e = h.passkeys.find((p) => p.credId === credId)
  if (!e) throw new Error('This passkey is not registered with this vault')
  const kek = deriveKEK(password, secretKey, prf, unb64(h.salt), h.kdf)
  try { return open(kek, e.wrapped, 'dk/' + credId) }
  catch { throw new Error('Wrong password, Secret Key or passkey') }
  finally { kek.fill(0) }
}

export function unlockWithRecovery(h: VaultHeader, code: string) {
  let raw: Uint8Array | undefined
  let key: Uint8Array | undefined
  try {
    raw = parseRecovery(code)
    key = recoveryKek(raw)
    return open(key, h.recovery, 'dk/recovery')
  }
  catch { throw new Error('Wrong recovery code') }
  finally { raw?.fill(0); key?.fill(0) }
}

/** Replace all passkey wraps (after recovery / password change). Same data key, new factors. */
export function rewrap(h: VaultHeader, dk: Uint8Array, password: string, secretKey: Uint8Array,
  prf: Uint8Array, credId: string, prfSalt: string, label: string, keepOthers = false): VaultHeader {
  const salt = keepOthers ? unb64(h.salt) : rand(16)
  const entry = wrapForPasskey(dk, password, secretKey, prf, salt, h.kdf, credId, prfSalt, label)
  return { ...h, salt: b64(salt), passkeys: keepOthers ? [...h.passkeys.filter((p) => p.credId !== credId), entry] : [entry], ...(keepOthers ? {} : { epoch: (h.epoch ?? 0) + 1 }) }
}

// ---------- Quick unlock (PIN, device-local only, never synced) ----------
export const PIN_KDF: KdfParams = { ops: 3, mem: 64 * 1024 * 1024 }
export function pinKey(pin: string, salt: Uint8Array, deviceSecret: Uint8Array, kdf = PIN_KDF) {
  validateKdf(kdf)
  return pinKek(pin, deviceSecret, salt, kdf.ops, kdf.mem)
}

// ---------- Password generator ----------
export function generatePassword(len = 20, symbols = true) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789' + (symbols ? '!@#$%^&*-_=+?' : '')
  let out = ''
  for (let i = 0; i < len; i++) out += chars[randomUniform(chars.length)]
  return out
}
