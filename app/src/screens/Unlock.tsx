import { useEffect, useState } from 'react'
import { Flame, Fingerprint, Delete } from 'lucide-react'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Btn, Input, Label, Card, toast, toastErr } from '../components/ui'
import { unlockWithPin, unlockFull, quickUnlockAvailable, hasLocalSecretKey, hasLocalWebPasskey, hasBrowserUnlock, unlockInThisBrowser, recover, addSitePasskeyFromRecovery } from '../lib/session'
import { getMeta } from '../db/db'
import { cancelPendingRestore, hasPendingRestore } from '../sync/backup'
import { useVault } from '../store/vault'

// Android biometric unlock: data key wrapped by a Keystore key that needs fingerprint (BiometricPlugin.kt).
interface BiometricPlugin { available(): Promise<{ available: boolean; enrolled: boolean }>; unlock(o: { reason: string }): Promise<{ secret: string }>; enroll(o: { secret: string }): Promise<void> }
export const Biometric = registerPlugin<BiometricPlugin>('Biometric')

const SUBTITLE = {
  pin: 'Enter your PIN',
  full: 'Master password and passkey',
  local: 'Master password and this browser’s passphrase',
  recovery: 'Recover with your Recovery Kit',
  'new-site': 'Add a passkey for this site',
} as const

