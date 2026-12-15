// Automatic Drive sync while the vault is unlocked: upload after each save, pull on a timer,
// on Drive change notifications, on relay wake signals and when the app becomes visible or online.
import { Capacitor } from '@capacitor/core'
import { getMeta } from '../db/db'
import { onRecordSaved, useVault } from '../store/vault'
import { toast } from '../components/ui'
import { DriveVaultMismatchError, stageAndroidDriveChanges, syncDrive } from './drive'
import { createDriveChangePoller } from './driveChanges'
import { signedIn } from './google'
import { DriveReconnectError, hasBackgroundDrive } from './driveOAuth'
import { pushBrowserReminder, startDriveSignals } from './reminderPush'
import { serverLink, watchServer } from './server'
import { onServerPush } from './serverNative'
import { ensureServerPush } from './reminderPush'

/** Starts every sync trigger and returns a function that stops them. */
export function startDriveSync() {
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let warned = false
  let reconnectWarned = false
  const sync = async (afterCurrent = false, announceUpload = false) => {
    if (!navigator.onLine || useVault.getState().status !== 'unlocked') return
    const restoring = await getMeta<boolean>('syncAfterUnlock')
    const connected = !!useVault.getState().settings.googleEmail || restoring
    const server = !!(await serverLink())
    if (!server && !signedIn() && !(Capacitor.isNativePlatform() && connected) && !await hasBackgroundDrive()) {
      if (restoring && !warned) { warned = true; toast('Open Settings → Sync Drive to finish restoring your vault.', true) }
      return
    }
    try {
      const result = await syncDrive({ interactive: false, afterCurrent })
      warned = false
      if (announceUpload && result.pushed > 0) toast(server ? 'Encrypted changes synced' : 'Encrypted changes uploaded to Drive')
      return true
    } catch (error) {
      if (!warned && (restoring || error instanceof DriveVaultMismatchError || error instanceof DriveReconnectError)) {
        warned = true
        toast(error instanceof DriveReconnectError ? error.message : error instanceof DriveVaultMismatchError ? error.message + ' Open Settings → Sync Drive.' : 'Drive restore is pending. Open Settings → Sync Drive to retry.', true)
      }
    }
  }
  const unsubscribe = onRecordSaved((record) => {
    if (!Capacitor.isNativePlatform() && useVault.getState().settings.googleEmail && !signedIn()) {
      if (!reconnectWarned) void Promise.all([hasBackgroundDrive(), serverLink()]).then(([connected, server]) => {
        if (!connected && !server) toast('Saved here. Open Settings → Sync Drive to reconnect Google.', true)
      }).catch(() => null)
      reconnectWarned = true
    } else reconnectWarned = false
    void pushBrowserReminder(record).then((result) => {
      if (result === 'accepted') toast('Encrypted phone reminder accepted by Firebase')
    }).catch(() => toast('Phone reminder delivery could not be confirmed. Drive sync will still run.', true))
    if (!Capacitor.isNativePlatform()) {
      void sync(true, true)
      return
    }
    const staged = stageAndroidDriveChanges().catch(() => null)
    return staged.then(() => {
      clearTimeout(saveTimer)
      if (useVault.getState().status === 'unlocked') saveTimer = setTimeout(sync, 1500)
    })
  })
  const timer = setInterval(sync, 30_000)
  // Your Ember server: another device's change arrives in about a second (WebSocket on the web, long-poll in the
  // open phone app, Firebase when the phone app is in the background).
  const live = () => document.visibilityState === 'visible' && useVault.getState().status === 'unlocked'
  const stopServerLive = watchServer(() => { void sync(true) }, live)
  const stopServerPush = onServerPush(() => { void sync(true) })
  void ensureServerPush().catch((error: unknown) => console.warn('Phone alerts are not set up yet', error))
  const pollDriveChanges = createDriveChangePoller(() => sync(true))
  const stopDriveSignals = startDriveSignals(() => sync(true))
  const changeTimer = Capacitor.isNativePlatform() ? undefined : setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && useVault.getState().status === 'unlocked') {
      void serverLink().then((server) => { if (!server) void pollDriveChanges() })
    }
  }, 5_000)
  const syncOnAvailability = () => { void sync() }
  document.addEventListener('visibilitychange', syncOnAvailability)
  window.addEventListener('online', syncOnAvailability)
  void stageAndroidDriveChanges().catch(() => null).then(syncOnAvailability)
  return () => {
    unsubscribe()
    stopServerLive()
    stopServerPush()
    stopDriveSignals?.()
    clearTimeout(saveTimer)
    clearInterval(timer)
    clearInterval(changeTimer)
    document.removeEventListener('visibilitychange', syncOnAvailability)
    window.removeEventListener('online', syncOnAvailability)
  }
}
