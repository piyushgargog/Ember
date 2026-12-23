import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test } from 'vitest'
import { b64, rand, ready, unb64 } from '../crypto/core'
import { pqInboxPublic, pqSign, pqSignPublic, pqVerify } from '../crypto/rust'
import { db, getMeta, setMeta } from '../db/db'
import { dropLocal, ensureInboxKey, inboxKeyTag, inboxReady, keepRemoteDrop, openDrops, pendingDropCount, rememberPeers, sealForPeer, type Drop } from './inbox'

beforeAll(async () => { await ready() })
beforeEach(async () => { await db.meta.clear() })

/** Opens every drop and returns what was handed over to be saved. */
const opened = async (dk: Uint8Array) => {
  const texts: string[] = []
  const { failed } = await openDrops(dk, async (text) => { texts.push(text) })
  return { texts, failed }
}

test('notes written while locked are sealed on disk and open only with the data key', async () => {
  const dk = rand(32)
  expect(await inboxReady()).toBe(false)
  await expect(dropLocal('doodh')).rejects.toThrow(/Unlock Ember once/)
  const pk = await ensureInboxKey(dk)
  expect(unb64(pk).length).toBe(1216)
  expect(await ensureInboxKey(dk)).toBe(pk) // made once
  await dropLocal('  doodh lana hai  ')
  await dropLocal('Ramesh ko 500 dene hain')
  const stored = JSON.stringify(await getMeta('inboxDrops')) + JSON.stringify(await getMeta('inboxKey'))
  expect(stored).not.toMatch(/doodh|Ramesh/) // nothing readable on disk
  expect(await pendingDropCount()).toBe(2)
  await expect(opened(rand(32))).rejects.toThrow() // another vault's key cannot open the seed
  expect(await opened(dk)).toEqual({ texts: ['doodh lana hai', 'Ramesh ko 500 dene hain'], failed: 0 })
  expect(await pendingDropCount()).toBe(0)
})

test('a damaged drop is kept and counted, never silently lost', async () => {
  const dk = rand(32)
  await ensureInboxKey(dk)
  await dropLocal('ok one')
  const drops = (await getMeta<Drop[]>('inboxDrops'))!
  const bad = unb64(drops[0].w); bad[700] ^= 1
  await setMeta('inboxDrops', [...drops, { ...drops[0], id: 'x', at: drops[0].at + 1, w: b64(bad) }])
  expect(await opened(dk)).toEqual({ texts: ['ok one'], failed: 1 })
  expect(await pendingDropCount()).toBe(1)
})

test('a drop from another device opens here; one sealed for another purpose does not', async () => {
  const dk = rand(32)
  const pk = await ensureInboxKey(dk)
  const peer = { device: 'aaaaaaaaaaaaaaaa', name: 'Phone', pk }
  await keepRemoteDrop('r1', sealForPeer(peer, 'from the laptop'), 1)
  await keepRemoteDrop('r1', sealForPeer(peer, 'duplicate id is ignored'), 2)
  expect(await opened(dk)).toEqual({ texts: ['from the laptop'], failed: 0 })
})

test('only peer keys carrying a tag from this vault are trusted', async () => {
  const dk = rand(32)
  const good = b64(pqInboxPublic(rand(32)))
  const forged = b64(pqInboxPublic(rand(32)))
  const peers = await rememberPeers(dk, 'me00000000000000', [
    { device: 'aaaaaaaaaaaaaaaa', name: 'Laptop', pk: good, tag: inboxKeyTag(dk, 'aaaaaaaaaaaaaaaa', good) },
    // The server swapped in its own key but cannot make the tag.
    { device: 'bbbbbbbbbbbbbbbb', name: 'Tablet', pk: forged, tag: inboxKeyTag(rand(32), 'bbbbbbbbbbbbbbbb', forged) },
    // A real tag moved to another device id.
    { device: 'cccccccccccccccc', name: 'Moved', pk: good, tag: inboxKeyTag(dk, 'aaaaaaaaaaaaaaaa', good) },
    { device: 'me00000000000000', name: 'This one', pk: good, tag: inboxKeyTag(dk, 'me00000000000000', good) },
  ])
  expect(peers.map((p) => p.name)).toEqual(['Laptop'])
})

test('hybrid sign-in signatures verify, and only for the same message and purpose', () => {
  const seed = rand(32)
  const pk = pqSignPublic(seed)
  const sig = pqSign(seed, 'device-login', 'ember-login/v1\nabc\n1')
  expect(pqVerify(pk, 'device-login', 'ember-login/v1\nabc\n1', sig)).toBe(true)
  expect(pqVerify(pk, 'device-login', 'ember-login/v1\nabc\n2', sig)).toBe(false)
  expect(pqVerify(pk, 'release', 'ember-login/v1\nabc\n1', sig)).toBe(false)
})

test('a note leaves the inbox only once it is saved, and keeps one id across tries', async () => {
  const dk = rand(32)
  await ensureInboxKey(dk)
  await dropLocal('first'); await dropLocal('second')
  const ids: string[] = []
  const flaky = async (text: string, _at: number, id: string) => { ids.push(id); if (text === 'first') throw new Error('disk full') }
  expect(await openDrops(dk, flaky)).toEqual({ failed: 1 })
  expect(await pendingDropCount()).toBe(1)
  const again: [string, string][] = []
  expect(await openDrops(dk, async (text, _at, id) => { again.push([text, id]) })).toEqual({ failed: 0 })
  expect(again).toEqual([['first', ids[0]]])
  expect(await pendingDropCount()).toBe(0)
})
