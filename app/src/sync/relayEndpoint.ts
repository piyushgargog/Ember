import { standaloneApp } from '../lib/build'
const appsScript = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/
const configured = import.meta.env.VITE_EMBER_PUSH_RELAY as string | undefined

export function isAppsScriptRelay(value: string): boolean {
  return appsScript.test(value)
}

export function trustedRelay(value?: string): string | undefined {
  if (!value || standaloneApp()) return
  if (isAppsScriptRelay(value)) return value
  // A self-hosted relay is trusted only when explicitly configured at build time.
  if (!configured) return
  try {
    const url = new URL(value)
    if (url.href !== new URL(configured).href) return
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) return
    return url.href
  } catch { return }
}

export const defaultRelay = trustedRelay(configured)
