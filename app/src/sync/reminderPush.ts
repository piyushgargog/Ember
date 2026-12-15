import { Capacitor, registerPlugin } from '@capacitor/core'
import { openJSON, rand, sealJSON, type Box, type VaultHeader } from '../crypto/core'
import { hex } from '../crypto/rust'
import { delMeta, getMeta, setMeta } from '../db/db'
import { dataKey } from '../store/vault'
import type { AnyRecord } from '../types'
import { readReminderPushBinding, writeReminderPushBinding } from './drive'
import { signedIn } from './google'
import { hasBackgroundDrive } from './driveOAuth'
import { defaultRelay, isAppsScriptRelay, trustedRelay } from './relayEndpoint'
import { encryptReminderPush, pushBase64, reminderPushKey, taskToPush, type DriveWake, type PushBinding, type PushReminder } from './pushCrypto'
import { serverConfig, serverLink, serverPushRegister, serverSendReminder } from './server'
import { NativeServer, enableServerBackground } from './serverNative'

interface NativeReminderPush {
  token(): Promise<{ token: string }>
  enable(options: { key: string; live?: { endpoint: string; route: string; publisher: string; vault: string } }): Promise<void>
  disable(): Promise<void>
  signalDrive(options: { vault: string }): Promise<void>
  pendingWithoutRecords(options: { known: Record<string, number> }): Promise<{ ids: number[] }>
  deliveredTasks(options: { known: Record<string, number> }): Promise<{ ids: string[] }>
}

const NativePush = registerPlugin<NativeReminderPush>('ReminderPush')
const PAIRED = 'reminderPushPaired'
const CACHED_ROUTE = 'browserReminderPushBinding'
export const DEFAULT_REMINDER_RELAY = defaultRelay

class RelayError extends Error {
  readonly code: string

  constructor(code: string) {
    super(`The reminder relay returned ${code}.`)
    this.code = code
  }
}

async function relayPost(relay: string, message: object, signal = AbortSignal.timeout(12_000)) {
  const endpoint = trustedRelay(relay)
  if (!endpoint) throw new Error('Use the configured Ember relay or an Apps Script deployment URL.')
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(message), credentials: 'omit', referrerPolicy: 'no-referrer',
    signal, cache: 'no-store',
    redirect: isAppsScriptRelay(endpoint) ? 'follow' : 'error',
  })
  if (!response.ok) throw new Error('The reminder relay is unreachable.')
  const result = await response.json() as { ok?: boolean; error?: string; revision?: number }
  if (!result.ok) throw new RelayError(result.error ?? 'an error')
  return result
}

export async function pairReminderPush(relay: string, activation: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(activation)) throw new Error('Enter the Ember relay pairing code.')
  const endpoint = trustedRelay(relay)
  if (!endpoint) throw new Error('Use the configured Ember relay or an Apps Script deployment URL.')
  const vaultKey = dataKey()
  const route = hex(rand(16))
  const sender = pushBase64(rand(32))
  let live: Parameters<NativeReminderPush['enable']>[0]['live']
  if (!isAppsScriptRelay(endpoint)) {
    const header = await getMeta<VaultHeader>('header')
    if (!header) throw new Error('Open your Ember vault before pairing.')
    live = { endpoint, route, publisher: pushBase64(rand(32)), vault: header.recovery.c }
  }
  const { token } = await NativePush.token()
  if (dataKey() !== vaultKey) throw new Error('Unlock Ember before pairing.')
  await relayPost(endpoint, { action: 'register', activation, route, sender, token, publisher: live?.publisher })
  if (dataKey() !== vaultKey) throw new Error('Unlock Ember before pairing.')
  const key = reminderPushKey(vaultKey)
  try {
    await NativePush.enable({ key: pushBase64(key), live })
    if (dataKey() !== vaultKey) throw new Error('Unlock Ember before pairing.')
    await writeReminderPushBinding({ relay: endpoint, route, sender })
    await setMeta(PAIRED, true)
  } catch (error) {
    await NativePush.disable().catch(() => null)
    throw error
  } finally { key.fill(0) }
}

