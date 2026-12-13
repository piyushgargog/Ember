import { S, rand } from '../crypto/core'
import type { Task } from '../types'

const encoder = new TextEncoder()
const DOMAIN = encoder.encode('ember/reminder-push/v1')
const associatedData = DOMAIN
export interface PushReminder {
  v: 1
  id: string
  updatedAt: number
  due: number | null
  ringAt: number | null
}
export interface PushBinding { relay: string; route: string; sender: string }
export interface DriveWake { v: 2; updatedAt: number }

export function reminderPushKey(dataKey: Uint8Array) {
  return S().crypto_generichash(32, DOMAIN, dataKey)
}

export function taskToPush(task: Task): PushReminder {
  const active = task.remind && !task.done && !task.deletedAt && task.due
  return {
    v: 1,
    id: task.id,
    updatedAt: task.updatedAt,
    due: task.due ?? null,
    ringAt: active ? Math.max(task.due!, task.snoozedUntil ?? 0) : null,
  }
}

export function pushBase64(bytes: Uint8Array) {
  const sodium = S()
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING)
}

export async function encryptReminderPush(key: Uint8Array, reminder: PushReminder | DriveWake) {
  const nonce = new Uint8Array(rand(12))
  const cipher = await crypto.subtle.importKey('raw', key.slice(), 'AES-GCM', false, ['encrypt'])
  const plaintext = encoder.encode(JSON.stringify(reminder))
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: associatedData }, cipher, plaintext)
    return { nonce: pushBase64(nonce), ciphertext: pushBase64(new Uint8Array(ciphertext)) }
  } finally { plaintext.fill(0) }
}
