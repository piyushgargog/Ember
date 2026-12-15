// Google Drive sync via the hidden appDataFolder (the app can't see the rest of the Drive).
//
// Each device writes:
//  - append-only CHANGE BATCHES: only the records it changed since its last push (+ new attachments)
//  - a periodic full SNAPSHOT, after which its older batches are deleted (compaction)
// Every file is sealed again as a whole with the data key, padded to 64 KB steps and given a
// random name, so Google sees neither record ids, counts, dates nor which device wrote it.
// Records carry version vectors; independent edits on two devices keep both versions.
import { Capacitor } from '@capacitor/core'
import { rand, sealJSON, openJSON, type Box, type VaultHeader } from '../crypto/core'
import { authTag, equalBytes, hash, hex, openDriveBatch, sealDriveBatch, unb64, utf8, b64 } from '../crypto/rust'
import { db, delMeta, deviceId, getMeta, setMeta, type EncFile, type EncRow } from '../db/db'
import { dataKey, useVault } from '../store/vault'
import { androidDriveOutbox, cachedBackgroundDriveFile, enableBackgroundDrive, getToken, gfetch, signedInEmail } from './google'
import { headerIsNewer, keepConflictCopies, mergeHeader, mergeRows, reloadIfUnlocked } from './backup'
import type { PushBinding } from './pushCrypto'
import { serverFiles, serverLink } from './server'
import { cachedServerFile, enableServerBackground, serverOutbox } from './serverNative'

const API = 'https://www.googleapis.com/drive/v3/files'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const SNAPSHOT_AFTER_BATCHES = 20
const SNAPSHOT_EVERY = 7 * 864e5
const HEADER = 'ember-vault.json'
const LEGACY_HEADER = 'header.json'
const PUSH_AD = 'ember/drive/reminder-push/v1'
const HEADER_AD = 'ember/drive/header/v1'

interface Payload { kind: 'batch' | 'snapshot'; device: string; seq: number; at: number; rows: EncRow[]; files: EncFile[]; header: VaultHeader }
/** Local bookkeeping (plain meta: only Drive file ids and counters, no content). */
interface Mine { snapId?: string; snapAt?: number; batchIds: string[]; seq: number; pushed: Record<string, number>; filesPushedAt: number }
type PendingBatch = { id: string; name: string; ciphertext: string; account: string; vault: string; mine: Mine; count: number }
const PENDING_BATCH = 'drivePendingBatch'
const ANDROID_OUTBOX = 'driveAndroidOutbox'
const ANDROID_BATCH_LIMIT = 8 * 1024 * 1024
type AndroidBatch = {
  account: string; vault: string; name: string; body: string; seq: number; count: number
  pushed: Record<string, number>; filesThrough: number; staged?: boolean
}

