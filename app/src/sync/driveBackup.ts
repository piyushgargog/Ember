// Daily encrypted backup to the owner's Google Drive (hidden app folder), newest 30 kept.
// Used when sync runs through the owner's Ember server: the server syncs, Drive keeps dated copies.
// Each file is the same sealed bundle as "Export encrypted backup": useless without the user's keys.
import { STANDALONE } from '../lib/build'
import { useVault } from '../store/vault'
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
export async function maybeDailyDriveBackup(force = false, now = Date.now(), interactive = false) {
  if (!driveBackupAvailable()) return false
  const s = useVault.getState().settings
  if (!force && localDay(s.lastDriveBackup ?? 0) === localDay(now)) return false
  const existing = await listDriveBackups(interactive)
  const name = backupName(now)
  const body = JSON.stringify(await makeBundle())
  const today = existing.find((b) => b.name === name)
  if (today) {
    await gfetch(`${UPLOAD}/${today.id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }, interactive)
  } else {
    const boundary = 'emb' + Math.random().toString(36).slice(2)
    const meta = JSON.stringify({ name, parents: ['appDataFolder'], mimeType: 'application/json' })
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`
    await gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart }, interactive)
    existing.push({ id: '', name, day: localDay(now), size: body.length })
  }
  for (const old of driveBackupsToDelete(existing)) if (old.id) await gfetch(`${API}/${old.id}`, { method: 'DELETE' }, interactive).catch(() => null)
  await useVault.getState().updateSettings({ lastDriveBackup: now })
  return true
}

/** Merges one Drive backup into this vault; returns the number of restored items. */
export async function restoreDriveBackup(id: string) {
  const text = await (await gfetch(`${API}/${id}?alt=media`, {}, true)).text()
  return restoreBackupText(text)
}
