// Encrypted backup bundle: vault header + encrypted rows. Already ciphertext, so it can
// be stored anywhere (Drive, pendrive, Windows PC) without leaking anything.
import { db, delMeta, deviceId, getMeta, setMeta, compareVV, mergeVV, type EncRow, type EncFile } from '../db/db'
import { b64, unb64, open, openJSON, utf8, type Box, type VaultHeader } from '../crypto/core'
import { authTag, equalBytes, hash, hex } from '../crypto/rust'
import type { AnyRecord } from '../types'
import { dataKey, useVault } from '../store/vault'

interface BackupData {
  exportedAt: number
  header: VaultHeader
  settings?: Box
  records: EncRow[]
  files: EncFile[]
}
export type Bundle = (BackupData & { format: 'tracker-backup-v1' }) | (BackupData & { format: 'ember-backup-v2'; auth: string })

function backupTag(data: BackupData, key: Uint8Array) {
  const { exportedAt, header, settings, records, files } = data
  const subkey = hash(32, 'ember/backup/v2', key)
  try { return authTag(subkey, utf8(JSON.stringify({ exportedAt, header, settings, records, files }))) }
  finally { subkey.fill(0) }
}

export async function makeBundle(): Promise<Bundle> {
  const key = dataKey()
  const data = {
    exportedAt: Date.now(),
    header: (await getMeta<VaultHeader>('header'))!, settings: await getMeta<Box>('settings'),
    records: await db.records.toArray(), files: await db.files.toArray(),
  }
  if (key !== dataKey()) throw new Error('Vault session changed')
  return { ...data, format: 'ember-backup-v2', auth: b64(backupTag(data, key)) }
}

/**
 * Merge encrypted rows from another device / a backup into the local DB, using per-record
 * version vectors. If both sides edited the same record independently, the newer edit wins
 * and the other one is returned as a "loser" so the caller can keep it as a conflict copy.
 */
export async function mergeRows(rows: EncRow[], files: EncFile[]): Promise<{ changed: number; losers: EncRow[] }> {
  let changed = 0
  const losers: EncRow[] = []
  const unlocked = useVault.getState().status === 'unlocked'
  const plain = (r: EncRow) => { try { return JSON.stringify(openJSON(dataKey(), r.box, 'rec/' + r.id)) } catch { return null } }
  await db.transaction('rw', db.records, db.files, async () => {
    for (const r of rows) {
      const cur = await db.records.get(r.id)
      if (!cur) { await db.records.put(r); changed++; continue }
      let cmp = compareVV(r.vv, cur.vv)
      if (!r.vv && !cur.vv) cmp = r.updatedAt > cur.updatedAt ? 'newer' : r.updatedAt < cur.updatedAt ? 'older' : 'same'
      if (cmp === 'newer') { await db.records.put(r); changed++; continue }
      if (cmp !== 'concurrent') continue
      // Edited independently on two devices. Same winner on every device: newer time, then vv as a tie-break.
      const vv = mergeVV(r.vv, cur.vv)
      const incomingWins = r.updatedAt !== cur.updatedAt ? r.updatedAt > cur.updatedAt : JSON.stringify(r.vv) > JSON.stringify(cur.vv)
      const [win, lose] = incomingWins ? [r, cur] : [cur, r]
      await db.records.put({ ...win, vv }); changed++
      if (!unlocked || plain(win) !== plain(lose)) losers.push(lose)
    }
    for (const f of files) if (!(await db.files.get(f.id))) { await db.files.put(f); changed++ }
  })
  return { changed, losers }
}

