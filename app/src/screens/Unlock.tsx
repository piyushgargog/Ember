import { For, Index, Match, Show, Switch, createSignal, onCleanup, onMount } from 'solid-js'
import { Flame, Fingerprint, Delete, PenLine } from 'lucide-solid'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Btn, Input, Label, Card, toast, toastErr } from '../components/ui'
import { unlockWithPin, unlockFull, quickUnlockAvailable, hasLocalSecretKey, hasLocalWebPasskey, hasBrowserUnlock, unlockInThisBrowser, recover, addSitePasskeyFromRecovery } from '../lib/session'
import { getMeta } from '../db/db'
import { cancelPendingRestore, hasPendingRestore } from '../sync/backup'
import { useVault } from '../store/vault'
import { dropLocal, inboxReady, knownPeers, MAX_DROP_CHARS, type Peer } from '../lib/inbox'
import { emberLink } from '../lib/links'
import { consumePendingLink, whileLocked } from '../lib/deepLinks'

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
type Mode = keyof typeof SUBTITLE

const focusSoon = (el: HTMLElement) => queueMicrotask(() => el.focus())

export default function Unlock() {
  const [mode, setMode] = createSignal<Mode | null>(null)
  const [needSk, setNeedSk] = createSignal(false)
  const [bio, setBio] = createSignal(false)
  const [localPasskey, setLocalPasskey] = createSignal(false)
  const [localUnlock, setLocalUnlock] = createSignal(false)
  const [staged, setStaged] = createSignal(false)
  onMount(async () => {
    setStaged(await hasPendingRestore())
    const q = await quickUnlockAvailable()
    setNeedSk(!(await hasLocalSecretKey()))
    const browserUnlock = !Capacitor.isNativePlatform() && await hasBrowserUnlock()
    setLocalUnlock(browserUnlock)
    if (!Capacitor.isNativePlatform()) setLocalPasskey(await hasLocalWebPasskey())
    if (q.needFull && q.pin) toast('It has been 14 days — unlock with your password so you don’t forget it')
    if (Capacitor.isNativePlatform() && q.pin && !q.needFull && (await getMeta('bioEnrolled'))) setBio(true)
    setMode(browserUnlock ? 'local' : q.pin && !q.needFull ? 'pin' : 'full')
  })
  return <Show when={mode()}>{(m) => <div class="mx-auto flex min-h-full max-w-sm flex-col justify-center px-6 py-10">
    <div class="mb-9 flex flex-col items-center text-center">
      <div class="kindle mb-4 grid size-14 place-items-center rounded-2xl bg-orange-400 text-neutral-950"><Flame size={28} /></div>
      <h1 class="text-[1.75rem] font-bold">Ember is locked</h1>
      <p class="mt-1 text-sm text-neutral-400">{SUBTITLE[m()]}</p>
    </div>
    <Switch>
      <Match when={m() === 'pin'}><PinPad bio={bio()} /></Match>
      <Match when={m() === 'full'}><Full needSk={needSk()} localPasskey={localPasskey()} localUnlock={localUnlock()} /></Match>
      <Match when={m() === 'local'}><LocalUnlock /></Match>
      <Match when={m() === 'recovery'}><Recovery /></Match>
      <Match when={m() === 'new-site'}><SitePasskey /></Match>
    </Switch>
    <LockedNote />
    <div class="mt-8 flex flex-col gap-1 border-t border-neutral-800 pt-4">
      <Show when={import.meta.env.VITE_EMBER_ENABLE_SITE_MIGRATION === '1' && m() !== 'new-site'}>
        <Btn variant="soft" onClick={() => setMode('new-site')}>{Capacitor.isNativePlatform() ? 'Add phone passkey for the new site' : 'Add a passkey for this new site'}</Btn></Show>
      <Show when={m() !== 'full'}><Btn variant="ghost" onClick={() => setMode('full')}>Use password + passkey</Btn></Show>
      <Show when={m() !== 'local' && localUnlock()}><Btn variant="ghost" onClick={() => setMode('local')}>Use this browser's device passphrase</Btn></Show>
      <Show when={m() !== 'recovery'}><Btn variant="ghost" onClick={() => setMode('recovery')}>Use recovery code</Btn></Show>
      <Show when={staged()}><Btn variant="ghost" onClick={() => cancelPendingRestore().then(() => toast('Restore cancelled. Nothing was changed.')).catch(toastErr)}>Cancel this restore and start again</Btn></Show>
    </div>
  </div>}</Show>
}