export default function Unlock() {
  const [mode, setMode] = useState<'pin' | 'full' | 'recovery' | 'local' | 'new-site' | null>(null)
  const [needSk, setNeedSk] = useState(false)
  const [bio, setBio] = useState(false)
  const [localPasskey, setLocalPasskey] = useState(false)
  const [localUnlock, setLocalUnlock] = useState(false)
  const [staged, setStaged] = useState(false)
  useEffect(() => {
    (async () => {
      setStaged(await hasPendingRestore())
      const q = await quickUnlockAvailable()
      setNeedSk(!(await hasLocalSecretKey()))
      const browserUnlock = !Capacitor.isNativePlatform() && await hasBrowserUnlock()
      setLocalUnlock(browserUnlock)
      if (!Capacitor.isNativePlatform()) setLocalPasskey(await hasLocalWebPasskey())
      setMode(browserUnlock ? 'local' : q.pin && !q.needFull ? 'pin' : 'full')
      if (q.needFull && q.pin) toast('It has been 14 days — unlock with your password so you don’t forget it')
      if (Capacitor.isNativePlatform() && q.pin && !q.needFull && (await getMeta('bioEnrolled'))) setBio(true)
    })()
  }, [])
  if (!mode) return null
  return <div className="mx-auto flex min-h-full max-w-sm flex-col justify-center px-6 py-10">
    <div className="mb-9 flex flex-col items-center text-center">
      <div className="kindle mb-4 grid size-14 place-items-center rounded-2xl bg-orange-400 text-neutral-950"><Flame size={28} /></div>
      <h1 className="text-[1.75rem] font-bold">Ember is locked</h1>
      <p className="mt-1 text-sm text-neutral-400">{SUBTITLE[mode]}</p>
    </div>
    {mode === 'pin' && <PinPad bio={bio} />}
    {mode === 'full' && <Full needSk={needSk} localPasskey={localPasskey} localUnlock={localUnlock} />}
    {mode === 'local' && <LocalUnlock />}
    {mode === 'recovery' && <Recovery />}
    {mode === 'new-site' && <SitePasskey />}
    <div className="mt-8 flex flex-col gap-1 border-t border-neutral-800 pt-4">
      {import.meta.env.VITE_EMBER_ENABLE_SITE_MIGRATION === '1' && mode !== 'new-site' &&
        <Btn variant="soft" onClick={() => setMode('new-site')}>{Capacitor.isNativePlatform() ? 'Add phone passkey for the new site' : 'Add a passkey for this new site'}</Btn>}
      {mode !== 'full' && <Btn variant="ghost" onClick={() => setMode('full')}>Use password + passkey</Btn>}
      {mode !== 'local' && localUnlock && <Btn variant="ghost" onClick={() => setMode('local')}>Use this browser's device passphrase</Btn>}
      {mode !== 'recovery' && <Btn variant="ghost" onClick={() => setMode('recovery')}>Use recovery code</Btn>}
      {staged && <Btn variant="ghost" onClick={() => cancelPendingRestore().then(() => toast('Restore cancelled. Nothing was changed.')).catch(toastErr)}>Cancel this restore and start again</Btn>}
    </div>
  </div>
}

function SitePasskey() {
  const [code, setCode] = useState('')
  const [secret, setSecret] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  return <form onSubmit={async (event) => {
    event.preventDefault()
    if (busy || !code.trim() || !secret.trim() || !password) return
    setBusy(true)
    try {
      const synced = await addSitePasskeyFromRecovery(code, secret, password)
      toast(synced ? 'New site passkey added and vault entry synced' : 'New site passkey added. Open Settings → Sync Drive to publish the vault entry.')
    } catch (error) { toastErr(error) }
    finally { setBusy(false); setCode(''); setSecret(''); setPassword('') }
  }}>
    <p className="text-sm text-neutral-400">Use your Recovery Kit and your current master password. Ember will add a passkey on this site and keep your existing passkeys.</p>
    <Label>Recovery Code</Label><Input aria-label="Recovery Code" type="password" autoComplete="off" value={code} onChange={(e) => setCode(e.target.value)} />
    <Label>Secret Key</Label><Input aria-label="Secret Key" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
    <Label>Master password</Label><Input aria-label="Master password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
    <Btn className="mt-4 w-full" disabled={busy || !code.trim() || !secret.trim() || !password}>Add new site passkey</Btn>
  </form>
}

function PinPad({ bio }: { bio: boolean }) {
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (p = pin) => { setBusy(true); try { await unlockWithPin(p) } catch (e) { toastErr(e); setPin('') } finally { setBusy(false) } }
  const tryBio = async () => {
    try { const r = await Biometric.unlock({ reason: 'Unlock Ember' }); await unlockWithPin(r.secret) } catch (e) { if (!/cancel|use pin|negative/i.test(String((e as Error)?.message ?? e))) toastErr(e) }
  }
  useEffect(() => { if (bio) tryBio() }, [bio]) // eslint-disable-line
  const press = (d: string) => { const n = (pin + d).slice(0, 12); setPin(n) }
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (/^\d$/.test(e.key)) setPin((p) => (p + e.key).slice(0, 12)); else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1)); else if (e.key === 'Enter') document.getElementById('pin-go')?.click() }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [])
  return <>
    <div role="status" aria-label={`${pin.length} digits entered`} className="mb-7 flex justify-center gap-2.5">{Array.from({ length: Math.max(6, pin.length) }).map((_, i) => <div key={i} className={`size-3 rounded-full transition-colors ${i < pin.length ? 'bg-orange-400' : 'bg-neutral-800'}`} />)}</div>
    <div className="grid grid-cols-3 gap-3">
      {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button type="button" key={d} onClick={() => press(d)} className="rounded-2xl border border-neutral-800 bg-neutral-900 py-4 font-display text-2xl font-medium active:bg-neutral-800">{d}</button>)}
      <button type="button" onClick={tryBio} disabled={!bio} aria-label="Unlock with fingerprint" className="rounded-2xl py-4 text-neutral-300 disabled:opacity-0"><Fingerprint className="mx-auto" /></button>
      <button type="button" onClick={() => press('0')} className="rounded-2xl border border-neutral-800 bg-neutral-900 py-4 font-display text-2xl font-medium active:bg-neutral-800">0</button>
      <button type="button" onClick={() => setPin(pin.slice(0, -1))} aria-label="Delete last digit" className="rounded-2xl py-4 text-neutral-300"><Delete className="mx-auto" /></button>
    </div>
    <Btn id="pin-go" className="mt-4 w-full" disabled={pin.length < 6 || busy} onClick={() => go()}>{busy ? 'Unlocking…' : 'Unlock'}</Btn>
  </>
}

function LocalUnlock() {
  const [master, setMaster] = useState('')
  const [device, setDevice] = useState('')
  const [busy, setBusy] = useState(false)
  return <form onSubmit={async (event) => {
    event.preventDefault()
    if (busy || !master || !device) return
    setBusy(true)
    try { await unlockInThisBrowser(master, device) } catch (error) { toastErr(error) }
    finally { setBusy(false); setDevice('') }
  }}>
    <Label>Master password</Label><Input type="password" autoComplete="current-password" value={master} onChange={(e) => setMaster(e.target.value)} autoFocus />
    <Label>Ember device passphrase</Label><Input type="password" autoComplete="off" value={device} onChange={(e) => setDevice(e.target.value)} />
    <Btn className="mt-4 w-full" type="submit" disabled={busy || !master || !device}>Unlock in this browser</Btn>
  </form>
}

