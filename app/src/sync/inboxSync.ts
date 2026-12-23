// After unlock: post-quantum upgrades and the locked inbox, all best-effort (an older server or no server is fine).
//  1. This device's sign-in moves from its long-lived token to hybrid ML-DSA-65 + Ed25519 signed sessions.
//  2. This device's inbox key is made, published with its vault tag, and other devices' keys are checked and kept.
//  3. Sealed drops waiting on the server are fetched (still sealed), then every drop is opened in memory: notes
//     you wrote are saved, text shared from another app is returned as a draft for you to send.
import { dataKey, useVault } from '../store/vault'
import { blank } from '../lib/blank'
import { DAY_WINDOW, type Every } from '../lib/every'
import { parseQuick, type Proposal } from '../lib/parse'
import type { AnyRecord } from '../types'
import { ensureInboxKey, inboxKeyTag, keepRemoteDrop, openDrops, rememberPeers, sealForPeer, type Peer } from '../lib/inbox'
import { serverInbox, serverLink, upgradeDeviceLogin } from './server'
import { enableServerBackground } from './serverNative'

/** What a note written while locked becomes. Times count from when it was written ("10 min baad"), not from the unlock. */
export function lockedNote(text: string, at: number): Proposal {
  // Several lines, a long text or a link (shared from another app) is something to keep, not a task to guess at.
  if (/\n|https?:\/\//.test(text) || text.length > 300) {
    return { type: 'note', fields: { title: text.split('\n')[0].slice(0, 60), body: text }, summary: 'Note' }
  }
  const p = parseQuick(text, new Date(at))
  const every = p.fields.every as Every | undefined
  return every && !every.from ? { ...p, fields: { ...p.fields, every: { ...every, ...DAY_WINDOW } } } : p
}

/** `added`: notes written while locked, now saved. `drafts`: text shared from another app, for the user to check. */
export async function inboxAfterUnlock(): Promise<{ added: AnyRecord[]; drafts: string[]; failed: number }> {
  const dk = dataKey()
  const pk = await ensureInboxKey(dk)
  const link = await serverLink()
  if (link) {
    await upgradeDeviceLogin((next) => enableServerBackground(next)).catch(() => null)
    try {
      await serverInbox.publishKey(pk, inboxKeyTag(dk, link.device, pk))
      await rememberPeers(dk, link.device, await serverInbox.keys())
      for (const drop of await serverInbox.list()) {
        await keepRemoteDrop(drop.id, drop.w, drop.at)
        await serverInbox.remove(drop.id).catch(() => null)
      }
    } catch { /* older server without the inbox, or offline: local drops still open below */ }
  }
  const added: AnyRecord[] = [], drafts: string[] = []
  const { failed } = await openDrops(dataKey(), async (text, at, id, shared) => {
    if (shared) { drafts.push(text); return }
    if (useVault.getState().records[id]) return // saved by an earlier unlock that was cut short
    const p = lockedNote(text, at)
    const rec = { ...blank(p.type, p.fields), id } as AnyRecord
    await useVault.getState().save(rec)
    added.push(rec)
  })
  return { added, drafts, failed }
}

/** While locked: seals text to another device's checked key and leaves it on your server for that device. */
export async function sendToPeer(peer: Peer, text: string) {
  await serverInbox.send(peer.device, sealForPeer(peer, text))
}
