import { gfetch, signedInEmail } from './google'

const API = 'https://www.googleapis.com/drive/v3/changes'
const RETRY_MS = 120_000

export function createDriveChangePoller(sync: () => Promise<boolean | undefined>) {
  let account: string | undefined
  let cursor: string | undefined
  let running = false
  let retryAt = 0

  const startCursor = async () => {
    const response = await gfetch(`${API}/startPageToken?fields=startPageToken`, {}, false)
    const body = await response.json() as { startPageToken?: string }
    if (!body.startPageToken) throw new Error('Drive did not return a change cursor')
    return body.startPageToken
  }

  return async function pollDriveChanges() {
    const current = signedInEmail()
    if (running || !current) return
    if (account !== current) {
      cursor = undefined
      retryAt = 0
      account = current
    }
    if (Date.now() < retryAt) return

    running = true
    try {
      if (cursor) {
        const query = new URLSearchParams({
          pageToken: cursor, spaces: 'appDataFolder', pageSize: '1',
          includeRemoved: 'true', fields: 'changes(fileId),nextPageToken,newStartPageToken',
        })
        const result = await gfetch(`${API}?${query}`, {}, false)
        const page = await result.json() as { changes?: { fileId: string }[]; nextPageToken?: string; newStartPageToken?: string }
        if (!page.changes?.length) {
          if (signedInEmail() === current) cursor = page.nextPageToken ?? page.newStartPageToken ?? cursor
          return
        }
      }

      // Capture the new position before reconciliation so a concurrent upload stays visible.
      const next = await startCursor()
      if (signedInEmail() === current && await sync() && signedInEmail() === current) cursor = next
    } catch {
      // Periodic full reconciliation continues if Drive's changes endpoint is unavailable.
      cursor = undefined
      retryAt = Date.now() + RETRY_MS
    } finally {
      running = false
    }
  }
}
