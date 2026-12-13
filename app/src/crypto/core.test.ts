import { beforeAll, describe, expect, it } from 'vitest'
import {
  ready, rand, createVault, unlockWithFactors, unlockWithRecovery, rewrap, sealJSON, openJSON,
  formatSecretKey, parseSecretKey, formatRecovery, parseRecovery, pinKey, type KdfParams,
} from './core'

const FAST: KdfParams = { ops: 1, mem: 8 * 1024 * 1024 }
beforeAll(async () => { await ready() })

describe('vault', () => {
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
