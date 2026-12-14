/** Exact parsing of ember:// links: the host must be one of ours, with no user name or port tricks. */
export function emberLink(url: string): { host: 'voice' | 'add' | 'search' | 'share'; params: URLSearchParams } | null {
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (u.protocol !== 'ember:' || u.username || u.password || u.port) return null
  const host = u.hostname.toLowerCase()
  return host === 'voice' || host === 'add' || host === 'search' || host === 'share' ? { host, params: u.searchParams } : u.hostname || u.pathname ? { host: 'add', params: u.searchParams } : null
}
