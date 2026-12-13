// Encrypted backup bundle: vault header + encrypted rows. Already ciphertext, so it can
// be stored anywhere (Drive, pendrive, Windows PC) without leaking anything.
import { db, getMeta, setMeta, compareVV, mergeVV, type EncRow, type EncFile } from '../db/db'
import { S, openJSON, type Box, type VaultHeader } from '../crypto/core'
import type { AnyRecord } from '../types'
import { dataKey, useVault } from '../store/vault'

export interface Bundle {
  format: 'tracker-backup-v1'
  exportedAt: number
  header: VaultHeader
  settings?: Box
  records: EncRow[]
  files: EncFile[]
}

export async function makeBundle(): Promise<Bundle> {
  return {
    format: 'tracker-backup-v1', exportedAt: Date.now(),
    header: (await getMeta<VaultHeader>('header'))!, settings: await getMeta<Box>('settings'),
    records: await db.records.toArray(), files: await db.files.toArray(),
  }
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
      const id = S().to_hex(S().crypto_generichash(12, S().from_string('conflict/' + row.id + '/' + JSON.stringify(row.vv ?? {}) + '/' + row.updatedAt), null))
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
export async function mergeBundle(b: Bundle, opts: { takeHeader?: boolean } = {}) {
  if (b.format !== 'tracker-backup-v1') throw new Error('Not an Ember backup file')
  const local = await getMeta<VaultHeader>('header')
  if (!b.header?.recovery?.c || (local && local.recovery.c !== b.header.recovery.c)) {
    throw new Error('This backup belongs to a different Ember vault. Restore it in a fresh Ember profile.')
  }
  const { changed, losers } = await mergeRows(b.records, b.files)
  await mergeHeader(b.header, opts.takeHeader)
  if (b.settings && !(await getMeta('settings'))) await setMeta('settings', b.settings)
  if (losers.length) { await reloadIfUnlocked(); await keepConflictCopies(losers) }
  return changed
}

export async function mergeHeader(h: VaultHeader, take = false) {
  const local = await getMeta<VaultHeader>('header')
  if (!local || take) { await setMeta('header', h); return }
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
}

export async function importBackupFile(file: File) {
  const b = JSON.parse(await file.text()) as Bundle
  const n = await mergeBundle(b)
  await reloadIfUnlocked()
  return n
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
