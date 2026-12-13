import { expect, test, vi } from 'vitest'

vi.mock('./google', () => ({ gfetch: vi.fn(), signedInEmail: vi.fn(() => 'synthetic@example.com') }))

import { gfetch } from './google'
import { createDriveChangePoller } from './driveChanges'

test('checks the Drive change feed without merging when idle and retries failed reconciliation', async () => {
  const fetch = vi.mocked(gfetch)
  const sync = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true)
  const poll = createDriveChangePoller(sync)
  fetch.mockResolvedValueOnce(Response.json({ startPageToken: 'start' }))
  await poll()
  expect(sync).toHaveBeenCalledTimes(1)

  fetch.mockResolvedValueOnce(Response.json({ changes: [], newStartPageToken: 'idle' }))
  await poll()
  expect(sync).toHaveBeenCalledTimes(1)

  fetch.mockResolvedValueOnce(Response.json({ changes: [{ fileId: 'encrypted-file' }] }))
    .mockResolvedValueOnce(Response.json({ startPageToken: 'first' }))
  await poll()
  expect(sync).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls.at(-2)?.[0]).toContain('pageToken=idle')

  fetch.mockResolvedValueOnce(Response.json({ changes: [{ fileId: 'encrypted-file' }] }))
    .mockResolvedValueOnce(Response.json({ startPageToken: 'second' }))
  await poll()
  expect(sync).toHaveBeenCalledTimes(3)
  expect(fetch.mock.calls.at(-2)?.[0]).toContain('pageToken=idle')

  fetch.mockResolvedValueOnce(Response.json({ changes: [], newStartPageToken: 'done' }))
  await poll()
  expect(fetch.mock.calls.at(-1)?.[0]).toContain('pageToken=second')
  expect(sync).toHaveBeenCalledTimes(3)
})
