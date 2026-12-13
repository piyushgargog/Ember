import { afterEach, expect, test, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { requestVaultPasskey } from '../../rust/app/js/existing_vault.js'

const credId = '/+4='
const salt = Buffer.alloc(32, 10).toString('base64')
const emptyProof = Buffer.alloc(32, 17).toString('base64url')
const passkeys = JSON.stringify([{ credId, prfSalt: salt }])

async function localDb(rpId) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  await new Promise((done, fail) => {
    const request = indexedDB.open('tracker')
    request.onupgradeneeded = () => {
      const meta = request.result.createObjectStore('meta', { keyPath: 'key' })
      if (rpId) meta.put({ key: 'rpId', value: rpId })
    }
    request.onsuccess = () => { request.result.close(); done() }
    request.onerror = () => fail(request.error)
  })
}

function stubCredential(origin = 'https://localhost', alter = response => response) {
  vi.stubGlobal('location', { origin })
  const call = vi.fn(async (_plugin, _method, { requestJson }) => {
    const { challenge } = JSON.parse(requestJson)
    return { responseJson: JSON.stringify(alter({
      rawId: '_-4',
      response: { clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge })).toString('base64url') },
      clientExtensionResults: { prf: { results: { first: emptyProof } } },
    })) }
  })
  vi.stubGlobal('Capacitor', { getPlatform: () => 'android', nativePromise: call })
  return call
}

afterEach(() => vi.unstubAllGlobals())

test('uses the existing Android RP and requests its registered credential with PRF', async () => {
  await localDb('existing.example.com')
  const native = stubCredential()
  const [picked, prf] = await requestVaultPasskey(passkeys)
  expect(picked).toBe(credId)
  expect(prf).toEqual(Uint8Array.from(Buffer.alloc(32, 17)))
  const [plugin, method, { requestJson }] = native.mock.calls[0]
  expect([plugin, method]).toEqual(['Passkey', 'get'])
  expect(JSON.parse(requestJson)).toMatchObject({
    rpId: 'existing.example.com', userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: '_-4' }],
    extensions: { prf: { evalByCredential: { '_-4': { first: Buffer.alloc(32, 10).toString('base64url') } } } },
  })
})

test('uses the packaged RP only when no stored Android RP is present', async () => {
  await localDb()
  const native = stubCredential()
  vi.stubGlobal('document', { querySelector: () => ({ content: 'packaged.example.com' }) })
  await requestVaultPasskey(passkeys)
  expect(JSON.parse(native.mock.calls[0][2].requestJson).rpId).toBe('packaged.example.com')
})

test('keeps the Android bridge on its original local origin', async () => {
  const native = stubCredential('https://remote.example.com')
  await expect(requestVaultPasskey(passkeys)).rejects.toThrow('requires the local Ember app')
  expect(native).not.toHaveBeenCalled()
})

test.each([
  [response => ({ ...response, rawId: 'not-enrolled' }), 'does not belong'],
  [response => ({ ...response, response: { clientDataJSON: Buffer.from('{}').toString('base64url') } }), 'does not match'],
  [response => ({ ...response, clientExtensionResults: { prf: { results: { first: 'AA' } } } }), 'No passkey PRF'],
])('rejects a mismatched or incomplete credential without falling back', async (alter, error) => {
  await localDb('existing.example.com')
  stubCredential(undefined, alter)
  await expect(requestVaultPasskey(passkeys)).rejects.toThrow(error)
})