/** Keep the losing side of a conflict as its own record ("Conflict copy — …"). Same id on every device, so copies don't multiply. */
export async function keepConflictCopies(losers: EncRow[]) {
  const v = useVault.getState()
  if (v.status !== 'unlocked') return 0
  let n = 0
  for (const row of losers) {
    try {
      const r = openJSON<AnyRecord & { title?: string; name?: string; purged?: boolean }>(dataKey(), row.box, 'rec/' + row.id)
      if (r.purged) continue
      const id = hex(hash(12, 'conflict/' + row.id + '/' + JSON.stringify(row.vv ?? {}) + '/' + row.updatedAt))
      if (v.records[id]) continue
      const copy = { ...r, id, calEventId: undefined } as AnyRecord & { title?: string; name?: string }
      if (typeof copy.title === 'string') copy.title = 'Conflict copy — ' + copy.title
      else if (typeof copy.name === 'string') copy.name = 'Conflict copy — ' + copy.name
      await v.save(copy as AnyRecord, { silent: true })
      n++
    } catch (e) { console.warn('conflict copy failed', e) }
  }
  return n
}

/** Merge a whole backup bundle (manual export / Windows backup / restore). */
export async function mergeBundle(b: Bundle) {
  if (!b || (b.format !== 'tracker-backup-v1' && b.format !== 'ember-backup-v2')
    || !Array.isArray(b.records) || !Array.isArray(b.files)) throw new Error('Not an Ember backup file')
  // A file carrying a v2 integrity tag can never take the unauthenticated legacy path.
  if (b.format === 'tracker-backup-v1' && 'auth' in b) throw new Error('Backup integrity check failed. No vault data was changed.')
  const local = await getMeta<VaultHeader>('header')
  if (!local || local.recovery.c !== b.header?.recovery?.c) {
    throw new Error('This backup belongs to a different Ember vault. Restore it in a fresh Ember profile.')
  }
  const key = dataKey()
  if (b.format === 'tracker-backup-v1') {
    // Legacy containers authenticate each ciphertext, but their merge metadata can be edited.
    // Only recover missing entries and take timestamps from the authenticated record itself.
    const me = await deviceId()
    if (key !== dataKey()) throw new Error('Vault session changed')
    const rows = b.records.map(({ id, box }) => {
      const record = openJSON<{ id: string; updatedAt: number; purged?: boolean }>(key, box, 'rec/' + id)
      if (record.id !== id || !Number.isFinite(record.updatedAt)) throw new Error('Invalid encrypted backup record')
      return { id, box, updatedAt: record.updatedAt, vv: { [me]: 1 } }
    })
    const files = b.files.map(({ id, box }) => {
      open(key, box, 'file/' + id).fill(0)
      return { id, box, updatedAt: Date.now() }
    })
    return db.transaction('rw', db.records, db.files, async () => {
      let added = 0
      for (const row of rows) if (!(await db.records.get(row.id))) { await db.records.add(row); added++ }
      for (const file of files) if (!(await db.files.get(file.id))) { await db.files.add(file); added++ }
      if (key !== dataKey()) throw new Error('Vault session changed')
      return added
    })
  }
  try {
    if (!equalBytes(backupTag(b, key), unb64(b.auth))) throw new Error()
  } catch { throw new Error('Backup integrity check failed. No vault data was changed.') }
  const { changed, losers } = await mergeRows(b.records, b.files)
  await mergeHeader(b.header)
  if (b.settings && !(await getMeta('settings'))) await setMeta('settings', b.settings)
  if (losers.length) { await reloadIfUnlocked(); await keepConflictCopies(losers) }
  return changed
}

const wrapCreatedAt = (h: VaultHeader) => h.passkeys.length ? Math.min(...h.passkeys.map((key) => key.addedAt)) : h.createdAt
/** Which of two copies of the same vault's header is current: a higher recovery count wins; clocks only break ties. */
export function headerIsNewer(remote: VaultHeader, local: VaultHeader) {
  const r = remote.epoch ?? 0, l = local.epoch ?? 0
  return r !== l ? r > l : wrapCreatedAt(remote) >= wrapCreatedAt(local)
}