type DriveFile = { id: string; name: string; modifiedTime: string; headRevisionId?: string }
// The same sync runs against Google Drive's app folder or against your own Ember server (sync/server.ts).
const onServer = async () => !!(await serverLink())
/** Who the pending uploads belong to: the Google account, or the Ember server address. */
async function account() { const link = await serverLink(); return link ? link.url : signedInEmail() }
/** Where sealed changes wait while the app is closed: the Drive worker or the Ember server worker on Android. */
async function outboxQueue() { return await onServer() ? serverOutbox : androidDriveOutbox }
async function connect(interactive = true) { if (!await onServer()) await getToken(interactive) }
async function newId() {
  if (await onServer()) return serverFiles.newId()
  const { ids } = await (await gfetch(`${API}/generateIds?count=1&space=appDataFolder`, {}, false)).json() as { ids?: string[] }
  return ids?.[0]
}
async function list(): Promise<DriveFile[]> {
  if (await onServer()) return serverFiles.list()
  const out: DriveFile[] = []
  let page = ''
  do {
    const r = await (await gfetch(`${API}?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime,headRevisionId)${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, {}, false)).json()
    out.push(...(r.files ?? [])); page = r.nextPageToken ?? ''
  } while (page)
  return out
}
async function download(id: string) { if (await onServer()) return serverFiles.download(id); return (await gfetch(`${API}/${id}?alt=media`, {}, false)).text() }
async function remove(id: string) { if (await onServer()) return serverFiles.remove(id); await gfetch(`${API}/${id}`, { method: 'DELETE' }, false).catch(() => null) }
async function upload(name: string, body: string, existingId?: string, createId?: string): Promise<string> {
  if (await onServer()) return serverFiles.upload(name, body, existingId, createId)
  if (existingId) {
    await gfetch(`${UPLOAD}/${existingId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body }, false)
    return existingId
  }
  const boundary = 'emb' + Math.random().toString(36).slice(2)
  const meta = JSON.stringify({ id: createId, name, parents: ['appDataFolder'] })
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${body}\r\n--${boundary}--`
  const r = await gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart }, false)
  return (await r.json()).id
}

const seal = (p: Payload) => sealDriveBatch(dataKey(), p)
const randomName = () => hex(rand(16)) + '.bin'

async function loadMine(): Promise<Mine> {
  return (await getMeta<Mine>('driveMine')) ?? { batchIds: [], seq: 0, pushed: {}, filesPushedAt: 0 }
}

async function loadAndroidOutbox() { return await getMeta<AndroidBatch[]>(ANDROID_OUTBOX) ?? [] }

function coverAndroidBatch(mine: Mine, batch: AndroidBatch) {
  mine.seq = Math.max(mine.seq, batch.seq)
  mine.filesPushedAt = Math.max(mine.filesPushedAt, batch.filesThrough)
  for (const [id, version] of Object.entries(batch.pushed)) mine.pushed[id] = Math.max(mine.pushed[id] ?? 0, version)
}

/** Seal pending changes while the vault is open. The OS can deliver them after lock. */
export async function stageAndroidDriveChanges() {
  if (!Capacitor.isNativePlatform()) return
  const owner = async () => (await serverLink())?.url ?? useVault.getState().settings.googleEmail
  const stage = async () => {
    const state = useVault.getState()
    const account = await owner()
    const queue = await outboxQueue()
    if (state.status !== 'unlocked' || !account || await getMeta(PENDING_BATCH)) return
    const [header, mine, outbox, me] = await Promise.all([getMeta<VaultHeader>('header'), loadMine(), loadAndroidOutbox(), deviceId()])
    if (!header || !mine.snapId || outbox.length >= 32) return
    const vault = header.recovery.c
    for (const outstanding of outbox) if (outstanding.account === account && outstanding.vault === vault) {
      // An interrupted handoff can be replayed by name with no new Drive file.
      if (!outstanding.staged) {
        if (!(await queue.stage(outstanding)).staged) return
        outstanding.staged = true
        await setMeta(ANDROID_OUTBOX, outbox)
      }
      coverAndroidBatch(mine, outstanding)
    }
    const now = Date.now()
    const [allRows, files] = await Promise.all([
      db.records.toArray(), db.files.where('updatedAt').between(mine.filesPushedAt, now, true, false).toArray(),
    ])
    const rows = allRows.filter((row) => (row.vv?.[me] ?? 0) > (mine.pushed[row.id] ?? 0))
    if ((!rows.length && !files.length) || await owner() !== account) return
    const seq = mine.seq + 1
    const body = seal({ kind: 'batch', device: me, seq, at: now, rows, files, header })
    if (body.length > ANDROID_BATCH_LIMIT) return
    const batch: AndroidBatch = { account, vault, name: randomName(), body, seq, count: rows.length,
      pushed: Object.fromEntries(rows.map((row) => [row.id, row.vv?.[me] ?? 0])), filesThrough: now }
    await setMeta(ANDROID_OUTBOX, [...outbox, batch])
    if ((await queue.stage(batch)).staged) {
      batch.staged = true
      await setMeta(ANDROID_OUTBOX, [...outbox, batch])
    } else await setMeta(ANDROID_OUTBOX, outbox)
  }
  if (globalThis.navigator?.locks) {
    await navigator.locks.request('ember-drive-sync', { ifAvailable: true }, (lock) => {
      if (lock) return stage()
      // Saving locally must never wait on an in-flight network sync.
      void navigator.locks.request('ember-drive-sync', stage).catch(() => null)
    })
  } else {
    if (running) { void running.catch(() => null).then(stage).catch(() => null); return }
    await stage()
  }
}

async function finishAndroidUploads(mine: Mine, account: string | undefined, vault: string, remoteFiles: Set<string>) {
  if (!Capacitor.isNativePlatform() || !account) return { pushed: 0, pending: false }
  const queue = await outboxQueue()
  const outboxBatches = await loadAndroidOutbox()
  const remaining: AndroidBatch[] = []
  const received: { name: string; id: string; count: number }[] = []
  for (const batch of outboxBatches) {
    if (batch.account !== account || batch.vault !== vault) { remaining.push(batch); continue }
    const { id } = await queue.receipt(account, batch.name)
    if (!id || !remoteFiles.has(id)) {
      // Drive listing may lag behind a successful background create.
      if (!id && !batch.staged) await queue.stage(batch)
      remaining.push(batch)
      continue
    }
    coverAndroidBatch(mine, batch)
    if (!mine.batchIds.includes(id)) mine.batchIds.push(id)
    received.push({ name: batch.name, id, count: batch.count })
  }
  if (received.length) {
    await db.transaction('rw', db.meta, async () => {
      await setMeta('driveMine', mine)
      await setMeta(ANDROID_OUTBOX, remaining)
    })
    for (const { name, id } of received) void queue.acknowledge(account, name, id).catch(() => null)
  }
  return {
    pushed: received.reduce((count, batch) => count + batch.count, 0),
    pending: remaining.some((batch) => batch.account === account && batch.vault === vault),
  }
}

async function finishBatch(batch: PendingBatch, publishing = false) {
  if (batch.account !== await account()) throw new Error(await onServer() ? 'These pending changes belong to another sync place. Connect it again.' : 'Reconnect the Google account for your pending changes.')
  let verified = false
  try {
    if (await upload(batch.name, batch.ciphertext, undefined, batch.id) !== batch.id) throw new Error('Drive returned an unexpected file ID.')
  } catch (error) {
    // If the response was lost, Drive may already have the ciphertext under this ID.
    if (await download(batch.id).catch(() => undefined) !== batch.ciphertext) throw error
    verified = true
  }
  if (publishing) {
    if (!verified && await download(batch.id) !== batch.ciphertext) throw new Error('Drive could not verify the uploaded snapshot.')
    return
  }
  await db.transaction('rw', db.meta, async () => {
    await setMeta('driveMine', batch.mine)
    await delMeta(PENDING_BATCH)
  })
}

async function pushFile() {
  const name = 'ember-push-' + hex(hash(16, PUSH_AD, dataKey())) + '.json'
  const files = await list()
  return { name, files, current: files.find((file) => file.name === name) }
}

export async function readReminderPushBinding(): Promise<PushBinding | undefined> {
  await connect(false)
  const { current } = await pushFile()
  if (!current) return
  const payload = await download(current.id)
  return openJSON<PushBinding>(dataKey(), JSON.parse(payload) as Box, PUSH_AD)
}

export async function writeReminderPushBinding(binding?: PushBinding) {
  await connect()
  const { current, name, files } = await pushFile()
  const local = await getMeta<VaultHeader>('header')
  const remote = await readHeader(files)
  if (!local || !remote || remote.header.recovery.c !== local.recovery.c) throw new Error('Sync the current vault to Drive before pairing background reminders.')
  if (!binding) {
    if (current) await remove(current.id)
    return
  }
  await upload(name, JSON.stringify(sealJSON(dataKey(), binding, PUSH_AD)), current?.id)
}

export class DriveVaultMismatchError extends Error {
  constructor() {
    super('Drive contains a different Ember vault. Sync paused.')
  }
}

/** The Drive copy of the header is plaintext JSON. A tag keyed by the data key lets
 *  unlocked devices reject a header that was edited outside Ember. */
const withoutTag = (header: VaultHeader) => {
  const { auth, ...rest } = header as VaultHeader & { auth?: unknown }
  void auth
  return rest as VaultHeader
}
function headerTag(header: VaultHeader, key: Uint8Array) {
  const subkey = hash(32, HEADER_AD, key)
  try { return authTag(subkey, utf8(JSON.stringify(withoutTag(header)))) } finally { subkey.fill(0) }
}
function headerAuthentic(header: VaultHeader, auth: string | undefined, key: Uint8Array) {
  if (!auth) return false
  try { return equalBytes(unb64(auth), headerTag(header, key)) } catch { return false }
}
const authenticatedHeader = (header: VaultHeader, key: Uint8Array) =>
  JSON.stringify({ ...withoutTag(header), auth: b64(headerTag(header, key)) })

async function readHeader(files: DriveFile[]) {
  // Older installations continue to update header.json. Once migrated, only the
  // new header determines which vault new devices restore.
  const name = files.some((f) => f.name === HEADER) ? HEADER : LEGACY_HEADER
  const headers = files.filter((f) => f.name === name).sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime))
  let active: { file: DriveFile; header: VaultHeader; auth?: string } | undefined
  for (const file of headers) {
    const { auth, ...header } = JSON.parse(await download(file.id)) as VaultHeader & { auth?: unknown }
    if (header?.v !== 1 || typeof header.recovery?.c !== 'string' || !header.recovery.c || !Array.isArray(header.passkeys)) {
      throw new Error('The Ember vault header in Drive could not be read.')
    }
    if (active && active.header.recovery.c !== header.recovery.c) throw new DriveVaultMismatchError()
    active ??= { file, header, auth: typeof auth === 'string' ? auth : undefined }
  }
  return active
}


interface SyncResult { pulled: number; pushed: number; conflicts: number; unreadable: number; pending: boolean }
let running: Promise<SyncResult> | undefined

/** Two-way sync: apply other devices' new files, then push our own changes. */
export async function syncDrive(options: { interactive?: boolean; publishPhoneVault?: boolean; afterCurrent?: boolean } = {}): Promise<SyncResult> {
  if (running && (options.publishPhoneVault || options.afterCurrent)) await running.catch(() => null)
  const perform = () => performSync(options)
  running ??= (globalThis.navigator?.locks ? navigator.locks.request('ember-drive-sync', perform) : perform()).finally(() => { running = undefined })
  return running
}

export async function syncPasskeyRegistration(credentialId: string): Promise<boolean> {
  // If an older sync was already running, its header may predate the new passkey.
  if (running) await running.catch(() => null)
  const local = await getMeta<VaultHeader>('header')
  const entry = local?.passkeys.find((candidate) => candidate.credId === credentialId)
  if (!local || !entry) return false
  await syncDrive({ interactive: false })
  const remote = await readHeader(await list())
  return remote?.header.recovery.c === local.recovery.c && remote.header.passkeys.some((candidate) =>
    candidate.credId === entry.credId && candidate.wrapped.c === entry.wrapped.c)
}

async function performSync({ interactive = true, publishPhoneVault = false }: { interactive?: boolean; publishPhoneVault?: boolean }): Promise<SyncResult> {
  dataKey()
  const localHeader = await getMeta<VaultHeader>('header')
  if (!localHeader) throw new Error('Open your Ember vault before syncing.')
  await connect(interactive)
  const me = await deviceId()
  let mine = await loadMine()
  const seen = (await getMeta<Record<string, string>>('driveSeen')) ?? {}
  const unreadable = (await getMeta<Record<string, string>>('driveUnreadable')) ?? {}
  let files = await list()
  const remote = await readHeader(files)
  const replacing = remote && remote.header.recovery.c !== localHeader.recovery.c
  if (replacing && !publishPhoneVault) throw new DriveVaultMismatchError()
  const authentic = !!remote && !replacing && headerAuthentic(remote.header, remote.auth, dataKey())
  // Unauthenticated header copies are never merged; other devices' passkeys also arrive inside sealed batches.
  if (remote && authentic) await mergeHeader(remote.header)
  const pending = await getMeta<PendingBatch>(PENDING_BATCH)
  if (pending) {
    if (pending.vault !== localHeader.recovery.c) throw new DriveVaultMismatchError()
    await finishBatch(pending, replacing)
    mine = pending.mine
    files = await list()
  }
  const alive = new Set(files.map((f) => f.id))
  const android = replacing ? { pushed: 0, pending: false } : await finishAndroidUploads(mine, await account(), localHeader.recovery.c, alive)
  const own = new Set([mine.snapId, ...mine.batchIds].filter(Boolean) as string[])

  // ---- pull: download unseen files from other devices; snapshots first, then batches in order
  const incoming: { f: DriveFile; p: Payload }[] = []
  for (const f of files) {
    if (!/^[a-f0-9]{32}\.bin$/.test(f.name) || own.has(f.id) || seen[f.id] === f.modifiedTime || unreadable[f.id] === f.modifiedTime) continue
    const link = await serverLink()
    const cached = await (link ? cachedServerFile(link.url, f.id, f.modifiedTime) : cachedBackgroundDriveFile(f.id, f.modifiedTime)).catch(() => undefined)
    const body = cached ?? await download(f.id)
    const key = dataKey()
    try {
      let p: Payload
      try { p = openDriveBatch<Payload>(key, body) }
      catch (error) {
        if (cached === undefined) throw error
        const fresh = await download(f.id)
        p = openDriveBatch<Payload>(dataKey(), fresh)
      }
      if (p.header.recovery.c !== localHeader.recovery.c) { unreadable[f.id] = f.modifiedTime; continue }
      delete unreadable[f.id]
      if (p.device === me) { seen[f.id] = f.modifiedTime; continue } // our own file from before local meta was reset
      incoming.push({ f, p })
    } catch { unreadable[f.id] = f.modifiedTime }
  }
  incoming.sort((a, b) => (a.p.kind === b.p.kind ? 0 : a.p.kind === 'snapshot' ? -1 : 1) || a.p.device.localeCompare(b.p.device) || a.p.seq - b.p.seq)
  const knownRecords = useVault.getState().records
  const newlySynced = new Set<string>()
  let pulled = 0
  const losers: EncRow[] = []
  for (const { f, p } of incoming) {
    const r = await mergeRows(p.rows, p.files)
    if (r.changed) for (const row of p.rows) if (!Object.hasOwn(knownRecords, row.id)) newlySynced.add(row.id)
    pulled += r.changed; losers.push(...r.losers)
    await mergeHeader(p.header)
    seen[f.id] = f.modifiedTime
  }
  // forget files that no longer exist (compacted away by their device)
  for (const id of Object.keys(seen)) if (!alive.has(id)) delete seen[id]
  for (const id of Object.keys(unreadable)) if (!alive.has(id)) delete unreadable[id]
  await setMeta('driveSeen', seen)
  await setMeta('driveUnreadable', unreadable)
  if (pulled) await reloadIfUnlocked()
  const conflicts = losers.length ? await keepConflictCopies(losers) : 0

  // ---- push: only rows this device changed since its last push (by its own version counter)
  const currentLocal = (await getMeta<VaultHeader>('header'))!
  // A device that still has the pre-recovery factors must not undo a newer
  // recovery on Drive. The recovery box stays the same across factor changes.
  const header = remote && authentic && remote.header.salt !== currentLocal.salt
    && headerIsNewer(remote.header, currentLocal) ? remote.header : currentLocal
  const allRows = await db.records.toArray()
  const dirty = allRows.filter((r) => (r.vv?.[me] ?? 0) > (mine.pushed[r.id] ?? 0))
  const now = Date.now()
  const newFiles = await db.files.where('updatedAt').between(mine.filesPushedAt, now, true, false).toArray()
  const needSnapshot = (replacing && !pending) || !mine.snapId || !alive.has(mine.snapId) || mine.batchIds.length >= SNAPSHOT_AFTER_BATCHES || now - (mine.snapAt ?? 0) > SNAPSHOT_EVERY
  let compact: string[] = []

  const pushNow = !android.pending && (needSnapshot || dirty.length > 0 || newFiles.length > 0)
  if (pushNow) {
    const owner = await account()
    if (!owner) throw new Error('Reconnect Google before uploading changes.')
    const id = await newId()
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Could not reserve a file for sync.')
    mine.seq++
    const rows = needSnapshot ? allRows : dirty
    const ciphertext = seal({ kind: needSnapshot ? 'snapshot' : 'batch', device: me, seq: mine.seq, at: now, rows,
      files: needSnapshot ? await db.files.toArray() : newFiles, header })
    if (needSnapshot) {
      compact = [mine.snapId, ...mine.batchIds].filter((old): old is string => !!old && alive.has(old))
      mine.snapId = id; mine.snapAt = now; mine.batchIds = []
    } else mine.batchIds.push(id)
    for (const row of rows) mine.pushed[row.id] = row.vv?.[me] ?? 0
    mine.filesPushedAt = now
    const batch = { id, name: randomName(), ciphertext, account: owner, vault: header.recovery.c, mine, count: rows.length }
    await setMeta(PENDING_BATCH, batch)
    await finishBatch(batch, replacing)
  }

  // A legacy (untagged) header with newer factors may come from a recovery on another device: leave it in place.
  const legacyNewer = !!remote && !replacing && !authentic && remote.header.salt !== currentLocal.salt
    && headerIsNewer(remote.header, currentLocal)
  if (!legacyNewer && (remote?.file.name !== HEADER || !authentic || JSON.stringify(withoutTag(header)) !== JSON.stringify(remote.header))) {
    if (replacing && remote.file.name === HEADER) {
      const archiveId = hex(hash(16, remote.header.recovery.c))
      const archiveName = `archived-header-${archiveId}.json`
      if (!files.some((f) => f.name === archiveName)) await upload(archiveName, JSON.stringify(remote.header))
    }
    // Like KeeWeb's Drive storage, verify the remote revision before a write.
    const current = await readHeader(await list())
    if (current?.file.id !== remote?.file.id || (current?.file.headRevisionId ?? current?.file.modifiedTime) !== (remote?.file.headRevisionId ?? remote?.file.modifiedTime)) {
      throw new Error('Drive changed during sync. Try again.')
    }
    dataKey()
    await upload(HEADER, authenticatedHeader(header, dataKey()), remote?.file.name === HEADER ? remote.file.id : undefined)
  }
  await db.transaction('rw', db.meta, async () => {
    await setMeta('driveMine', mine)
    if (replacing) await delMeta(PENDING_BATCH)
  })
  if (!replacing) for (const id of compact) await remove(id)
  await delMeta('syncAfterUnlock')
  const serverAt = await serverLink()
  const server = !!serverAt
  if (serverAt) void enableServerBackground(serverAt).catch(() => null)
  else void enableBackgroundDrive().catch(() => null)
  if (useVault.getState().status === 'unlocked') {
    const googleEmail = server ? useVault.getState().settings.googleEmail : signedInEmail() ?? useVault.getState().settings.googleEmail
    await useVault.getState().updateSettings({ lastDriveSync: now, googleEmail })
  }
  if (pulled) {
    const { rescheduleNative } = await import('../lib/reminders')
    await rescheduleNative(newlySynced).catch((error) => console.warn('Could not re-arm reminders after Drive sync', error))
  }
  if (pending || pushNow) void import('./reminderPush').then(({ wakePhoneForDriveSync }) => wakePhoneForDriveSync()).catch(() => null)
  return { pulled, pushed: android.pushed + (pending?.count ?? 0) + (pushNow ? (needSnapshot ? allRows.length : dirty.length) : 0),
    conflicts, unreadable: Object.keys(unreadable).length, pending: android.pending }
}

/** New device: fetch the vault header so the user can unlock (password + Secret Key + passkey, or recovery code). */
export async function fetchHeaderFromDrive() {
  await connect()
  const h = await readHeader(await list())
  if (!h) throw new Error(await onServer() ? 'No Ember vault on this server yet. Create one, or restore from a backup file.' : 'No Ember vault found in this Google account')
  return h.header
}
