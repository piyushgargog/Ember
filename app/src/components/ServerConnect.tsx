import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Server, RefreshCw } from 'lucide-react'
import { Btn, Card, Input, Label, toast, useBusy } from './ui'
import { forgetServer, pairServer, probeServer, serverDevices, serverHost, serverLink, serverRemoveDevice, type ServerLink } from '../sync/server'
import { DriveVaultMismatchError, syncDrive } from '../sync/drive'

export const SETUP_GUIDE = 'https://github.com/piyushgargog/Ember/blob/main/docs/SELF-HOSTING.md'

/** On the web: is this page served by an Ember server? Then it is the server to use. */
export function useSameOriginServer() {
  const [origin, setOrigin] = useState<string | null>()
  useEffect(() => {
    if (Capacitor.isNativePlatform()) { setOrigin(null); return }
    probeServer(location.origin).then(() => setOrigin(location.origin), () => setOrigin(null))
  }, [])
  return origin
}

export function ServerConnectForm({ fixedUrl, deviceName, onConnected, action = 'Connect' }: {
  fixedUrl?: string | null; deviceName: string; onConnected: (link: ServerLink) => void | Promise<void>; action?: string
}) {
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [busy, run] = useBusy()
  return <div>
    {fixedUrl
      ? <p className="text-sm text-neutral-400">Server: <b className="text-neutral-200">{serverHost(fixedUrl)}</b></p>
      : <><Label hint="from Cloudflare, e.g. ember.yourname.workers.dev">Your Ember server</Label>
        <Input aria-label="Ember server address" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="ember.yourname.workers.dev" autoCapitalize="none" autoCorrect="off" inputMode="url" /></>}
    <Label hint="the phrase you chose in Cloudflare">Setup code</Label>
    <Input aria-label="Setup code" type="password" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
    <Btn className="mt-4" disabled={busy || (!fixedUrl && !address.trim()) || code.trim().length < 12} onClick={() => run(async () => {
      const link = await pairServer(fixedUrl ?? address, code, deviceName)
      setCode('')
      await onConnected(link)
    })}><Server size={16} className="mr-2 inline" />{busy ? 'Connecting…' : action}</Btn>
    {!fixedUrl && <p className="mt-3 text-sm text-neutral-500">No server yet? It takes about 5 minutes and is free: <a className="text-orange-300 underline" href={SETUP_GUIDE} target="_blank" rel="noreferrer">set up your own Ember server</a>. Only you control it; Ember’s makers never see it.</p>}
  </div>
}

type Device = Awaited<ReturnType<typeof serverDevices>>[number]

/** Settings card: connect, sync now, see and remove devices. */
export function ServerSyncCard({ deviceName }: { deviceName: string }) {
  const [link, setLink] = useState<ServerLink | null>()
  const [devices, setDevices] = useState<Device[]>()
  const [mismatch, setMismatch] = useState(false)
  const [busy, run] = useBusy()
  const sameOrigin = useSameOriginServer()
  const loadDevices = () => serverDevices().then(setDevices).catch(() => setDevices(undefined))
  useEffect(() => { serverLink().then((l) => { setLink(l ?? null); if (l) void loadDevices() }) }, [])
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

  if (link === undefined) return null
  return <Card>
    <h3 className="font-medium">Your Ember server</h3>
    {!link ? <>
      <p className="mb-2 mt-1 text-sm text-neutral-400">Sync your devices through a server only you own. Files are sealed on this device before upload.</p>
      <ServerConnectForm fixedUrl={sameOrigin} deviceName={deviceName} onConnected={async (l) => {
        setLink(l); void loadDevices()
        toast('Connected. Syncing…')
        await syncDrive().catch((error) => { if (error instanceof DriveVaultMismatchError) setMismatch(true); else throw error })
      }} />
    </> : <>
      <p className="mt-1 text-sm text-neutral-400">Encrypted sync with <b className="text-neutral-200">{serverHost(link.url)}</b></p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Btn disabled={busy} onClick={() => sync()}><RefreshCw size={14} className="mr-1 inline" />Sync now</Btn>
        <Btn variant="ghost" disabled={busy} onClick={() => run(async () => {
          if (!confirm('Disconnect this device from your Ember server? Your data stays on this device and on the server.')) return
          await forgetServer(); setLink(null); setDevices(undefined)
        })}>Disconnect</Btn>
      </div>
      {mismatch && <div className="mt-3 rounded-lg bg-amber-500/10 p-3 text-sm text-amber-200">
        <p>Your server holds a different Ember vault than this device.</p>
        <p className="mt-1">If this device has the vault you want everywhere, publish it. The server keeps the previous vault’s encrypted files.</p>
        <Btn variant="soft" className="mt-2" disabled={busy} onClick={() => {
          if (confirm('Make this device’s vault the one on your Ember server?')) sync(true)
        }}>Publish this device’s vault</Btn>
      </div>}
      {devices && <div className="mt-3 border-t border-neutral-800 pt-3">
        <p className="text-sm font-medium">Connected devices</p>
        <ul className="mt-1 space-y-1">{devices.map((d) => <li key={d.id} className="flex items-center justify-between gap-2 text-sm">
          <span>{d.name}{d.current ? ' (this device)' : ''} <span className="text-xs text-neutral-500">· last seen {new Date(d.seen).toLocaleDateString()}</span></span>
          {!d.current && <Btn variant="ghost" disabled={busy} onClick={() => run(async () => {
            if (!confirm(`Remove “${d.name}” from your Ember server? It will need the setup code to connect again.`)) return
            await serverRemoveDevice(d.id); await loadDevices()
          })}>Remove</Btn>}
        </li>)}</ul>
        <p className="mt-2 text-xs text-neutral-500">Lost a device? Remove it here, or change the setup code in Cloudflare to disconnect every device at once.</p>
      </div>}
    </>}
  </Card>
}
