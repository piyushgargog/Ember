// Locked inbox: things written while Ember is locked are sealed to this device's post-quantum hybrid key
// (X-Wing = X25519 + ML-KEM-768, rust/vault/src/pq.rs) and only open after unlock, with the data key.
//
// - Each device has its own key pair. The private seed is sealed with the data key; the public key is not secret.
// - Other devices of the same vault can drop to this device through your Ember server: each device publishes its
//   public key with a tag only holders of the data key can make, so the server cannot slip in its own key.
// - Plain text never touches the disk: drops are sealed before they are saved, and opened only into memory.
import { getMeta, setMeta } from '../db/db'
import { seal, open, rand, b64, unb64, type Box } from '../crypto/core'
import { authTag, equalBytes, hash, utf8, pqInboxOpen, pqInboxPublic, pqInboxSeal } from '../crypto/rust'

const KEY = 'inboxKey'
const DROPS = 'inboxDrops'
const PEERS = 'inboxPeers'
const KEY_AD = 'ember/inbox/key/v1'
export const MAX_DROP_CHARS = 4000
const MAX_DROPS = 50

interface InboxKey { pk: string; sk: Box }
export interface Drop { id: string; at: number; w: string; purpose: 'local' | 'remote' }
export interface Peer { device: string; name: string; pk: string }

const newId = () => [...rand(12)].map((b) => b.toString(16).padStart(2, '0')).join('')

/** Makes this device's inbox key on first unlock. Returns the public key (base64). */
export async function ensureInboxKey(dk: Uint8Array): Promise<string> {
  const have = await getMeta<InboxKey>(KEY)
  if (have) return have.pk
  const seed = rand(32)
  try {
    const pk = b64(pqInboxPublic(seed))
    await setMeta(KEY, { pk, sk: seal(dk, seed, KEY_AD) } satisfies InboxKey)
    return pk
  } finally { seed.fill(0) }
}

/** True once this device has an inbox key (after its first unlock with this version). */
export async function inboxReady() { return !!(await getMeta<InboxKey>(KEY)) }

async function addDrop(drop: Drop) {
  const drops = (await getMeta<Drop[]>(DROPS)) ?? []
  if (drops.length >= MAX_DROPS) throw new Error(`The locked inbox already holds ${MAX_DROPS} notes. Unlock Ember to empty it.`)
  await setMeta(DROPS, [...drops, drop])
}

/** Seals text to this device's own inbox while locked. */
export async function dropLocal(text: string) {
  const key = await getMeta<InboxKey>(KEY)
  if (!key) throw new Error('Unlock Ember once on this device to turn on the locked inbox.')
  const clean = text.trim().slice(0, MAX_DROP_CHARS)
  if (!clean) return
  await addDrop({ id: newId(), at: Date.now(), w: b64(pqInboxSeal(unb64(key.pk), clean, 'local')), purpose: 'local' })
}

/** Seals text to another device's verified inbox key (for sending through the server). */
export function sealForPeer(peer: Peer, text: string) {
  return b64(pqInboxSeal(unb64(peer.pk), text.trim().slice(0, MAX_DROP_CHARS), 'remote'))
}

/** Stores a sealed drop that arrived from another device (kept sealed until unlock). */
export async function keepRemoteDrop(id: string, wire: string, at: number) {
  const drops = (await getMeta<Drop[]>(DROPS)) ?? []
  if (drops.some((d) => d.id === id)) return
  await addDrop({ id, at, w: wire, purpose: 'remote' })
}

/**
 * After unlock: opens every drop. Opened ones are removed; one that fails to open is kept and counted, never
 * silently dropped. Returns the texts, oldest first.
 */
export async function openDrops(dk: Uint8Array): Promise<{ texts: string[]; failed: number }> {
  const key = await getMeta<InboxKey>(KEY)
  const drops = (await getMeta<Drop[]>(DROPS)) ?? []
  if (!key || !drops.length) return { texts: [], failed: 0 }
  const seed = open(dk, key.sk, KEY_AD)
  const texts: string[] = []
  const kept: Drop[] = []
  try {
    for (const drop of [...drops].sort((a, b) => a.at - b.at)) {
      try { texts.push(pqInboxOpen(seed, unb64(drop.w), drop.purpose)) } catch { kept.push(drop) }
    }
  } finally { seed.fill(0) }
  await setMeta(DROPS, kept)
  return { texts, failed: kept.length }
}

export const pendingDropCount = async () => ((await getMeta<Drop[]>(DROPS)) ?? []).length

// ---- Keys of this vault's other devices ----

/** The tag binds a device id to its inbox key; only holders of the data key can make or check it. */
export function inboxKeyTag(dk: Uint8Array, device: string, pk: string) {
  const tagKey = hash(32, 'ember/inbox/pk-tag/v1', dk)
  try { return b64(authTag(tagKey, utf8(`${device}\n${pk}`))) } finally { tagKey.fill(0) }
}

/** Keeps only the peer keys whose tag checks out, and remembers them for sending while locked. */
export async function rememberPeers(dk: Uint8Array, self: string, listed: { device: string; name: string; pk: string; tag: string }[]) {
  const good: Peer[] = []
  for (const p of listed) {
    if (p.device === self) continue
    try {
      if (equalBytes(unb64(inboxKeyTag(dk, p.device, p.pk)), unb64(p.tag))) good.push({ device: p.device, name: p.name, pk: p.pk })
    } catch { /* malformed entry: ignored */ }
  }
  await setMeta(PEERS, good)
  return good
}

export const knownPeers = async () => (await getMeta<Peer[]>(PEERS)) ?? []
