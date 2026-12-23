import { beforeEach, expect, test, vi } from 'vitest'

const meta: Record<string, unknown> = {}
const settings: Record<string, unknown> = {}
vi.mock('../db/db', () => ({ getMeta: async (k: string) => meta[k], setMeta: async (k: string, v: unknown) => { meta[k] = v } }))
vi.mock('../store/vault', () => ({ useVault: { getState: () => ({ settings, updateSettings: async (p: Record<string, unknown>) => { Object.assign(settings, p) } }) } }))
const { changeSetting, runAppAction, OPEN_EVENT } = await import('./appActions')
beforeEach(() => { for (const o of [meta, settings]) for (const k of Object.keys(o)) delete o[k] })

test('settings change with Undo, and bad values are refused', async () => {
  settings.nightTime = '21:30'
  const out = await changeSetting('nightTime', '22:15')
  expect(typeof out).toBe('object')
  expect(settings.nightTime).toBe('22:15')
  if (typeof out === 'object') { await out.undo(); expect(settings.nightTime).toBe('21:30') }
  expect(await changeSetting('nightTime', '25:00')).toMatch(/a time like/)
  expect(await changeSetting('monthlyBudget', 'lots')).toMatch(/rupees/)
})

test('Auto-read SMS lives on this device, and Undo puts it back', async () => {
  meta.smsAuto = true
  const out = await changeSetting('smsAuto', 'off')
  expect(meta.smsAuto).toBe(false)
  if (typeof out === 'object') { await out.undo(); expect(meta.smsAuto).toBe(true) }
})

test('opening a screen is an event the shell handles', async () => {
  const seen: string[] = []
  const target = new EventTarget()
  vi.stubGlobal('window', { dispatchEvent: (e: CustomEvent<string>) => { seen.push(e.detail); return target.dispatchEvent(e) } })
  expect(await runAppAction('open_money')).toBe('Opened Money')
  expect(seen).toEqual(['money'])
  expect(OPEN_EVENT).toBe('ember:open')
  vi.unstubAllGlobals()
})
