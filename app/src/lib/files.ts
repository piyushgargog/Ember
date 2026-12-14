// Android WebView ignores <a download>, so on the phone we write the file to the app's private cache
// and open the system share sheet (Save to Files / Print / Drive…). The cache copy is deleted after.
import { Capacitor } from '@capacitor/core'

export async function saveOrShare(blob: Blob, name: string, title = name) {
  if (!Capacitor.isNativePlatform()) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10000)
    return
  }
  const { Filesystem, Directory } = await import('@capacitor/filesystem')
  const { Share } = await import('@capacitor/share')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  const path = `${SHARED}/${safeFileName(name)}`
  const w = await Filesystem.writeFile({ path, data: btoa(bin), directory: Directory.Cache, recursive: true })
  try { await Share.share({ title, url: w.uri }) }
  finally { setTimeout(() => Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => null), 120000) }
}

const SHARED = 'shared'
/** Only the last part of a name, with path characters removed: a name can never point outside the folder. */
export const safeFileName = (name: string) => (name.split(/[\\/]/).pop() ?? '').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '').slice(0, 100) || 'file'

/** Decrypted copies handed to the share sheet are removed on start and on lock, even if the 2-minute timer never ran. */
export async function sweepSharedFiles() {
  if (!Capacitor.isNativePlatform()) return
  const { Filesystem, Directory } = await import('@capacitor/filesystem')
  await Filesystem.rmdir({ path: SHARED, directory: Directory.Cache, recursive: true }).catch(() => null)
}
