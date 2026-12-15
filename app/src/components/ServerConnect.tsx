import { For, Show, createSignal, onMount, type Accessor } from 'solid-js'
import { Capacitor } from '@capacitor/core'
import { Server, RefreshCw, Bell, CalendarDays, Copy, Fingerprint, HardDrive } from 'lucide-solid'
import { Btn, Card, Input, Label, toast, useBusy } from './ui'
import {
  forgetServer, pairServer, parseGoogleServices, probeServer, serverConfig, serverDevices, serverGoogleDisconnect, serverGoogleStart,
  serverHost, serverLink, serverRemoveDevice, serverRemoveGoogle, serverSaveGoogle, type FirebaseOptions, type ServerConfig, type ServerLink,
} from '../sync/server'
import { disableServerBackground } from '../sync/serverNative'
import { ensureServerPush } from '../sync/reminderPush'
import { DriveVaultMismatchError, syncDrive } from '../sync/drive'
import { getRpId } from '../crypto/passkey'
import { addPasskey } from '../lib/session'

export const SETUP_GUIDE = 'https://github.com/piyushgargog/Ember/blob/main/docs/SELF-HOSTING.md'

/** On the web: is this page served by an Ember server? Then it is the server to use. */
export function useSameOriginServer(): Accessor<string | null | undefined> {
  const [origin, setOrigin] = createSignal<string | null>()
  onMount(() => {
    if (Capacitor.isNativePlatform()) { setOrigin(null); return }
    probeServer(location.origin).then(() => setOrigin(location.origin), () => setOrigin(null))
  })
  return origin
}

export function ServerConnectForm(props: {
  fixedUrl?: string | null; deviceName: string; onConnected: (link: ServerLink) => void | Promise<void>; action?: string
}) {
  const [address, setAddress] = createSignal('')
  const [code, setCode] = createSignal('')
  const [busy, run] = useBusy()
  return <div>
    <Show when={props.fixedUrl} fallback={<><Label hint="from Cloudflare, e.g. ember.yourname.workers.dev">Your Ember server</Label>
      <Input aria-label="Ember server address" value={address()} onInput={(e) => setAddress(e.currentTarget.value)} placeholder="ember.yourname.workers.dev" autocapitalize="none" autocorrect="off" inputMode="url" /></>}>
      {(url) => <p class="text-sm text-neutral-400">Server: <b class="text-neutral-200">{serverHost(url())}</b></p>}
    </Show>
    <Label hint="the phrase you chose in Cloudflare">Setup code</Label>
    <Input aria-label="Setup code" type="password" value={code()} onInput={(e) => setCode(e.currentTarget.value)} autocomplete="off" />
    <Btn class="mt-4" disabled={busy() || (!props.fixedUrl && !address().trim()) || code().trim().length < 12} onClick={() => run(async () => {
      const link = await pairServer(props.fixedUrl ?? address(), code(), props.deviceName)
      setCode('')
      await props.onConnected(link)
    })}><Server size={16} class="mr-2 inline" />{busy() ? 'Connecting…' : props.action ?? 'Connect'}</Btn>
    <Show when={!props.fixedUrl}><p class="mt-3 text-sm text-neutral-500">No server yet? It takes about 5 minutes and is free: <a class="text-orange-300 underline" href={SETUP_GUIDE} target="_blank" rel="noreferrer">set up your own Ember server</a>. Only you control it; Ember’s makers never see it.</p></Show>
  </div>
}

type Device = Awaited<ReturnType<typeof serverDevices>>[number]

