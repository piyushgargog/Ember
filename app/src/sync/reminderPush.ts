import { Capacitor, registerPlugin } from '@capacitor/core'
import { openJSON, rand, sealJSON, type Box } from '../crypto/core'
import { hex } from '../crypto/rust'
import { delMeta, getMeta, setMeta } from '../db/db'
import { dataKey } from '../store/vault'
import type { AnyRecord } from '../types'
import { readReminderPushBinding, writeReminderPushBinding } from './drive'
import { signedIn } from './google'
import { hasBackgroundDrive } from './driveOAuth'
import { defaultRelay, isAppsScriptRelay, trustedRelay } from './relayEndpoint'
import { encryptReminderPush, pushBase64, reminderPushKey, taskToPush, type DriveWake, type PushBinding, type PushReminder } from './pushCrypto'

interface NativeReminderPush {
  token(): Promise<{ token: string }>
  enable(options: { key: string }): Promise<void>
  disable(): Promise<void>
  pendingWithoutRecords(options: { known: Record<string, number> }): Promise<{ ids: number[] }>
  deliveredTasks(options: { known: Record<string, number> }): Promise<{ ids: string[] }>
}

const NativePush = registerPlugin<NativeReminderPush>('ReminderPush')
const PAIRED = 'reminderPushPaired'
const CACHED_ROUTE = 'browserReminderPushBinding'
export const DEFAULT_REMINDER_RELAY = defaultRelay

async function relayPost(relay: string, message: object) {
  const endpoint = trustedRelay(relay)
  if (!endpoint) throw new Error('Use the configured Ember relay or an Apps Script deployment URL.')
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(message), credentials: 'omit', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12_000),
    redirect: isAppsScriptRelay(endpoint) ? 'follow' : 'error',
  })
  if (!response.ok) throw new Error('The reminder relay is unreachable.')
  const result = await response.json() as { ok?: boolean; error?: string }
  if (!result.ok) throw new Error(`The reminder relay returned ${result.error ?? 'an error'}.`)
}

export async function pairReminderPush(relay: string, activation: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(activation)) throw new Error('Enter the Ember relay pairing code.')
  if (!trustedRelay(relay)) throw new Error('Use the configured Ember relay or an Apps Script deployment URL.')
  const route = hex(rand(16))
  const sender = pushBase64(rand(32))
  const { token } = await NativePush.token()
  await relayPost(relay, { action: 'register', activation, route, sender, token })
  const key = reminderPushKey(dataKey())
  try {
    await NativePush.enable({ key: pushBase64(key) })
    await writeReminderPushBinding({ relay, route, sender })
    await setMeta(PAIRED, true)
  } catch (error) {
    await NativePush.disable().catch(() => null)
    throw error
  } finally { key.fill(0) }
}

export async function removeReminderPush() {
  await NativePush.disable()
  await delMeta(PAIRED)
  await writeReminderPushBinding()
}

export async function reminderPushPaired() { return !!(await getMeta<boolean>(PAIRED)) }

export async function protectPushedAlarms(records: Record<string, AnyRecord>) {
  if (!Capacitor.isNativePlatform() || !(await reminderPushPaired())) return new Set<number>()
  const known = Object.fromEntries(Object.values(records).filter((row) => row.type === 'task').map((row) => [row.id, row.updatedAt]))
  const { ids } = await NativePush.pendingWithoutRecords({ known }).catch(() => ({ ids: [] }))
  return new Set(ids)
}

export async function recentlyPushedTasks(records: Record<string, AnyRecord>) {
  if (!Capacitor.isNativePlatform() || !(await reminderPushPaired())) return new Set<string>()
  const known = Object.fromEntries(Object.values(records).filter((row) => row.type === 'task').map((row) => [row.id, row.updatedAt]))
  const { ids } = await NativePush.deliveredTasks({ known }).catch(() => ({ ids: [] }))
  return new Set(ids)
}

type CachedBinding = { box: Box; savedAt: number }
async function getBinding(key: Uint8Array, refresh = false) {
  const saved = await getMeta<CachedBinding>(CACHED_ROUTE)
  if (dataKey() !== key) return
  if ((signedIn() || await hasBackgroundDrive()) && (refresh || !saved || Date.now() - saved.savedAt > 5 * 60_000)) {
    const binding = await readReminderPushBinding()
    if (dataKey() !== key) return
    if (binding) await setMeta(CACHED_ROUTE, { box: sealJSON(key, binding, CACHED_ROUTE), savedAt: Date.now() } satisfies CachedBinding)
    else if (saved) await delMeta(CACHED_ROUTE)
    return binding
  }
  if (saved) {
    try { return openJSON<PushBinding>(key, saved.box, CACHED_ROUTE) }
    catch { await delMeta(CACHED_ROUTE) }
  }
}

export async function refreshBrowserReminderBinding() {
  if (Capacitor.isNativePlatform()) return false
  return !!(await getBinding(dataKey(), true))
}

export async function pushBrowserReminder(record: AnyRecord) {
  if (Capacitor.isNativePlatform() || record.type !== 'task') return
  const reminder = taskToPush(record)
  if (!await sendToPairedPhone(reminder)) return 'not-connected'
  if (reminder.ringAt) return 'accepted'
}

export async function wakePhoneForDriveSync() {
  if (!Capacitor.isNativePlatform()) await sendToPairedPhone({ v: 2, updatedAt: Date.now() })
}

async function sendToPairedPhone(packet: PushReminder | DriveWake) {
  const vaultKey = dataKey()
  const binding = await getBinding(vaultKey)
  if (!binding || dataKey() !== vaultKey) return false
  const key = reminderPushKey(vaultKey)
  try {
    const encrypted = await encryptReminderPush(key, packet)
    const send = (target: PushBinding) => relayPost(target.relay, { action: 'send', route: target.route, sender: target.sender, wake: packet.v === 2, ...encrypted })
    try { await send(binding) } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('unauthorized') || !(signedIn() || await hasBackgroundDrive())) throw error
      const updated = await getBinding(vaultKey, true)
      if (!updated || updated.route === binding.route) throw error
      await send(updated)
    }
    return true
  } finally { key.fill(0) }
}
