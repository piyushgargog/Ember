import 'fake-indexeddb/auto'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'

const { unprotectMock } = vi.hoisted(() => ({ unprotectMock: vi.fn(async ({ box }: { box: string }) => ({ factor: box })) }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({
    protect: vi.fn(async ({ factor }: { factor: string }) => ({ iv: 'iv', box: factor })),
    unprotect: unprotectMock,
  }),
}))

import { rand, ready } from '../crypto/core'
import { db, setMeta } from '../db/db'
import { setPin, verifyPin } from './session'

beforeAll(async () => { await ready() })
beforeEach(async () => {
  unprotectMock.mockClear()
  await db.meta.clear()
  await setMeta('lastFullUnlock', Date.now())
  await setPin(rand(32), '123456')
})

test('concurrent PIN checks are serialized so no more than 5 attempts ever derive a key', async () => {
  await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => verifyPin(`00000${i}`)),
  )
  expect(unprotectMock).toHaveBeenCalledTimes(5)
})