/** Settings card: connect, sync now, see and remove devices. */
export function ServerSyncCard(props: { deviceName: string }) {
  const [link, setLink] = createSignal<ServerLink | null>()
  const [devices, setDevices] = createSignal<Device[]>()
  const [mismatch, setMismatch] = createSignal(false)
  const [busy, run] = useBusy()
  const sameOrigin = useSameOriginServer()
  const loadDevices = () => serverDevices().then(setDevices).catch(() => setDevices(undefined))
  onMount(() => { serverLink().then((l) => { setLink(l ?? null); if (l) void loadDevices() }) })
  const sync = (publishPhoneVault = false) => run(async () => {
    try {
      const r = await syncDrive({ publishPhoneVault })
      setMismatch(false)
      toast(`Synced: ${r.pulled} in, ${r.pushed} out${r.conflicts ? `, ${r.conflicts} conflict copies` : ''}${r.unreadable ? `, ${r.unreadable} unreadable files skipped` : ''}`)
    } catch (error) {
      setMismatch(error instanceof DriveVaultMismatchError)
      throw error
    }
  })

  return <Show when={link() !== undefined}><Card>
    <h3 class="font-medium">Your Ember server</h3>
    <Show when={link()} fallback={<>
      <p class="mb-2 mt-1 text-sm text-neutral-400">Sync your devices through a server only you own. Files are sealed on this device before upload.</p>
      <ServerConnectForm fixedUrl={sameOrigin()} deviceName={props.deviceName} onConnected={async (l) => {
        setLink(l); void loadDevices()
        toast('Connected. Syncing…')
        await syncDrive().catch((error) => { if (error instanceof DriveVaultMismatchError) setMismatch(true); else throw error })
      }} />
    </>}>{(current) => <>
      <p class="mt-1 text-sm text-neutral-400">Encrypted sync with <b class="text-neutral-200">{serverHost(current().url)}</b></p>
      <div class="mt-3 flex flex-wrap gap-2">
        <Btn disabled={busy()} onClick={() => sync()}><RefreshCw size={14} class="mr-1 inline" />Sync now</Btn>
        <Btn variant="ghost" disabled={busy()} onClick={() => run(async () => {
          if (!confirm('Disconnect this device from your Ember server? Your data stays on this device and on the server.')) return
          await disableServerBackground().catch(() => null)
          await forgetServer(); setLink(null); setDevices(undefined)
        })}>Disconnect</Btn>
      </div>
      <Show when={mismatch()}><div class="mt-3 rounded-lg bg-amber-500/10 p-3 text-sm text-amber-200">
        <p>Your server holds a different Ember vault than this device.</p>
        <p class="mt-1">If this device has the vault you want everywhere, publish it. The server keeps the previous vault’s encrypted files.</p>
        <Btn variant="soft" class="mt-2" disabled={busy()} onClick={() => {
          if (confirm('Make this device’s vault the one on your Ember server?')) void sync(true)
        }}>Publish this device’s vault</Btn>
      </div></Show>
      <Show when={devices()}>{(list) => <div class="mt-3 border-t border-neutral-800 pt-3">
        <p class="text-sm font-medium">Connected devices</p>
        <ul class="mt-1 space-y-1"><For each={list()}>{(d) => <li class="flex items-center justify-between gap-2 text-sm">
          <span>{d.name}{d.current ? ' (this device)' : ''} <span class="text-xs text-neutral-500">· last seen {new Date(d.seen).toLocaleDateString()}</span></span>
          <Show when={!d.current}><Btn variant="ghost" disabled={busy()} onClick={() => run(async () => {
            if (!confirm(`Remove “${d.name}” from your Ember server? It will need the setup code to connect again.`)) return
            await serverRemoveDevice(d.id); await loadDevices()
          })}>Remove</Btn></Show>
        </li>}</For></ul>
        <p class="mt-2 text-xs text-neutral-500">Lost a device? Remove it here, or change the setup code in Cloudflare to disconnect every device at once.</p>
      </div>}</Show>
      <Show when={Capacitor.isNativePlatform()}><PasskeyHome host={serverHost(current().url)} /></Show>
      <ServerGoogleCard />
    </>}</Show>
  </Card></Show>
}

/**
 * Android: a vault made before the server used another domain for its passkey. This moves the phone's passkey to
 * the server's domain, so unlocking depends on nothing but the owner's own server.
 */