/** Only call with a header that is already authenticated (Drive tag, sealed batch or backup HMAC). */
export async function mergeHeader(h: VaultHeader, take = false) {
  const local = await getMeta<VaultHeader>('header')
  if (!local || take) { await setMeta('header', h); return }
  // A recovery on another device: adopt it, so this device can never push the old factors back.
  if (h.recovery.c === local.recovery.c && h.salt !== local.salt && (h.epoch ?? 0) > (local.epoch ?? 0)) { await setMeta('header', h); return }
  // another device added a passkey: merge passkey list (same data key, same salt)
  if (h.salt === local.salt && h.passkeys.some((p) => !local.passkeys.find((q) => q.credId === p.credId))) {
    await setMeta('header', { ...local, passkeys: [...local.passkeys, ...h.passkeys.filter((p) => !local.passkeys.find((q) => q.credId === p.credId))] })
  }
}

export async function reloadIfUnlocked() {
  const v = useVault.getState()
  if (v.status !== 'unlocked') return
  await v.openWith(dataKey())
}

export async function downloadBackup() {
  const blob = new Blob([JSON.stringify(await makeBundle())], { type: 'application/json' })
  const name = `ember-backup-${new Date().toISOString().slice(0, 10)}.json`
  const { saveOrShare } = await import('../lib/files')
  await saveOrShare(blob, name, 'Ember backup (encrypted)')
  await useVault.getState().updateSettings({ lastExport: Date.now() })
}

/** True when no backup has left this device for 30 days and the vault holds something worth keeping. */
export function backupOverdue(recordCount: number, now = Date.now()) {
  const s = useVault.getState().settings
  const last = Math.max(s.lastExport ?? 0, s.lastBackup ?? 0)
  return recordCount >= 5 && now - last > 30 * 864e5 && now - (s.backupNudgeSnoozed ?? 0) > 7 * 864e5
}

const PENDING_RESTORE = 'pendingBackupRestore'
const isBundle = (b: Bundle) => !!b && (b.format === 'tracker-backup-v1' || b.format === 'ember-backup-v2')
  && Array.isArray(b.records) && Array.isArray(b.files) && !!b.header?.recovery?.c

/**
 * Restore on a fresh device. Its records can only be checked with the vault key, which nobody has
 * until unlock: keep the file's header so the unlock screen can open it, and merge the records
 * after unlock through the normal authenticated path (applyPendingRestore).
 */
export async function stageBackupForRestore(file: File) {
  const b = JSON.parse(await file.text()) as Bundle
  if (!isBundle(b)) throw new Error('Not an Ember backup file')
  if (await getMeta('header')) return importBackupFile(file)
  await setMeta(PENDING_RESTORE, b)
  await setMeta('header', b.header)
  return 0
}

export const hasPendingRestore = async () => !!(await getMeta(PENDING_RESTORE))

/**
 * A staged backup's header is not authenticated until unlock. If the file was damaged or not the user's,
 * nothing can open it: let them drop it and start again. Refuses once any record exists on this device.
 */
export async function cancelPendingRestore() {
  if (!(await getMeta(PENDING_RESTORE))) return false
  if ((await db.records.count()) > 0) throw new Error('This device already holds vault data. The restore was not cancelled.')
  await delMeta(PENDING_RESTORE)
  await delMeta('header')
  await useVault.getState().init()
  return true
}

/** Merges a backup staged by stageBackupForRestore; returns the number of restored items. */
export async function applyPendingRestore() {
  const b = await getMeta<Bundle>(PENDING_RESTORE)
  if (!b) return null
  try { const n = await mergeBundle(b); await reloadIfUnlocked(); return n }
  finally { await delMeta(PENDING_RESTORE) }
}

export async function importBackupFile(file: File) {
  return restoreBackupText(await file.text())
}

/** Merges a backup file's text into the open vault; returns the number of restored items. */
export async function restoreBackupText(text: string) {
  const b = JSON.parse(text) as Bundle
  if (!isBundle(b)) throw new Error('Not an Ember backup file')
  const n = await mergeBundle(b)
  await reloadIfUnlocked()
  return n
}

