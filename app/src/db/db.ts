import Dexie, { type Table } from 'dexie'
import type { Box } from '../crypto/core'

/** Version vector: device id -> number of edits that device made to this record. */
export type VV = Record<string, number>
/** Encrypted record row. Only id, timestamp and version vector are plaintext locally. */
export interface EncRow { id: string; box: Box; updatedAt: number; vv?: VV }
/** Encrypted attachment blob (photo, pdf, voice note). */
export interface EncFile { id: string; box: Box; updatedAt: number }
export interface MetaRow { key: string; value: unknown }

class TrackerDB extends Dexie {
  records!: Table<EncRow, string>
  files!: Table<EncFile, string>
  meta!: Table<MetaRow, string>
  constructor() {
    super('tracker')
    this.version(1).stores({ records: 'id, updatedAt', files: 'id, updatedAt', meta: 'key' })
  }
}
export const db = new TrackerDB()

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined
}
export async function setMeta(key: string, value: unknown) { await db.meta.put({ key, value }) }
export async function delMeta(key: string) { await db.meta.delete(key) }

/** Stable random id for this install (used for sync versions and Drive file ownership). */
let devId: string | undefined
export async function deviceId() {
  if (devId) return devId
  let id = await getMeta<string>('deviceId')
  if (!id) { id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''); await setMeta('deviceId', id) }
  return (devId = id)
}

/** Compare version vectors: 'same' | 'newer' (a has seen everything in b, plus more) | 'older' | 'concurrent'. */
export function compareVV(a: VV = {}, b: VV = {}): 'same' | 'newer' | 'older' | 'concurrent' {
  let aMore = false, bMore = false
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[k] ?? 0, y = b[k] ?? 0
    if (x > y) aMore = true
    else if (y > x) bMore = true
  }
  return aMore && bMore ? 'concurrent' : aMore ? 'newer' : bMore ? 'older' : 'same'
}
export const mergeVV = (a: VV = {}, b: VV = {}): VV => {
  const out: VV = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v)
  return out
}