function PasskeyHome(props: { host: string }) {
  const [rpId, setRpId] = createSignal<string>()
  const [open, setOpen] = createSignal(false)
  const [password, setPassword] = createSignal('')
  const [busy, run] = useBusy()
  onMount(() => { void getRpId().then((v) => setRpId(v ?? '')) })
  const move = () => run(async () => {
    await addPasskey(password(), 'Phone', false, undefined, props.host)
    setPassword(''); setOpen(false); setRpId(props.host)
    toast(`Passkey moved to ${props.host}. Unlock with it from now on.`)
  })
  return <Show when={rpId() !== undefined && rpId() !== props.host}>
    <div class="mt-3 border-t border-neutral-800 pt-3">
      <p class="flex items-center gap-2 text-sm font-medium"><Fingerprint size={14} />Passkey home</p>
      <p class="mt-1 text-sm text-neutral-400">This phone’s passkey belongs to <b class="text-neutral-200">{rpId() || 'no domain'}</b>. Move it to <b class="text-neutral-200">{props.host}</b> so unlocking depends only on your own server. Your old passkey confirms it first; your data does not change.</p>
      <Show when={open()} fallback={<Btn variant="soft" class="mt-2" onClick={() => setOpen(true)}>Move passkey to {props.host}</Btn>}>
        <Label>Vault password</Label>
        <Input type="password" aria-label="Vault password" value={password()} onInput={(e) => setPassword(e.currentTarget.value)} autocomplete="current-password" />
        <div class="mt-2 flex gap-2">
          <Btn disabled={busy() || !password()} onClick={move}>{busy() ? 'Waiting for passkey…' : 'Move passkey'}</Btn>
          <Btn variant="ghost" disabled={busy()} onClick={() => { setOpen(false); setPassword('') }}>Cancel</Btn>
        </div>
      </Show>
    </div>
  </Show>
}

/** What the server's copy in Drive is doing, in a few words. */
function driveText(c: ServerConfig) {
  if (!c.google.drive) return 'off (Disconnect Google, then Connect Google, and allow Drive)'
  const d = c.drive
  if (d?.pending) return `copying, ${d.pending} file${d.pending === 1 ? '' : 's'} left`
  if (d?.at) return `up to date (${new Date(d.at).toLocaleString()})`
  return 'starts with the next change'
}