// ---------- Daily backup on the phone: Documents/Ember, newest 7 kept ----------
const PHONE_DIR = 'Ember'
const PHONE_KEEP = 7
const localDay = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

/** Names of older phone backups to delete so only the newest `keep` remain. */
export function phoneBackupsToDelete(names: string[], keep = PHONE_KEEP) {
  const ours = names.filter((n) => /^ember-backup-\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort()
  return ours.slice(0, Math.max(0, ours.length - keep))
}

/**
 * Called after unlock on Android: once a day, write the same encrypted file that "Export" makes. It stays in
 * Documents/Ember even if the app is removed or its data cleared, and is useless without the user's keys.
 */
export async function maybeDailyPhoneBackup(force = false, now = Date.now()) {
  const { Capacitor } = await import('@capacitor/core')
  if (!Capacitor.isNativePlatform()) return false
  const s = useVault.getState().settings
  if (!force && (s.phoneBackup === false || localDay(s.lastPhoneBackup ?? 0) === localDay(now))) return false
  if (Object.keys(useVault.getState().records).length === 0) return false
  const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem')
  await Filesystem.writeFile({ path: `${PHONE_DIR}/ember-backup-${localDay(now)}.json`, data: JSON.stringify(await makeBundle()), directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true })
  const { files } = await Filesystem.readdir({ path: PHONE_DIR, directory: Directory.Documents })
  for (const name of phoneBackupsToDelete(files.map((f) => f.name))) await Filesystem.deleteFile({ path: `${PHONE_DIR}/${name}`, directory: Directory.Documents }).catch(() => null)
  await useVault.getState().updateSettings({ lastPhoneBackup: now })
  return true
}

// ---------- Weekly auto-backup to a folder on the Windows PC (File System Access API) ----------
type DirHandle = FileSystemDirectoryHandle & { requestPermission?: (o: { mode: string }) => Promise<string>; queryPermission?: (o: { mode: string }) => Promise<string> }
export const folderBackupSupported = () => typeof window !== 'undefined' && 'showDirectoryPicker' in window

export async function chooseBackupFolder() {
  const h = await (window as unknown as { showDirectoryPicker: (o: unknown) => Promise<DirHandle> }).showDirectoryPicker({ mode: 'readwrite' })
  await setMeta('backupDir', h)
  await writeFolderBackup(h)
  return h.name
}

async function writeFolderBackup(h: DirHandle) {
  const name = `ember-backup-${new Date().toISOString().slice(0, 10)}.json`
  const fh = await h.getFileHandle(name, { create: true })
  const w = await fh.createWritable()
  await w.write(JSON.stringify(await makeBundle()))
  await w.close()
  // keep the newest 8 weekly backups
  const names: string[] = []
  for await (const [n] of (h as unknown as { entries: () => AsyncIterable<[string, unknown]> }).entries()) if (/^(ember|tracker)-backup-.*\.json$/.test(n)) names.push(n)
  for (const n of names.sort().slice(0, Math.max(0, names.length - 8))) await h.removeEntry(n)
  await useVault.getState().updateSettings({ lastBackup: Date.now() })
}

/** Called after unlock: if a folder is set and last backup is >7 days old, write a new one. */
export async function maybeWeeklyBackup() {
  if (!folderBackupSupported()) return
  const h = await getMeta<DirHandle>('backupDir')
  if (!h) return
  const last = useVault.getState().settings.lastBackup ?? 0
  if (Date.now() - last < 7 * 864e5) return
  const perm = await h.queryPermission?.({ mode: 'readwrite' })
  if (perm !== 'granted') return // needs a click: Settings → "Backup now"
  await writeFolderBackup(h)
}
export async function backupNowToFolder() {
  const h = await getMeta<DirHandle>('backupDir')
  if (!h) return chooseBackupFolder()
  if ((await h.requestPermission?.({ mode: 'readwrite' })) !== 'granted') throw new Error('Folder permission denied')
  await writeFolderBackup(h)
  return h.name
}
