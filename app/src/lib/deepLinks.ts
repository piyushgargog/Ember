// Widget and share deep links (ember://add, ember://voice, ember://share) may arrive while locked; kept until the shell mounts.
import { Capacitor } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { popBack } from '../components/ui'

let pendingLink: string | null = null
let linkHandler: ((url: string) => void) | null = null
let lockedListener: ((url: string) => void) | null = null
const arrive = (url: string) => { pendingLink = url; if (linkHandler) linkHandler(url); else lockedListener?.(url) }
if (Capacitor.isNativePlatform()) {
  CapApp.getLaunchUrl().then((r) => { if (r?.url) arrive(r.url) })
  CapApp.addListener('appUrlOpen', ({ url }) => arrive(url))
  // Android back: close the top sheet / go up one screen; on the home screen, send the app to the background.
  CapApp.addListener('backButton', () => { if (!popBack()) CapApp.minimizeApp() })
}

/** The shell handles links from now on; a link that arrived earlier is handed over at once. */
export function handleLinks(handler: (url: string) => void) {
  linkHandler = (url) => { pendingLink = null; handler(url) }
  if (pendingLink) linkHandler(pendingLink)
  return () => { linkHandler = null }
}

/** The unlock screen sees links that arrive while locked (to seal shared text into the locked inbox at once). */
export function whileLocked(listener: (url: string) => void) {
  lockedListener = listener
  if (pendingLink) listener(pendingLink)
  return () => { if (lockedListener === listener) lockedListener = null }
}

/** The link was dealt with while locked (its text is sealed in the inbox); don't open it again after unlock. */
export function consumePendingLink(url: string) { if (pendingLink === url) pendingLink = null }
