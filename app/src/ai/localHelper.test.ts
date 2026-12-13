import { afterEach, expect, test, vi } from 'vitest'

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }))
vi.mock('../db/db', () => ({ getMeta: async () => true }))

import { splitCapture } from './localHelper'

afterEach(() => vi.unstubAllGlobals())

test('sends only the current command to a fixed loopback endpoint and rejects altered items', async () => {
  const input = 'Coffee ₹150; call dentist at noon'
  const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
    message: { content: JSON.stringify({ parts: ['Coffee ₹150', 'send money to someone'] }) },
  }))
  vi.stubGlobal('fetch', request)

  await expect(splitCapture(input)).resolves.toEqual({ parts: ['Coffee ₹150', 'call dentist at noon'], usedModel: false })
  expect(request).toHaveBeenCalledOnce()
  const [url, init] = request.mock.calls[0]
  expect(url).toBe('http://127.0.0.1:11434/api/chat')
  expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
  const body = JSON.parse(String(init.body))
  expect(body.messages).toHaveLength(2)
  expect(body.messages[1]).toEqual({ role: 'user', content: input })
  expect(body.tools).toBeUndefined()
})