function SitePasskey() {
  const [code, setCode] = createSignal('')
  const [secret, setSecret] = createSignal('')
  const [password, setPassword] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const ready = () => !busy() && !!code().trim() && !!secret().trim() && !!password()
  return <form onSubmit={async (event) => {
    event.preventDefault()
    if (!ready()) return
    setBusy(true)
    try {
      const synced = await addSitePasskeyFromRecovery(code(), secret(), password())
      toast(synced ? 'New site passkey added and vault entry synced' : 'New site passkey added. Open Settings → Sync Drive to publish the vault entry.')
    } catch (error) { toastErr(error) }
    finally { setBusy(false); setCode(''); setSecret(''); setPassword('') }
  }}>
    <p class="text-sm text-neutral-400">Use your Recovery Kit and your current master password. Ember will add a passkey on this site and keep your existing passkeys.</p>
    <Label>Recovery Code</Label><Input aria-label="Recovery Code" type="password" autocomplete="off" value={code()} onInput={(e) => setCode(e.currentTarget.value)} />
    <Label>Secret Key</Label><Input aria-label="Secret Key" type="password" autocomplete="off" value={secret()} onInput={(e) => setSecret(e.currentTarget.value)} />
    <Label>Master password</Label><Input aria-label="Master password" type="password" autocomplete="current-password" value={password()} onInput={(e) => setPassword(e.currentTarget.value)} />
    <Btn class="mt-4 w-full" disabled={!ready()}>Add new site passkey</Btn>
  </form>
}

function PinPad(props: { bio: boolean }) {
  const [pin, setPin] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const go = async (p = pin()) => { setBusy(true); try { await unlockWithPin(p) } catch (e) { toastErr(e); setPin('') } finally { setBusy(false) } }
  const tryBio = async () => {
    try { const r = await Biometric.unlock({ reason: 'Unlock Ember' }); await unlockWithPin(r.secret) } catch (e) { if (!/cancel|use pin|negative/i.test(String((e as Error)?.message ?? e))) toastErr(e) }
  }
  const press = (d: string) => setPin((p) => (p + d).slice(0, 12))
  onMount(() => {
    if (props.bio) void tryBio()
    const k = (e: KeyboardEvent) => { if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1)); else if (e.key === 'Enter' && pin().length >= 6 && !busy()) void go() }
    window.addEventListener('keydown', k); onCleanup(() => window.removeEventListener('keydown', k))
  })
  const key = 'rounded-2xl border border-neutral-800 bg-neutral-900 py-4 font-display text-2xl font-medium active:bg-neutral-800'
  return <>
    <div role="status" aria-label={`${pin().length} digits entered`} class="mb-7 flex justify-center gap-2.5"><Index each={Array.from({ length: Math.max(6, pin().length) })}>{(_, i) => <div class={`size-3 rounded-full transition-colors ${i < pin().length ? 'bg-orange-400' : 'bg-neutral-800'}`} />}</Index></div>
    <div class="grid grid-cols-3 gap-3">
      <Index each={['1', '2', '3', '4', '5', '6', '7', '8', '9']}>{(d) => <button type="button" onClick={() => press(d())} class={key}>{d()}</button>}</Index>
      <button type="button" onClick={tryBio} disabled={!props.bio} aria-label="Unlock with fingerprint" class="rounded-2xl py-4 text-neutral-300 disabled:opacity-0"><Fingerprint class="mx-auto" /></button>
      <button type="button" onClick={() => press('0')} class={key}>0</button>
      <button type="button" onClick={() => setPin(pin().slice(0, -1))} aria-label="Delete last digit" class="rounded-2xl py-4 text-neutral-300"><Delete class="mx-auto" /></button>
    </div>
    <Btn id="pin-go" class="mt-4 w-full" disabled={pin().length < 6 || busy()} onClick={() => go()}>{busy() ? 'Unlocking…' : 'Unlock'}</Btn>
  </>
}

