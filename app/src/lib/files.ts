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
  const w = await Filesystem.writeFile({ path: name, data: btoa(bin), directory: Directory.Cache })
  try { await Share.share({ title, url: w.uri }) }
  finally { setTimeout(() => Filesystem.deleteFile({ path: name, directory: Directory.Cache }).catch(() => null), 120000) }
}