/** Phone alerts (Firebase) and Google Calendar, both through the owner's own Google project. */
function ServerGoogleCard() {
  const [config, setConfig] = createSignal<ServerConfig>()
  const [editing, setEditing] = createSignal(false)
  const [firebase, setFirebase] = createSignal<FirebaseOptions | null>(null)
  const [clientId, setClientId] = createSignal('')
  const [secret, setSecret] = createSignal('')
  const [code, setCode] = createSignal('')
  const [busy, run] = useBusy()
  const load = () => serverConfig().then((c) => { setConfig(c); setClientId(c.google.clientId ?? ''); setFirebase(c.push) }).catch(() => setConfig(undefined))
  onMount(() => { void load() })
  const readFile = async (file: File) => {
    try { setFirebase(parseGoogleServices(await file.text())); toast('Firebase settings read') } catch (e) { toast(e instanceof Error ? e.message : String(e), true) }
  }
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast('Copied'))
  return <Show when={config()}>{(c) => <div class="mt-3 border-t border-neutral-800 pt-3">
    <p class="flex items-center gap-2 text-sm font-medium"><Bell size={14} />Phone alerts and Google Calendar</p>
    <Show when={c().google.configured} fallback={<p class="mt-1 text-sm text-neutral-400">Optional. Uses your own Google project, so reminders reach your phone even when Ember is closed, tasks can go to your Google Calendar, and your Google Drive keeps a sealed copy of this server.</p>}>
      <ul class="mt-1 space-y-0.5 text-sm text-neutral-400">
        <li>Google: {c().google.connected ? <b class="text-neutral-200">{c().google.email ?? 'connected'}</b> : 'not connected yet'}</li>
        <li><CalendarDays size={13} class="mr-1 inline" />Calendar: {c().google.calendar ? 'on' : 'off'}</li>
        <li><Bell size={13} class="mr-1 inline" />Phone alerts: {c().pushReady ? `ready, ${c().pushDevices} phone${c().pushDevices === 1 ? '' : 's'}` : c().push ? 'connect Google to finish' : 'off'}{c().thisDevicePush ? ' (this phone included)' : ''}</li>
        <Show when={c().google.connected}><li><HardDrive size={13} class="mr-1 inline" />Google Drive copy: {driveText(c())}</li></Show>
        <Show when={c().drive?.error}><li class="text-amber-300">{c().drive!.error}</li></Show>
        <Show when={c().pushError}><li class="text-amber-300">{c().pushError}</li></Show>
      </ul>
    </Show>
    <div class="mt-2 flex flex-wrap gap-2">
      <Show when={c().google.configured}>
        <Show when={c().google.connected} fallback={<Btn disabled={busy()} onClick={() => run(async () => { location.href = await serverGoogleStart() })}>Connect Google</Btn>}>
          <Btn variant="ghost" disabled={busy()} onClick={() => run(async () => { if (!confirm('Disconnect Google? Phone alerts and Calendar stop until you connect again.')) return; await serverGoogleDisconnect(); await load() })}>Disconnect Google</Btn>
          <Show when={Capacitor.isNativePlatform() && c().pushReady && !c().thisDevicePush}>
            <Btn variant="soft" disabled={busy()} onClick={() => run(async () => { if (await ensureServerPush()) toast('Phone alerts on for this phone'); await load() })}>Turn on alerts for this phone</Btn>
          </Show>
        </Show>
      </Show>
      <Btn variant="soft" disabled={busy()} onClick={() => setEditing(!editing())}>{c().google.configured ? 'Change setup' : 'Set up'}</Btn>
    </div>
    <Show when={editing()}><div class="mt-2 rounded-xl bg-neutral-950/50 p-3">
      <p class="text-sm text-neutral-400">Follow the guide’s “Phone alerts and Google Calendar” part. Add this redirect address to your Google OAuth client:</p>
      <div class="mt-1 flex items-center gap-2"><code class="min-w-0 flex-1 truncate rounded bg-neutral-900 px-2 py-1 text-xs">{c().redirect}</code><Btn variant="soft" class="px-2.5 py-1.5" aria-label="Copy redirect address" onClick={() => copy(c().redirect)}><Copy size={14} /></Btn></div>
      <Label hint="from Firebase, for phone alerts">google-services.json</Label>
      <input type="file" accept="application/json,.json" aria-label="google-services.json" class="text-sm" onChange={(e) => { const file = e.currentTarget.files?.[0]; if (file) void readFile(file) }} />
      <Show when={firebase()}>{(fb) => <p class="mt-1 text-xs text-neutral-500">Firebase project: {fb().projectId} <button class="ml-1 underline" onClick={() => setFirebase(null)}>remove</button></p>}</Show>
      <Label hint="Web application client">Google OAuth client ID</Label>
      <Input value={clientId()} onInput={(e) => setClientId(e.currentTarget.value)} placeholder="1234-abc.apps.googleusercontent.com" autocomplete="off" />
      <Label hint={c().google.configured ? 'leave empty to keep the saved one' : undefined}>Client secret</Label>
      <Input type="password" value={secret()} onInput={(e) => setSecret(e.currentTarget.value)} autocomplete="off" />
      <Label hint="the phrase you chose in Cloudflare">Setup code</Label>
      <Input type="password" value={code()} onInput={(e) => setCode(e.currentTarget.value)} autocomplete="off" />
      <div class="mt-3 flex flex-wrap gap-2">
        <Btn disabled={busy() || !clientId().trim() || code().trim().length < 12} onClick={() => run(async () => {
          await serverSaveGoogle({ code: code(), clientId: clientId().trim(), clientSecret: secret() || undefined, firebase: firebase() ?? undefined })
          setSecret(''); setCode(''); setEditing(false); await load(); toast('Saved. Now connect Google.')
        })}>Save</Btn>
        <Show when={c().google.configured}><Btn variant="danger" disabled={busy() || code().trim().length < 12} onClick={() => run(async () => {
          if (!confirm('Remove your Google project from the server? Phone alerts and Calendar stop.')) return
          await serverRemoveGoogle(code()); setCode(''); setEditing(false); await load()
        })}>Remove</Btn></Show>
      </div>
    </div></Show>
  </div>}</Show>
}
