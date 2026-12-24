import { create } from '../lib/store'
import { db, getMeta, setMeta, deviceId, type VV } from '../db/db'
import { rand, seal, open, sealJSON, openJSON, type Box } from '../crypto/core'
import { hex } from '../crypto/rust'
import type { AnyRecord } from '../types'

export interface Settings {
  googleEmail?: string
  morningTime: string
  nightTime: string
  calendarId?: string
  calSyncToken?: string
  calLastPush?: number
  lastDriveSync?: number
  lastBackup?: number
  phoneBackup?: boolean // daily encrypted backup into Documents/Ember on the phone; on unless turned off
  lastPhoneBackup?: number
  /** Last daily encrypted backup to Google Drive (personal builds with a server). */
  lastDriveBackup?: number
  lastExport?: number // last encrypted backup file saved or shared off the device
  backupNudgeSnoozed?: number
  monthlyBudget?: number // rupees; spending target for the Money screen
  subsSeen?: string[] // merchants already turned into bills automatically
  lastSummary?: Record<string, string> // 'morning'|'night' -> date
  smsLastRead?: number
  smsUnread?: { id: string; address: string; body: string; date: number }[] // bank SMS our parsers couldn't read
  smsScan?: { at: number; read?: number; added?: number; skipped?: number; error?: string } // the last SMS check, shown in Settings
  mailLastRead?: number
  mailSenders?: string[] // the user's own additions to the known bank senders
  mailScan?: { at: number; left?: number; read?: number; added?: number; matched?: number; skipped?: number; error?: string }
  ownNames?: string[] // the names banks greet the user by, to know money moved between their own accounts
  smsRepaired?: number // version of the one-time fix of entries an older parser saved
  smsAiChecked?: string[] // SMS entries Gemma has already checked against their SMS (their smsHash)
  gemmaPaid?: string[] // spends Gemma has already used to mark a bill paid
  lastNudge?: string // day Gemma last said what is overdue
}
const DEFAULT_SETTINGS: Settings = { morningTime: '08:00', nightTime: '21:30' }

// The data key only ever lives in this module variable, never in React state or storage.
let DK: Uint8Array | null = null
let openAttempt = 0
export const dataKey = () => { if (!DK) throw new Error('Locked'); return DK }

export const newId = () => hex(rand(12))
const TRASH_DAYS = 30

interface VaultState {
  status: 'loading' | 'new' | 'locked' | 'unlocked'
  records: Record<string, AnyRecord>
  settings: Settings
  init: () => Promise<void>
  openWith: (dk: Uint8Array) => Promise<void>
  lock: () => void
  save: (r: AnyRecord, opts?: { silent?: boolean; expectedUpdatedAt?: number }) => Promise<void>
  trash: (id: string) => Promise<void>
  restore: (id: string) => Promise<void>
  purge: (id: string) => Promise<void>
  updateSettings: (p: Partial<Settings>) => Promise<void>
}

