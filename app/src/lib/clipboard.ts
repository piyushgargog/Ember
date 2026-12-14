import { Capacitor, registerPlugin } from '@capacitor/core'

const SecureClipboard = registerPlugin<{ copy(options: { value: string }): Promise<void> }>('SecureClipboard')

/**
 * Phone: marked sensitive (hidden from the clipboard preview and keyboard history) and cleared by Android
 * after 30 s even when Ember is in the background. Browser: cleared after 30 s, or as soon as the tab is
 * back in focus if the browser refused while it was in the background.
 */
export async function copySecret(value: string) {
  if (Capacitor.isNativePlatform()) return SecureClipboard.copy({ value })
  await navigator.clipboard.writeText(value)
  const due = Date.now() + 30000
  const clear = async () => {
    if (Date.now() < due) return
    try { if ((await navigator.clipboard.readText()) === value) await navigator.clipboard.writeText('') } catch { try { await navigator.clipboard.writeText('') } catch { return } }
    window.removeEventListener('focus', clear); document.removeEventListener('visibilitychange', clear)
  }
  setTimeout(clear, 30000)
  window.addEventListener('focus', clear); document.addEventListener('visibilitychange', clear)
}