function Full({ needSk, localPasskey, localUnlock }: { needSk: boolean; localPasskey: boolean; localUnlock: boolean }) {
  const [pw, setPw] = useState(''), [sk, setSk] = useState('')
  const [enableLocal, setEnableLocal] = useState(false)
  const [device, setDevice] = useState('')
  const [confirmDevice, setConfirmDevice] = useState('')
  const [busy, setBusy] = useState(false)
  const disabled = !pw || busy || (enableLocal && (device.trim().length < 12 || device !== confirmDevice))
  const go = async (onThisDevice = localPasskey) => {
    if (disabled) return
    setBusy(true)
    try { await unlockFull(pw, needSk ? sk : undefined, onThisDevice, enableLocal ? device : undefined) }
    catch (e) { toastErr(e) } finally { setBusy(false) }
  }
  return <>
    <Label>Master password</Label><Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} autoFocus />
    {needSk && <><Label>Secret Key (from Recovery Kit)</Label><Input value={sk} onChange={(e) => setSk(e.target.value)} placeholder="SK-XXXXX-…" className="font-mono" /></>}
    {!Capacitor.isNativePlatform() && !localUnlock && <>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enableLocal} onChange={(e) => setEnableLocal(e.target.checked)} />Enable local unlock in this browser
      </label>
      {enableLocal && <>
        <p className="mt-2 text-sm text-neutral-400">Choose a separate Ember passphrase for this browser. Use at least 12 characters. This replaces its quick PIN if one was set.</p>
        <Label>New Ember device passphrase</Label><Input type="password" autoComplete="new-password" value={device} onChange={(e) => setDevice(e.target.value)} />
        <Label>Confirm device passphrase</Label><Input type="password" autoComplete="new-password" value={confirmDevice} onChange={(e) => setConfirmDevice(e.target.value)} />
      </>}
    </>}
    <Btn className="mt-4 w-full" disabled={disabled} onClick={() => go()}><Fingerprint size={16} className="mr-2 inline" />{busy ? 'Checking passkey…' : localPasskey ? 'Unlock with this computer’s passkey' : 'Unlock with passkey'}</Btn>
    {localPasskey && <Btn className="mt-2 w-full" variant="ghost" disabled={disabled} onClick={() => go(false)}>Use phone or another passkey</Btn>}
  </>
}

function Recovery() {
  const [code, setCode] = useState(''), [pw, setPw] = useState(''), [pw2, setPw2] = useState('')
  const [busy, setBusy] = useState(false)
  const [newSk, setNewSk] = useState<{ sk: string; dk: Uint8Array } | null>(null)
  const go = async () => {
    if (pw.length < 12 || pw !== pw2) return toast('New password must be 12+ characters and match', true)
    setBusy(true)
    try { const r = await recover(code, pw, Capacitor.isNativePlatform() ? 'Phone' : 'Web'); if (r.secretKeyChanged) setNewSk({ sk: r.secretKey, dk: r.dk }); else toast('Recovered — new password and passkey are set') } catch (e) { toastErr(e) } finally { setBusy(false) }
  }
  if (newSk) return <Card className="p-4"><p className="font-medium">Your new Secret Key</p><p className="mt-1 text-sm text-neutral-400">Write it in your Recovery Kit now. Every new device needs it.</p><div className="mt-3 break-all rounded-lg bg-neutral-950 p-3 font-mono text-glow">{newSk.sk}</div><Btn className="mt-3 w-full" onClick={() => useVault.getState().openWith(newSk.dk)}>I wrote it down — open Ember</Btn></Card>
  return <>
    <p className="text-sm text-neutral-400">The Recovery Code opens your vault. Then choose a new master password and create a new passkey. Old passkeys stop working.</p>
    <Label>Recovery code</Label><Input value={code} onChange={(e) => setCode(e.target.value)} placeholder="RC-XXXXX-…" className="font-mono" />
    <Label>New master password</Label><Input type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
    <Label>Confirm</Label><Input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
    <Btn className="mt-4 w-full" disabled={!code || busy} onClick={go}>{busy ? 'Recovering…' : 'Recover'}</Btn>
  </>
}
