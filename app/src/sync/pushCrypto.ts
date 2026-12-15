// Phone alerts. The key derivation and AES-256-GCM sealing run in the Rust vault (rust/vault/src/push.rs).
import { b64url, reminderPushKeyFrom, sealReminderPush } from '../crypto/rust'
import type { Task } from '../types'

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
  return reminderPushKeyFrom(dataKey)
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

export const pushBase64 = b64url

export async function encryptReminderPush(key: Uint8Array, reminder: PushReminder | DriveWake) {
  return sealReminderPush(key, reminder)
}
