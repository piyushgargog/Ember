import { Capacitor, registerPlugin } from '@capacitor/core'
import type { Box } from '../crypto/core'
import { decodeText, utf8 } from '../crypto/rust'
import { open_secure_entry, seal_secure_entry, unlock_secure_space } from '../generated/ember_vault.js'
import { dataKey, newId, useVault } from '../store/vault'
import type { VaultItem } from '../types'

export interface SpaceEntry { kind: 'password' | 'variable' | 'secret'; name: string; value: string }
export type SpaceRecord = VaultItem & { secureSpace: NonNullable<VaultItem['secureSpace']> }
export const isSpaceRecord = (record: VaultItem): record is SpaceRecord => record.secureSpace?.v === 1
const SecureClipboard = registerPlugin<{ copy(options: { value: string }): Promise<void> }>('SecureClipboard')

export async function copySpaceValue(value: string) {
  if (Capacitor.isNativePlatform()) await SecureClipboard.copy({ value })
  else await navigator.clipboard.writeText(value)
}

export function unlockSpace(passphrase: string) {
  const bytes = utf8(passphrase)
  try { return unlock_secure_space(dataKey(), bytes) } finally { bytes.fill(0) }
}

export function readSpaceEntry(key: Uint8Array, record: SpaceRecord): SpaceEntry {
  const bytes = open_secure_entry(key, record.secureSpace.entryId, JSON.stringify(record.secureSpace.box))
  try { return JSON.parse(decodeText(bytes)) } finally { bytes.fill(0) }
}

export async function saveSpaceEntry(key: Uint8Array, entry: SpaceEntry, previous?: SpaceRecord) {
  const id = previous?.id ?? newId()
  const entryId = previous?.secureSpace.entryId ?? id
  const bytes = utf8(JSON.stringify(entry))
  let box: Box
  try { box = JSON.parse(seal_secure_entry(key, entryId, bytes)) } finally { bytes.fill(0) }
  const now = Date.now()
  const record: SpaceRecord = {
    id, type: 'vault', kind: 'other', title: 'Secure Space entry', attachments: [], secret: true,
    createdAt: previous?.createdAt ?? now, updatedAt: previous?.updatedAt ?? now,
    secureSpace: { v: 1, entryId, box },
  }
  await useVault.getState().save(record, { expectedUpdatedAt: previous?.updatedAt })
}