type Listener = (r: AnyRecord) => void | Promise<void>
const listeners = new Set<Listener>()
export function onRecordSaved(listener: Listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

async function notifySaved(record: AnyRecord) {
  await Promise.allSettled([...listeners].map((listener) => Promise.resolve().then(() => listener(record))))
}

export const useVault = create<VaultState>((set, get) => ({
  status: 'loading',
  records: {},
  settings: DEFAULT_SETTINGS,

  init: async () => {
    const header = await getMeta('header')
    set({ status: header ? 'locked' : 'new' })
  },

  openWith: async (dk) => {
    const attempt = ++openAttempt
    if (DK && DK !== dk) DK.fill(0)
    DK = dk
    const rows = await db.records.toArray()
    if (attempt !== openAttempt) return
    const records: Record<string, AnyRecord> = {}
    const now = Date.now()
    for (const row of rows) {
      if (attempt !== openAttempt) return
      try {
        const r = openJSON<AnyRecord & { purged?: boolean }>(dk, row.box, 'rec/' + row.id)
        if (r.purged) continue
        if (r.deletedAt && now - r.deletedAt > TRASH_DAYS * 864e5) {
          await writeTombstone(row.id, dk, 'attachments' in r ? r.attachments.map((a) => a.id) : [])
          continue
        }
        records[r.id] = r
      } catch { console.warn('Could not decrypt record', row.id) }
    }
    const sbox = await getMeta<Box>('settings')
    if (attempt !== openAttempt) return
    // Damaged settings must never lock the user out of their records: fall back to defaults and carry on.
    let settings = DEFAULT_SETTINGS
    if (sbox) try { settings = { ...DEFAULT_SETTINGS, ...openJSON<Settings>(dk, sbox, 'settings') } } catch { console.warn('Could not decrypt settings; using defaults') }
    set({ records, settings, status: 'unlocked' })
  },

  lock: () => {
    openAttempt++
    DK?.fill(0)
    DK = null
    void import('../lib/files').then((m) => m.sweepSharedFiles()).catch(() => null)
    set({ records: {}, settings: DEFAULT_SETTINGS, status: 'locked' })
  },

  save: async (r, opts) => {
    const key = dataKey()
    const rec = { ...r, updatedAt: opts?.silent ? r.updatedAt : Math.max(Date.now(), r.updatedAt + 1) } as AnyRecord
    await writeRow(rec, key, [], opts?.expectedUpdatedAt)
    if (key !== DK) return
    set({ records: { ...get().records, [rec.id]: rec } })
    if (!opts?.silent) await notifySaved(rec)
  },
  trash: async (id) => { const r = get().records[id]; if (r) await get().save({ ...r, deletedAt: Date.now() }) },
  restore: async (id) => { const r = get().records[id]; if (r) await get().save({ ...r, deletedAt: undefined }) },
  purge: async (id) => {
    const key = dataKey()
    const r = get().records[id]
    await writeTombstone(id, key, r && 'attachments' in r ? r.attachments.map((a) => a.id) : [])
    if (key !== DK) return
    const { [id]: _gone, ...rest } = get().records
    void _gone
    set({ records: rest })
    if (r) await notifySaved(r)
  },
  updateSettings: async (p) => {
    const key = dataKey()
    const settings = { ...get().settings, ...p }
    await setMeta('settings', sealJSON(key, settings, 'settings'))
    if (key === DK) set({ settings })
  },
}))

/** Every local write bumps this device's counter in the record's version vector. */
async function writeRow(rec: AnyRecord | { id: string; purged: true; updatedAt: number }, key: Uint8Array, attachments: string[] = [], expectedUpdatedAt?: number) {
  const me = await deviceId()
  await db.transaction('rw', db.records, db.files, async () => {
    const cur = await db.records.get(rec.id)
    if (key !== DK) throw new Error('Vault locked before saving')
    if (expectedUpdatedAt !== undefined && cur?.updatedAt !== expectedUpdatedAt) throw new Error('This entry has changed since. Ask again.')
    const vv: VV = { ...(cur?.vv ?? {}) }
    vv[me] = (vv[me] ?? 0) + 1
    await db.records.put({ id: rec.id, box: sealJSON(key, rec, 'rec/' + rec.id), updatedAt: rec.updatedAt, vv })
    if (attachments.length) await db.files.bulkDelete(attachments)
  })
}
/** Permanent delete leaves an encrypted tombstone so other devices delete it too (instead of bringing it back). */
async function writeTombstone(id: string, key: Uint8Array, attachments: string[]) {
  await writeRow({ id, purged: true, updatedAt: Date.now() }, key, attachments)
}

/** Live (non-trashed) records of a type. */
export function live<T extends AnyRecord['type']>(records: Record<string, AnyRecord>, type: T) {
  return Object.values(records).filter((r) => r.type === type && !r.deletedAt) as Extract<AnyRecord, { type: T }>[]
}

// ---------- Encrypted attachments ----------
export async function saveFile(blob: Blob): Promise<{ id: string; name: string; mime: string; size: number }> {
  const id = newId()
  const bytes = new Uint8Array(await blob.arrayBuffer())
  try {
    await db.files.put({ id, box: seal(dataKey(), bytes, 'file/' + id), updatedAt: Date.now() })
  } finally { bytes.fill(0) }
  return { id, name: (blob as File).name || 'file', mime: blob.type || 'application/octet-stream', size: blob.size }
}
export async function loadFile(id: string, mime: string): Promise<Blob | null> {
  const row = await db.files.get(id)
  if (!row) return null
  const clear = open(dataKey(), row.box, 'file/' + id)
  try { return new Blob([clear.slice().buffer], { type: mime }) } finally { clear.fill(0) }
}
