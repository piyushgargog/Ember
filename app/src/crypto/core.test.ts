import { beforeAll, describe, expect, it } from 'vitest'
import {
  ready, rand, createVault, unlockWithFactors, unlockWithRecovery, rewrap, sealJSON, openJSON,
  formatSecretKey, parseSecretKey, formatRecovery, parseRecovery, pinKey, unb64, type KdfParams, type VaultHeader,
} from './core'
import legacy from '../../../rust/vault/tests/fixtures/libsodium-v1.json'

const FAST: KdfParams = { ops: 1, mem: 8 * 1024 * 1024 }
beforeAll(async () => { await ready() })

describe('vault', () => {
  it('opens a header and record produced by the previous client', () => {
    const header = legacy.header as VaultHeader
    const key = unlockWithFactors(header, legacy.password, unb64(legacy.secretKey), 'synthetic', unb64(legacy.prf))
    expect(key).toEqual(unb64(legacy.dataKey))
    expect(openJSON(key, legacy.record, 'rec/example')).toEqual(JSON.parse(legacy.recordText))
    expect(unlockWithRecovery(header, formatRecovery(unb64(legacy.recoveryCode)))).toEqual(key)
  })
  it('unlocks only with all three correct factors', () => {
    const prf = rand(32)
    const { header, dk, secretKey } = createVault({ password: 'correct horse battery', prf, credId: 'c1', prfSalt: 's', label: 'x', kdf: FAST })
    expect(unlockWithFactors(header, 'correct horse battery', secretKey, 'c1', prf)).toEqual(dk)
    expect(() => unlockWithFactors(header, 'wrong', secretKey, 'c1', prf)).toThrow()
    expect(() => unlockWithFactors(header, 'correct horse battery', rand(20), 'c1', prf)).toThrow()
    expect(() => unlockWithFactors(header, 'correct horse battery', secretKey, 'c1', rand(32))).toThrow()
    expect(() => unlockWithFactors(header, 'correct horse battery', secretKey, 'c2', prf)).toThrow()
  })

  it('recovers with recovery code and rewraps', () => {
    const prf = rand(32)
    const { header, dk, secretKey, recovery } = createVault({ password: 'pw-long-enough', prf, credId: 'c1', prfSalt: 's', label: 'x', kdf: FAST })
    const got = unlockWithRecovery(header, formatRecovery(recovery))
    expect(got).toEqual(dk)
    expect(() => unlockWithRecovery(header, formatRecovery(rand(32)))).toThrow()
    const prf2 = rand(32)
    const h2 = rewrap(header, got, 'new-password!!', secretKey, prf2, 'c9', 's2', 'new')
    expect(unlockWithFactors(h2, 'new-password!!', secretKey, 'c9', prf2)).toEqual(dk)
    expect(() => unlockWithFactors(h2, 'pw-long-enough', secretKey, 'c1', prf)).toThrow()
    expect(h2.epoch).toBe((header.epoch ?? 0) + 1) // a recovery is counted
    expect(rewrap(h2, got, 'new-password!!', secretKey, prf2, 'c10', 's3', 'more', true).epoch).toBe(h2.epoch) // adding a passkey is not
  })

  it('key formats round-trip', () => {
    const sk = rand(20), rc = rand(32)
    expect(parseSecretKey(formatSecretKey(sk))).toEqual(sk)
    expect(parseRecovery(formatRecovery(rc).toLowerCase())).toEqual(rc)
  })

  it('records detect tampering and id swapping', () => {
    const k = rand(32)
    const box = sealJSON(k, { title: 'Bijli bill' }, 'rec/a')
    expect(openJSON<{ title: string }>(k, box, 'rec/a').title).toBe('Bijli bill')
    expect(() => openJSON(k, box, 'rec/b')).toThrow()
    const c = box.c.split(''); c[5] = c[5] === 'A' ? 'B' : 'A'
    expect(() => openJSON(k, { ...box, c: c.join('') }, 'rec/a')).toThrow()
  })

  it('pin key depends on pin and device secret', () => {
    const salt = rand(16), ds = rand(32)
    const a = pinKey('123456', salt, ds, FAST)
    expect(pinKey('123456', salt, ds, FAST)).toEqual(a)
    expect(pinKey('123457', salt, ds, FAST)).not.toEqual(a)
    expect(pinKey('123456', salt, rand(32), FAST)).not.toEqual(a)
  })
})

describe('Secret Key and Recovery Code parsing is strict', () => {
  const rc = new Uint8Array(32).map((_, i) => (i * 37 + 11) & 255)
  const sk = new Uint8Array(20).map((_, i) => (i * 53 + 7) & 255)
  const code = formatRecovery(rc)
  it('normal, lowercase, spaced and look-alike spellings still work', () => {
    expect(parseRecovery(code)).toEqual(rc)
    expect(parseRecovery(code.toLowerCase())).toEqual(rc)
    expect(parseRecovery(code.replace(/-/g, ' '))).toEqual(rc)
    expect(parseSecretKey(formatSecretKey(sk).replace(/0/g, 'O').replace(/1/g, 'l'))).toEqual(sk)
  })
  it('extra characters, wrong length, stray punctuation and non-zero spare bits are refused', () => {
    expect(() => parseRecovery(code + 'ABCDEFG')).toThrow(/too long/)
    expect(() => parseRecovery(code.slice(0, -3))).toThrow(/too short/)
    expect(() => parseRecovery(code.replace('-', '.'))).toThrow()
    const last = code.at(-1)!
    const twin = code.slice(0, -1) + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'['0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(last) ^ 1]
    expect(() => parseRecovery(twin)).toThrow(/typo/)
  })
})
