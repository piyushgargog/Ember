// After unlock: post-quantum upgrades and the locked inbox, all best-effort (an older server or no server is fine).
//  1. This device's sign-in moves from its long-lived token to hybrid ML-DSA-65 + Ed25519 signed sessions.
//  2. This device's inbox key is made, published with its vault tag, and other devices' keys are checked and kept.
//  3. Sealed drops waiting on the server are fetched (still sealed), then every drop is opened in memory.
import { dataKey } from '../store/vault'
import { ensureInboxKey, inboxKeyTag, keepRemoteDrop, openDrops, rememberPeers, sealForPeer, type Peer } from '../lib/inbox'
import { serverInbox, serverLink, upgradeDeviceLogin } from './server'
import { enableServerBackground } from './serverNative'

export async function inboxAfterUnlock(): Promise<{ texts: string[]; failed: number }> {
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
  return openDrops(dataKey())
}

/** While locked: seals text to another device's checked key and leaves it on your server for that device. */
export async function sendToPeer(peer: Peer, text: string) {
  await serverInbox.send(peer.device, sealForPeer(peer, text))
}