/**
 * Phone alerts through your own Ember server. Runs on the phone after unlock: Firebase is set up from the
 * server's settings, the phone's push address goes to the server, and the reminder key goes into the Keystore.
 */
export async function ensureServerPush() {
  if (!Capacitor.isNativePlatform()) return false
  const link = await serverLink()
  if (!link) return false
  const vaultKey = dataKey()
  await enableServerBackground(link)
  const config = await serverConfig()
  if (!config.push || !config.pushReady || dataKey() !== vaultKey) return false
  await NativeServer.firebase(config.push)
  const { token } = await NativePush.token()
  if (dataKey() !== vaultKey) return false
  await serverPushRegister(token)
  const key = reminderPushKey(vaultKey)
  try { await NativePush.enable({ key: pushBase64(key) }) } finally { key.fill(0) }
  await setMeta(PAIRED, true)
  return true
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
  if (await serverLink()) {
    const key = reminderPushKey(dataKey())
    try {
      const result = await serverSendReminder(await encryptReminderPush(key, reminder))
      if (!result.ready || !result.delivered) return 'not-connected'
      if (reminder.ringAt) return 'accepted'
      return
    } finally { key.fill(0) }
  }
  if (!await sendToPairedPhone(reminder)) return 'not-connected'
  if (reminder.ringAt) return 'accepted'
}

export async function wakePhoneForDriveSync() {
  if (await serverLink()) return // your Ember server wakes the other devices itself
  if (Capacitor.isNativePlatform()) {
    const header = await getMeta<VaultHeader>('header')
    if (header) await NativePush.signalDrive({ vault: header.recovery.c })
    return
  }
  const key = dataKey()
  const binding = await getBinding(key)
  if (!binding || dataKey() !== key) return
  const signal = isAppsScriptRelay(binding.relay) ? undefined : relayPost(binding.relay, {
    action: 'drive-signal', route: binding.route, credential: binding.sender,
  })
  await Promise.allSettled([signal, sendToPairedPhone({ v: 2, updatedAt: Date.now() })])
}

function waitForReconnect(signal: AbortSignal, milliseconds: number) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function startDriveSignals(sync: () => Promise<boolean | undefined>) {
  const relay = defaultRelay
  if (Capacitor.isNativePlatform() || !relay || isAppsScriptRelay(relay)) return
  const stop = new AbortController()
  const run = async () => {
    const key = dataKey()
    let route: string | undefined
    let revision: number | undefined
    let refresh = false
    while (!stop.signal.aborted) {
      if (await serverLink().catch(() => undefined)) { await waitForReconnect(stop.signal, 15_000); continue }
      try {
        const binding = await getBinding(key, refresh)
        if (stop.signal.aborted || dataKey() !== key) return
        refresh = false
        if (!binding || trustedRelay(binding.relay) !== relay) throw new Error('No live Drive binding')
        if (route !== binding.route) { route = binding.route; revision = undefined }
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(32_000)])
        const started = Date.now()
        const update = await relayPost(relay, { action: 'drive-wait', route, sender: binding.sender, after: revision }, signal)
        if (stop.signal.aborted || dataKey() !== key) return
        if (update.revision === undefined || !Number.isSafeInteger(update.revision) || update.revision < 0) throw new Error('Invalid Drive signal')
        if (revision !== update.revision) {
          if (await sync()) revision = update.revision
          else await waitForReconnect(stop.signal, 5_000)
        } else if (Date.now() - started < 1_000) {
          await waitForReconnect(stop.signal, 1_000)
        }
      } catch (error) {
        refresh = error instanceof RelayError && error.code === 'unauthorized'
        await waitForReconnect(stop.signal, 15_000)
      }
    }
  }
  void run().catch(() => null)
  return () => stop.abort()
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
      if (!(error instanceof RelayError) || error.code !== 'unauthorized' || !(signedIn() || await hasBackgroundDrive())) throw error
      const updated = await getBinding(vaultKey, true)
      if (!updated || updated.route === binding.route) throw error
      await send(updated)
    }
    return true
  } finally { key.fill(0) }
}
