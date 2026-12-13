import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test } from 'vitest'
import { createVault, rand, ready } from '../crypto/core'
import { db, getMeta, setMeta } from '../db/db'
import { browserUnlockAvailable, enrollBrowserUnlock, openBrowserUnlock, removeBrowserUnlock } from './browserUnlock'

const master = 'Local unlock master test'
const device = 'Different device test passphrase'
let vault: ReturnType<typeof createVault>

beforeAll(async () => { await ready() })
beforeEach(async () => {
  await db.meta.clear()
  vault = createVault({ password: master, prf: rand(32), credId: 'test', prfSalt: '', label: 'test', kdf: { ops: 1, mem: 1024 * 1024 } })
  await setMeta('header', vault.header)
})

test('requires both passphrases and a non-extractable browser key', async () => {
  await setMeta('pin', 'old browser PIN wrapper')
  await enrollBrowserUnlock(vault.header, vault.dk, master, device, vault.secretKey)
  const saved = (await getMeta<{ deviceKey: CryptoKey }>('browserUnlock'))!
  expect(saved.deviceKey.extractable).toBe(false)
  expect(await getMeta('pin')).toBeUndefined()
  await expect(openBrowserUnlock(vault.header, master, 'Incorrect device passphrase', vault.secretKey)).rejects.toThrow('Local unlock failed')
  await expect(openBrowserUnlock(vault.header, 'Incorrect master passphrase', device, vault.secretKey)).rejects.toThrow('Local unlock failed')
  await expect(openBrowserUnlock(vault.header, master, device, vault.secretKey)).resolves.toEqual(vault.dk)
  expect(await browserUnlockAvailable({ ...vault.header, salt: 'new vault wraps' })).toBe(false)
  await removeBrowserUnlock()
  expect(await browserUnlockAvailable(vault.header)).toBe(false)
})

test('requires a separate device passphrase', async () => {
  await expect(enrollBrowserUnlock(vault.header, vault.dk, master, master, vault.secretKey)).rejects.toThrow('separate device passphrase')
  expect(await browserUnlockAvailable(vault.header)).toBe(false)
})

test('an obsolete browser unlock cannot be used after a vault header changes', async () => {
  await enrollBrowserUnlock(vault.header, vault.dk, master, device, vault.secretKey)
  await setMeta('header', { ...vault.header, salt: 'replacement' })
  await expect(openBrowserUnlock(vault.header, master, device, vault.secretKey)).rejects.toThrow('Local unlock changed')
})
