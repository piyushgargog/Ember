// Daily encrypted backup to the owner's Google Drive (hidden app folder), newest 30 kept.
// Used when sync runs through the owner's Ember server: the server syncs, Drive keeps dated copies.
// Each file is the same sealed bundle as "Export encrypted backup": useless without the user's keys.
import { STANDALONE } from '../lib/build'
import { useVault } from '../store/vault'
import { delMeta, getMeta, setMeta } from '../db/db'
import { gfetch } from './google'
import { makeBundle, restoreBackupText } from './backup'

const API = 'https://www.googleapis.com/drive/v3/files'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const PREFIX = 'ember-backup-'
export const DRIVE_KEEP = 30

export type DriveBackup = { id: string; name: string; day: string; size: number }

const localDay = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const backupName = (ms: number) => `${PREFIX}${localDay(ms)}.json`
const isBackupName = (name: string) => /^ember-backup-\d{4}-\d{2}-\d{2}\.json$/.test(name)

/** Drive backups exist only in builds that carry the owner's Google project. */
export const driveBackupAvailable = () => !STANDALONE

/** Newest first. */
export async function listDriveBackups(interactive = false): Promise<DriveBackup[]> {
  const out: DriveBackup[] = []
  let page = ''
  do {
    const q = encodeURIComponent(`name contains '${PREFIX}' and trashed = false`)
    const r = await (await gfetch(`${API}?spaces=appDataFolder&q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,size)${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, {}, interactive)).json()
    for (const f of r.files ?? []) if (isBackupName(f.name)) out.push({ id: f.id, name: f.name, day: f.name.slice(PREFIX.length, -5), size: Number(f.size ?? 0) })
    page = r.nextPageToken ?? ''
  } while (page)
  return out.sort((a, b) => b.day.localeCompare(a.day))
}

/** The backups beyond the newest `keep` days. */
export function driveBackupsToDelete(backups: DriveBackup[], keep = DRIVE_KEEP) {
  return [...backups].sort((a, b) => b.day.localeCompare(a.day)).slice(keep)
}

/**
 * Writes today's backup (replacing an earlier one from today), then removes the oldest beyond 30.
 * Without force it runs once a day. Background runs never show a Google prompt: no access, no backup.
 */
let queue: Promise<unknown> = Promise.resolve()
export function maybeDailyDriveBackup(force = false, now = Date.now(), interactive = false): Promise<boolean> {
  // One upload at a time: the daily run after unlock and the change uploads never race each other.
  const run = queue.then(() => writeDriveBackup(force, now, interactive))
  queue = run.catch(() => null)
  return run
}

async function writeDriveBackup(force: boolean, now: number, interactive: boolean) {
  if (!driveBackupAvailable()) return false
  const s = useVault.getState().settings
  if (!force && localDay(s.lastDriveBackup ?? 0) === localDay(now)) return false
  const existing = await listDriveBackups(interactive)
  const name = backupName(now)
  const signature = vaultSignature()
  const body = JSON.stringify(await makeBundle())
  const sameDay = existing.filter((b) => b.name === name)
  const today = sameDay[0]
  // Two files for one day (an upload interrupted mid-way): keep one.
  for (const extra of sameDay.slice(1)) await gfetch(`${API}/${extra.id}`, { method: 'DELETE' }, interactive).catch(() => null)
  if (today) {
    await gfetch(`${UPLOAD}/${today.id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }, interactive)
  } else {
    const boundary = 'emb' + Math.random().toString(36).slice(2)
    const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' })
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`
    await gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart }, interactive)
    existing.push({ id: '', name, day: localDay(now), size: body.length })
  }
  for (const old of driveBackupsToDelete(existing.filter((b) => b.name !== name || b === today || !b.id))) if (old.id) await gfetch(`${API}/${old.id}`, { method: 'DELETE' }, interactive).catch(() => null)
  await useVault.getState().updateSettings({ lastDriveBackup: now })
  await setMeta(SIGNATURE, signature)
  return true
}

/** Merges one Drive backup into this vault; returns the number of restored items. */
export async function restoreDriveBackup(id: string) {
  const text = await (await gfetch(`${API}/${id}?alt=media`, {}, true)).text()
  return restoreBackupText(text)
}

// ---------- Instant: every change reaches Drive about 20 s later ----------
const DIRTY = 'driveBackupDirty'
const SIGNATURE = 'driveBackupSignature'
/** Changes whenever a record is added, edited or removed: the newest edit time and the record count. */
export function vaultSignature(records = useVault.getState().records) {
  let newest = 0, count = 0
  for (const r of Object.values(records)) { count++; if (r.updatedAt > newest) newest = r.updatedAt }
  return `${count}:${newest}`
}
let running: Promise<void> | undefined
let again = false

async function backupChanges() {
  if (running) { again = true; return running }
  running = (async () => {
    do {
      again = false
      if (useVault.getState().status !== 'unlocked') return
      try { await maybeDailyDriveBackup(true); await delMeta(DIRTY) } catch { return } // stays marked; retried on the next change or unlock
    } while (again)
  })().finally(() => { running = undefined })
  return running
}

/**
 * While the vault is open, each change (made here or synced in from another device) updates today's Drive
 * backup about `delay` ms after the last edit, and at once when the app goes to the background.
 * A change that could not be uploaded (offline, app closed), or that arrived while Ember was closed, is sent on the next unlock.
 */
export function startInstantDriveBackup(delay = 20_000) {
  if (!driveBackupAvailable()) return () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => { clearTimeout(timer); timer = undefined; void backupChanges() }
  const stop = useVault.subscribe((state, prev) => {
    // Opening or locking the vault swaps the whole record set; only edits while open count.
    if (state.status !== 'unlocked' || prev.status !== 'unlocked' || state.records === prev.records) return
    void setMeta(DIRTY, true)
    clearTimeout(timer)
    timer = setTimeout(flush, delay)
  })
  const hidden = () => { if (document.visibilityState === 'hidden' && timer) flush() }
  document.addEventListener('visibilitychange', hidden)
  // Changes that arrived while Ember was closed are merged during unlock, before this watcher starts:
  // compare with what the last backup held, and send them now.
  // (Later edits are the subscription's job, so compare the vault as it was when the watcher started.)
  const atStart = vaultSignature()
  void Promise.all([getMeta<boolean>(DIRTY), getMeta<string>(SIGNATURE)]).then(([dirty, saved]) => {
    if (dirty || saved !== atStart) flush()
  })
  return () => { stop(); document.removeEventListener('visibilitychange', hidden); clearTimeout(timer) }
}
