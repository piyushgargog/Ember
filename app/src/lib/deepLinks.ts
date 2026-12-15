// Widget and share deep links (ember://add, ember://voice, ember://share) may arrive while locked; kept until the shell mounts.
import { Capacitor } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { popBack } from '../components/ui'

let pendingLink: string | null = null
let linkHandler: ((url: string) => void) | null = null
if (Capacitor.isNativePlatform()) {
  CapApp.getLaunchUrl().then((r) => { if (r?.url) { pendingLink = r.url; linkHandler?.(r.url) } })
  CapApp.addListener('appUrlOpen', ({ url }) => { pendingLink = url; linkHandler?.(url) })
  // Android back: close the top sheet / go up one screen; on the home screen, send the app to the background.
  CapApp.addListener('backButton', () => { if (!popBack()) CapApp.minimizeApp() })
}

/** The shell handles links from now on; a link that arrived earlier is handed over at once. */
export function handleLinks(handler: (url: string) => void) {
  linkHandler = (url) => { pendingLink = null; handler(url) }
  if (pendingLink) linkHandler(pendingLink)
  return () => { linkHandler = null }
}
