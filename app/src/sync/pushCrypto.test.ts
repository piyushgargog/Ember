import { beforeAll, expect, test } from 'vitest'
import { rand, ready } from '../crypto/core'
import { encryptReminderPush, reminderPushKey, taskToPush } from './pushCrypto'
import { hash } from '../crypto/rust'
import type { Task } from '../types'

beforeAll(async () => { await ready() })

const task: Task = {
  id: 'a'.repeat(24), type: 'task', title: 'Private reminder text', remind: true, done: false,
  priority: 'normal', repeat: 'none', updatedAt: 5000, createdAt: 3000, due: 6000, snoozedUntil: 7000,
}

const aad = new TextEncoder().encode('ember/reminder-push/v1')
const decode = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'))

test('the relay receives ciphertext and the reminder key is separate from the vault key', async () => {
  const vault = rand(32)
  const key = reminderPushKey(vault)
  expect(key).not.toEqual(vault)
  // Rust derives the same key as before, so phones paired earlier keep working.
  expect(key).toEqual(hash(32, new TextEncoder().encode('ember/reminder-push/v1'), vault))
  const reminder = taskToPush(task)
  expect(reminder).toEqual({ v: 1, id: task.id, due: 6000, ringAt: 7000, updatedAt: 5000 })
  const packet = await encryptReminderPush(key, reminder)
  expect(JSON.stringify(packet)).not.toContain(task.id)
  expect(JSON.stringify(packet)).not.toContain(task.title)
  const recipient = await crypto.subtle.importKey('raw', key.slice(), 'AES-GCM', false, ['decrypt'])
  const params = { name: 'AES-GCM', iv: decode(packet.nonce), additionalData: aad }
  const ciphertext = decode(packet.ciphertext)
  const clear = await crypto.subtle.decrypt(params, recipient, ciphertext)
  expect(JSON.parse(new TextDecoder().decode(clear))).toEqual(reminder)
  ciphertext[0] ^= 1
  await expect(crypto.subtle.decrypt(params, recipient, ciphertext)).rejects.toThrow()
  const wrong = await crypto.subtle.importKey('raw', reminderPushKey(rand(32)).slice(), 'AES-GCM', false, ['decrypt'])
  await expect(crypto.subtle.decrypt(params, wrong, decode(packet.ciphertext))).rejects.toThrow()
})

test('done, deleted and untimed tasks cancel background scheduling', () => {
  expect(taskToPush({ ...task, done: true }).ringAt).toBeNull()
  expect(taskToPush({ ...task, deletedAt: 6500 }).ringAt).toBeNull()
  expect(taskToPush({ ...task, due: undefined })).toMatchObject({ due: null, ringAt: null })
})
