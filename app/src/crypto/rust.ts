import init, {
  initSync, auth_tag, blake2b, constant_time_equal, decode_base64, decrypt_bytes,
  encode_base64, encrypt_bytes, random_bytes, random_uniform, Sha256Stream,
  passkey_kek, pin_kek, recovery_kek, compare_sync_versions, merge_sync_versions,
  plan_android_alarms, reminder_id, parse_model_reply,
  open_drive_batch, seal_drive_batch, parse_google_services, reminder_push_key, seal_reminder_push,
  pq_inbox_public, pq_inbox_seal, pq_inbox_open, pq_sign_public, pq_sign, pq_verify,
} from '../generated/ember_vault.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function sealDriveBatch(key: Uint8Array, payload: unknown) {
  const bytes = utf8(JSON.stringify(payload))
  try { return seal_drive_batch(key, bytes) } finally { bytes.fill(0) }
}

export function openDriveBatch<T>(key: Uint8Array, ciphertext: string): T {
  const bytes = open_drive_batch(key, utf8(ciphertext))
  try { return JSON.parse(decodeText(bytes)) } finally { bytes.fill(0) }
}
let initialized: Promise<void> | null = null

/**
 * Loads the Rust engine once. Browsers and the Android WebView fetch the separate, cacheable .wasm
 * file. Where that fetch is impossible (Node tests), the embedded copy is loaded on demand instead.
 */
export function initVaultCrypto() {
  return initialized ??= (async () => {
    try {
      if (typeof window === 'undefined') throw new Error('no fetch for local files')
      await init({ module_or_path: new URL('../generated/ember_vault_bg.wasm', import.meta.url) })
    } catch {
      const { default: wasm } = await import('../generated/ember_vault_bytes.js')
      initSync({ module: Uint8Array.from(atob(wasm), (character) => character.charCodeAt(0)) })
    }
  })()
}

export const utf8 = (value: string) => encoder.encode(value)
export const decodeText = (value: Uint8Array) => decoder.decode(value)
export const b64 = (value: Uint8Array) => encode_base64(value, false)
export const unb64 = (value: string) => decode_base64(value, false)
export const b64url = (value: Uint8Array) => encode_base64(value, true)
export const hex = (value: Uint8Array) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')
export const rand = random_bytes
export const randomUniform = random_uniform
export const equalBytes = constant_time_equal

export const hash = (size: 12 | 16 | 32, bytes: Uint8Array | string, key: Uint8Array = new Uint8Array()) =>
  blake2b(size, typeof bytes === 'string' ? utf8(bytes) : bytes, key)

export const authTag = (key: Uint8Array, bytes: Uint8Array) => auth_tag(key, bytes)
export const encryptBytes = (key: Uint8Array, nonce: Uint8Array, bytes: Uint8Array, ad: string) =>
  encrypt_bytes(key, nonce, bytes, utf8(ad))
export const decryptBytes = (key: Uint8Array, nonce: Uint8Array, bytes: Uint8Array, ad: string) =>
  decrypt_bytes(key, nonce, bytes, utf8(ad))

export function passkeyKek(password: string, secret: Uint8Array, prf: Uint8Array, salt: Uint8Array, ops: number, mem: number) {
  const bytes = utf8(password)
  try { return passkey_kek(bytes, secret, prf, salt, ops, mem) } finally { bytes.fill(0) }
}

export function pinKek(pin: string, factor: Uint8Array, salt: Uint8Array, ops: number, mem: number) {
  const bytes = utf8(pin)
  try { return pin_kek(bytes, factor, salt, ops, mem) } finally { bytes.fill(0) }
}

export const recoveryKek = recovery_kek
export const compareVersions = compare_sync_versions
export const mergeVersions = merge_sync_versions
export const planAlarms = plan_android_alarms
export const reminderId = reminder_id
export interface ModelAction {
  operation: 'find' | 'edit' | 'rename' | 'append_note' | 'trash'
  query: string
  kind?: 'task' | 'note' | 'bill' | 'date' | 'item' | 'expense' | 'med' | null
  value?: string | null
}

export function parseModelReply(output: string): {
  reply: string
  proposals: string[]
  action: ModelAction | null
  reminder: { title: string; afterSeconds: number } | null
} | null {
  const bytes = utf8(output)
  try {
    const result = parse_model_reply(bytes)
    return result ? JSON.parse(result) : null
  } finally { bytes.fill(0) }
}
export { Sha256Stream }

/** Phone alerts: key derived from the vault data key, and AES-256-GCM sealing the Android Keystore can open. */
export const reminderPushKeyFrom = (dataKey: Uint8Array) => reminder_push_key(dataKey)
export const sealReminderPush = (key: Uint8Array, packet: unknown) =>
  JSON.parse(seal_reminder_push(key, utf8(JSON.stringify(packet)))) as { nonce: string; ciphertext: string }
export const parseGoogleServicesFile = (text: string, packageName: string) =>
  JSON.parse(parse_google_services(text, packageName)) as { appId: string; apiKey: string; projectId: string; senderId: string }

// Post-quantum hybrid (rust/vault/src/pq.rs): X-Wing (X25519 + ML-KEM-768) sealing, ML-DSA-65 + Ed25519 signatures.
// Seeds are copied into Rust and wiped there; callers wipe their own copy when done.
export const pqInboxPublic = (seed: Uint8Array) => pq_inbox_public(seed.slice())
export const pqInboxSeal = (publicKey: Uint8Array, text: string, purpose: string) => {
  const bytes = utf8(text)
  try { return pq_inbox_seal(publicKey, bytes, purpose) } finally { bytes.fill(0) }
}
export const pqInboxOpen = (seed: Uint8Array, wire: Uint8Array, purpose: string) => {
  const bytes = pq_inbox_open(seed.slice(), wire, purpose)
  try { return decodeText(bytes) } finally { bytes.fill(0) }
}
export const pqSignPublic = (seed: Uint8Array) => pq_sign_public(seed.slice())
export const pqSign = (seed: Uint8Array, purpose: string, message: string) => pq_sign(seed.slice(), purpose, utf8(message))
export const pqVerify = (publicKey: Uint8Array, purpose: string, message: string, signature: Uint8Array) =>
  pq_verify(publicKey, purpose, utf8(message), signature)