function LocalUnlock() {
  const [master, setMaster] = createSignal('')
  const [device, setDevice] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  return <form onSubmit={async (event) => {
    event.preventDefault()
    if (busy() || !master() || !device()) return
    setBusy(true)
    try { await unlockInThisBrowser(master(), device()) } catch (error) { toastErr(error) }
    finally { setBusy(false); setDevice('') }
  }}>
    <Label>Master password</Label><Input ref={focusSoon} type="password" autocomplete="current-password" value={master()} onInput={(e) => setMaster(e.currentTarget.value)} />
    <Label>Ember device passphrase</Label><Input type="password" autocomplete="off" value={device()} onInput={(e) => setDevice(e.currentTarget.value)} />
    <Btn class="mt-4 w-full" type="submit" disabled={busy() || !master() || !device()}>Unlock in this browser</Btn>
  </form>
}

function Full(props: { needSk: boolean; localPasskey: boolean; localUnlock: boolean }) {
  const [pw, setPw] = createSignal(''), [sk, setSk] = createSignal('')
  const [enableLocal, setEnableLocal] = createSignal(false)
  const [device, setDevice] = createSignal('')
  const [confirmDevice, setConfirmDevice] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const disabled = () => !pw() || busy() || (enableLocal() && (device().trim().length < 12 || device() !== confirmDevice()))
  const go = async (onThisDevice = props.localPasskey) => {
    if (disabled()) return
    setBusy(true)
    try { await unlockFull(pw(), props.needSk ? sk() : undefined, onThisDevice, enableLocal() ? device() : undefined) }
    catch (e) { toastErr(e) } finally { setBusy(false) }
  }
  return <>
    <Label>Master password</Label><Input ref={focusSoon} type="password" value={pw()} onInput={(e) => setPw(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') void go() }} />
    <Show when={props.needSk}><Label>Secret Key (from Recovery Kit)</Label><Input value={sk()} onInput={(e) => setSk(e.currentTarget.value)} placeholder="SK-XXXXX-…" class="font-mono" /></Show>
    <Show when={!Capacitor.isNativePlatform() && !props.localUnlock}>
      <label class="mt-4 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enableLocal()} onChange={(e) => setEnableLocal(e.currentTarget.checked)} />Enable local unlock in this browser
      </label>
      <Show when={enableLocal()}>
        <p class="mt-2 text-sm text-neutral-400">Choose a separate Ember passphrase for this browser. Use at least 12 characters. This replaces its quick PIN if one was set.</p>
        <Label>New Ember device passphrase</Label><Input type="password" autocomplete="new-password" value={device()} onInput={(e) => setDevice(e.currentTarget.value)} />
        <Label>Confirm device passphrase</Label><Input type="password" autocomplete="new-password" value={confirmDevice()} onInput={(e) => setConfirmDevice(e.currentTarget.value)} />
      </Show>
    </Show>
    <Btn class="mt-4 w-full" disabled={disabled()} onClick={() => go()}><Fingerprint size={16} class="mr-2 inline" />{busy() ? 'Checking passkey…' : props.localPasskey ? 'Unlock with this computer’s passkey' : 'Unlock with passkey'}</Btn>
    <Show when={props.localPasskey}><Btn class="mt-2 w-full" variant="ghost" disabled={disabled()} onClick={() => go(false)}>Use phone or another passkey</Btn></Show>
  </>
}

function Recovery() {
  const [code, setCode] = createSignal(''), [pw, setPw] = createSignal(''), [pw2, setPw2] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [newSk, setNewSk] = createSignal<{ sk: string; dk: Uint8Array } | null>(null)
  const go = async () => {
    if (pw().length < 12 || pw() !== pw2()) return toast('New password must be 12+ characters and match', true)
    setBusy(true)
    try { const r = await recover(code(), pw(), Capacitor.isNativePlatform() ? 'Phone' : 'Web'); if (r.secretKeyChanged) setNewSk({ sk: r.secretKey, dk: r.dk }); else toast('Recovered — new password and passkey are set') } catch (e) { toastErr(e) } finally { setBusy(false) }
  }
  return <Show when={newSk()} fallback={<>
    <p class="text-sm text-neutral-400">The Recovery Code opens your vault. Then choose a new master password and create a new passkey. Old passkeys stop working.</p>
    <Label>Recovery code</Label><Input value={code()} onInput={(e) => setCode(e.currentTarget.value)} placeholder="RC-XXXXX-…" class="font-mono" />
    <Label>New master password</Label><Input type="password" value={pw()} onInput={(e) => setPw(e.currentTarget.value)} />
    <Label>Confirm</Label><Input type="password" value={pw2()} onInput={(e) => setPw2(e.currentTarget.value)} />
    <Btn class="mt-4 w-full" disabled={!code() || busy()} onClick={go}>{busy() ? 'Recovering…' : 'Recover'}</Btn>
  </>}>{(k) => <Card class="p-4"><p class="font-medium">Your new Secret Key</p><p class="mt-1 text-sm text-neutral-400">Write it in your Recovery Kit now. Every new device needs it.</p><div class="mt-3 break-all rounded-lg bg-neutral-950 p-3 font-mono text-glow">{k().sk}</div><Btn class="mt-3 w-full" onClick={() => useVault.getState().openWith(k().dk)}>I wrote it down — open Ember</Btn></Card>}</Show>
}

/**
 * Write something down without unlocking. It is sealed at once to this device's post-quantum key (X-Wing:
 * X25519 + ML-KEM-768), or to another of your devices through your server, and opens only after unlock.
 * Text shared into Ember while locked is sealed the same way straight away.
 */
function LockedNote() {
  const [ready, setReady] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  const [text, setText] = createSignal('')
  const [peers, setPeers] = createSignal<Peer[]>([])
  const [to, setTo] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  onMount(async () => {
    if (!(await inboxReady())) return
    setReady(true)
    setPeers(await knownPeers())
    onCleanup(whileLocked(async (url) => {
      const link = emberLink(url)
      const shared = link?.host === 'share' ? (link.params.get('text') ?? '').trim() : ''
      if (shared) {
        try { await dropLocal(shared, true); consumePendingLink(url); toast('Shared text sealed. It opens after unlock.') } catch (e) { toastErr(e) }
      } else if (link?.host === 'add' || link?.host === 'voice') setOpen(true)
    }))
  })
  const save = async () => {
    if (!text().trim() || busy()) return
    setBusy(true)
    try {
      const peer = peers().find((p) => p.device === to())
      if (peer) { const { sendToPeer } = await import('../sync/inboxSync'); await sendToPeer(peer, text()); toast(`Sealed and sent to ${peer.name}. It opens after unlock there.`) }
      else { await dropLocal(text()); toast('Sealed. It opens after you unlock.') }
      setText(''); setOpen(false)
    } catch (e) { toastErr(e) } finally { setBusy(false) }
  }
  return <Show when={ready()}>
    <Show when={open()} fallback={<Btn class="mt-6 w-full" variant="soft" onClick={() => setOpen(true)}><PenLine size={16} class="mr-2 inline" />Note it now, add after unlock</Btn>}>
      <Card class="mt-6 p-4">
        <textarea ref={focusSoon} rows={3} maxLength={MAX_DROP_CHARS} value={text()} onInput={(e) => setText(e.currentTarget.value)}
          placeholder="Buy milk tomorrow morning…" class="w-full resize-none rounded-xl border border-neutral-800 bg-neutral-950 px-3 py-2 text-base outline-none focus:border-orange-400" />
        <Show when={peers().length}>
          <Label>Send to</Label>
          <select value={to()} onChange={(e) => setTo(e.currentTarget.value)} class="w-full rounded-xl border border-neutral-800 bg-neutral-950 px-3 py-2">
            <option value="">This device</option>
            <For each={peers()}>{(p) => <option value={p.device}>{p.name}</option>}</For>
          </select>
        </Show>
        <p class="mt-2 text-xs text-neutral-500">Sealed right away with post-quantum encryption. Nobody can read it until Ember is unlocked{to() ? ' on that device' : ''}.</p>
        <div class="mt-3 flex gap-2">
          <Btn class="flex-1" disabled={!text().trim() || busy()} onClick={save}>{busy() ? 'Sealing…' : 'Seal and keep'}</Btn>
          <Btn variant="ghost" onClick={() => { setOpen(false); setText('') }}>Cancel</Btn>
        </div>
      </Card>
    </Show>
  </Show>
}
