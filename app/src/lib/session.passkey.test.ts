import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { b64, createVault, formatRecovery, formatSecretKey, rand, ready, unlockWithFactors, type VaultHeader } from '../crypto/core'
import { db, getMeta, setMeta } from '../db/db'
import { assertAny, createPasskey } from '../crypto/passkey'
import { addPasskey, addSitePasskeyFromRecovery, hasLocalWebPasskey, unlockFull } from './session'
import { useVault } from '../store/vault'

vi.mock('../crypto/passkey', () => ({ assertAny: vi.fn(), createPasskey: vi.fn() }))

const password = 'Test master password'
const phone = { credId: 'phone-credential', prf: new Uint8Array(32).fill(6) }
const computer = { credId: 'computer-credential', prf: new Uint8Array(32).fill(7) }

beforeAll(async () => { await ready() })
beforeEach(async () => {
  vi.resetAllMocks()
  useVault.getState().lock()
  await Promise.all([db.meta.clear(), db.records.clear(), db.files.clear()])
  const vault = createVault({
    password, prf: phone.prf, credId: phone.credId, prfSalt: b64(rand(32)), label: 'Phone', kdf: { ops: 1, mem: 1024 * 1024 },
  })
  await setMeta('header', vault.header)
  await setMeta('secretKey', formatSecretKey(vault.secretKey))
})

test('an in-flight vault load cannot reopen the UI after locking', async () => {
  let finish!: () => void
  const pendingRows = new Promise<never[]>((resolve) => { finish = () => resolve([]) })
  const lookup = vi.spyOn(db.records, 'toArray').mockImplementationOnce(() => Dexie.Promise.resolve(pendingRows))
  try {
    const loading = useVault.getState().openWith(rand(32))
    useVault.getState().lock()
    finish()
    await loading
    expect(useVault.getState().status).toBe('locked')
    expect(useVault.getState().records).toEqual({})
  } finally { lookup.mockRestore() }
})

test('registers a computer passkey after phone verification and offers it separately', async () => {
  vi.mocked(assertAny).mockResolvedValueOnce({ ...phone, prf: phone.prf.slice() })
  vi.mocked(createPasskey).mockResolvedValue({ ...computer, prf: computer.prf.slice(), prfSalt: b64(rand(32)) })
  expect(await hasLocalWebPasskey()).toBe(false)
  await addPasskey(password, 'This computer', true)
  expect(createPasskey).toHaveBeenCalledWith('This computer', true, undefined)
  expect(await hasLocalWebPasskey()).toBe(true)

  vi.mocked(assertAny).mockResolvedValueOnce({ ...computer, prf: computer.prf.slice() })
  await unlockFull(password, undefined, true)
  expect(assertAny).toHaveBeenLastCalledWith([expect.objectContaining({ credId: computer.credId })], true)
  expect(useVault.getState().status).toBe('unlocked')

  vi.mocked(assertAny).mockResolvedValueOnce({ ...phone, prf: phone.prf.slice() })
  await unlockFull(password)
  expect(assertAny).toHaveBeenLastCalledWith(expect.arrayContaining([
    expect.objectContaining({ credId: phone.credId }),
    expect.objectContaining({ credId: computer.credId }),
  ]), false)
})

test('keeps the existing vault unchanged when the computer cannot provide PRF', async () => {
  const previousHeader = await getMeta('header')
  vi.mocked(assertAny).mockResolvedValueOnce({ ...phone, prf: phone.prf.slice() })
  vi.mocked(createPasskey).mockRejectedValue(new Error('Passkey provider does not support PRF'))
  await expect(addPasskey(password, 'This computer', true)).rejects.toThrow('does not support PRF')
  expect(await getMeta('header')).toEqual(previousHeader)
  expect(await hasLocalWebPasskey()).toBe(false)
})

test('adds a replacement-origin passkey without invalidating the original passkey or vault identity', async () => {
  const existing = createVault({
    password, prf: phone.prf, credId: phone.credId, prfSalt: b64(rand(32)), label: 'Phone', kdf: { ops: 1, mem: 1024 * 1024 },
  })
  await setMeta('header', existing.header)
  vi.mocked(createPasskey).mockResolvedValue({ ...computer, prf: computer.prf.slice(), prfSalt: b64(rand(32)) })
  await addSitePasskeyFromRecovery(formatRecovery(existing.recovery), formatSecretKey(existing.secretKey), password)
  const header = (await getMeta<VaultHeader>('header'))!
  expect(header.recovery).toEqual(existing.header.recovery)
  expect(header.passkeys[0]).toEqual(existing.header.passkeys[0])
  expect(unlockWithFactors(header, password, existing.secretKey, computer.credId, computer.prf)).toEqual(existing.dk)
  expect(useVault.getState().status).toBe('unlocked')
})

test('moves the phone passkey to the server domain after the old passkey confirms it', async () => {
  await setMeta('rpId', 'old.example.com')
  const moved = { credId: 'server-credential', prf: new Uint8Array(32).fill(8) }
  vi.mocked(assertAny).mockResolvedValueOnce({ ...phone, prf: phone.prf.slice() })
  vi.mocked(createPasskey).mockResolvedValue({ ...moved, prf: moved.prf.slice(), prfSalt: b64(rand(32)) })
  await addPasskey(password, 'Phone', false, undefined, 'ember.example.workers.dev')
  expect(createPasskey).toHaveBeenCalledWith('Phone', false, 'ember.example.workers.dev')
  expect(await getMeta('rpId')).toBe('ember.example.workers.dev')

  // The new passkey alone opens the vault.
  const header = (await getMeta<VaultHeader>('header'))!
  const sk = await getMeta<string>('secretKey')
  expect(header.passkeys.map((p) => p.credId)).toEqual([phone.credId, moved.credId])
  const { parseSecretKey } = await import('../crypto/core')
  expect(unlockWithFactors(header, password, parseSecretKey(sk!), moved.credId, moved.prf.slice())).toHaveLength(32)
})

test('a failed move leaves the passkey domain unchanged', async () => {
  await setMeta('rpId', 'old.example.com')
  vi.mocked(assertAny).mockResolvedValueOnce({ ...phone, prf: phone.prf.slice() })
  vi.mocked(createPasskey).mockRejectedValue(new Error('The domain is not linked to this app'))
  await expect(addPasskey(password, 'Phone', false, undefined, 'ember.example.workers.dev')).rejects.toThrow('not linked')
  expect(await getMeta('rpId')).toBe('old.example.com')
})
