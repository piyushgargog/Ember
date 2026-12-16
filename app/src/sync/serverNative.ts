// The Android side of your Ember server: background uploads, prefetch, and Firebase set up from the server's settings.
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { FirebaseOptions } from './server'

interface EmberServerPlugin {
  configure(o: { url: string; token: string; device?: string; seed?: string }): Promise<void>
  clear(): Promise<void>
  stage(o: { account: string; name: string; vault: string; body: string }): Promise<{ staged: boolean }>
  receipt(o: { account: string; name: string }): Promise<{ id?: string }>
  acknowledge(o: { account: string; name: string; id: string }): Promise<void>
  readCached(o: { account: string; id: string; modified: string }): Promise<{ body?: string }>
  firebase(o: FirebaseOptions): Promise<void>
  forgetFirebase(): Promise<void>
  addListener(event: 'changed', listener: () => void): Promise<PluginListenerHandle>
}

export const NativeServer = registerPlugin<EmberServerPlugin>('EmberServer')

export const serverOutbox = {
  stage: (batch: { account: string; name: string; vault: string; body: string }) =>
    NativeServer.stage({ account: batch.account, name: batch.name, vault: batch.vault, body: batch.body }),
  receipt: (account: string, name: string) => NativeServer.receipt({ account, name }),
  acknowledge: (account: string, name: string, id: string) => NativeServer.acknowledge({ account, name, id }),
}

let configuredFor: string | undefined
/** Lets the phone upload sealed changes and prefetch new ones while Ember is closed. */
export async function enableServerBackground(link: { url: string; token: string; device?: string; signSeed?: string }) {
  const key = link.url + link.token + (link.signSeed ?? '')
  if (!Capacitor.isNativePlatform() || configuredFor === key) return
  await NativeServer.configure({ url: link.url, token: link.token, ...(link.signSeed && link.device ? { device: link.device, seed: link.signSeed } : {}) })
  configuredFor = key
}

export async function disableServerBackground() {
  configuredFor = undefined
  if (Capacitor.isNativePlatform()) await NativeServer.clear()
}

export async function cachedServerFile(account: string, id: string, modified: string) {
  if (!Capacitor.isNativePlatform()) return
  return (await NativeServer.readCached({ account, id, modified })).body
}

/** Runs onChange when Firebase tells this open app that another device changed the vault. */
export function onServerPush(onChange: () => void) {
  if (!Capacitor.isNativePlatform()) return () => {}
  const handle = NativeServer.addListener('changed', onChange)
  return () => { void handle.then((h) => h.remove()).catch(() => null) }
}
