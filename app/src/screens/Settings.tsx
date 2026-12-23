import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js'
import { Capacitor } from '@capacitor/core'
import { Lock, Cloud, CalendarDays, Download, Upload, FolderDown, Cpu, Fingerprint, KeyRound, Mail, MessageSquare, Clock } from 'lucide-solid'
import { Btn, Card, Header, Input, Label, Section, Toggle, toast, toastErr, useBusy } from '../components/ui'
import { setPin, addPasskey, verifyPin, hasBrowserUnlock } from '../lib/session'
import { removeBrowserUnlock } from '../lib/browserUnlock'
import { rescheduleNative } from '../lib/reminders'
import { delMeta } from '../db/db'
import { dataKey } from '../store/vault'
import { downloadBackup, importBackupFile, folderBackupSupported, backupNowToFolder, maybeDailyPhoneBackup } from '../sync/backup'
import { DriveVaultMismatchError, syncDrive } from '../sync/drive'
import { syncCalendar } from '../sync/calendar'
import { DEFAULT_REMINDER_RELAY, pairReminderPush, refreshBrowserReminderBinding, reminderPushPaired, removeReminderPush } from '../sync/reminderPush'
import { clearDriveAccess, getClientId, signedIn } from '../sync/google'
import { backgroundDriveAvailable, beginBackgroundDrive, disconnectBackgroundDrive, hasBackgroundDrive } from '../sync/driveOAuth'
import { getMeta, setMeta } from '../db/db'
import { Gemma, MODELS, isNative, type ModelStatus } from '../ai/engine'
import { standaloneApp } from '../lib/build'
import { ServerSyncCard } from '../components/ServerConnect'
import { DriveBackupCard } from '../components/DriveBackupCard'
import { driveBackupAvailable } from '../sync/driveBackup'
import { serverLink } from '../sync/server'
import { WEB_MODELS, useWebDownload, webDelete, webDownload, webExport, webImport, webStatus, type WebModelStatus } from '../ai/webllm'
import { Biometric } from './Unlock'
import { useVault } from '../store/vault'
import { scanSms, smsAutoOn, askGemmaAboutSms, saveSmsExpense, dismissUnreadSms } from '../lib/smsImport'
import type { SmsExpense, SmsMsg } from '../lib/sms'
import { cleanSenders, mailAuto, scanMail } from '../lib/bankMail'

export default function Settings() {
  const settings = useVault((s) => s.settings)
  const updateSettings = (patch: Parameters<ReturnType<typeof useVault.getState>['updateSettings']>[0]) => useVault.getState().updateSettings(patch)
  const lock = () => useVault.getState().lock()
  const [busy, run] = useBusy()
  const [cid, setCid] = createSignal(''), [rpId, setRpId] = createSignal('')
  const [driveMismatch, setDriveMismatch] = createSignal(false)
  const [linked, setLinked] = createSignal<boolean>()
  onMount(() => { serverLink().then((l) => setLinked(!!l)).catch(() => setLinked(false)) })
  const [drivePhoneStatus, setDrivePhoneStatus] = createSignal<string>()
  const [backgroundDrive, setBackgroundDrive] = createSignal(false)
  const [model, setModel] = createSignal<ModelStatus | null>(null)
  const [localUnlock, setLocalUnlock] = createSignal(false)
  const [wm, setWm] = createSignal<WebModelStatus | null>(null)
  const webDl = useWebDownload((s) => s)
  const smsUnread = useVault((st) => st.settings.smsUnread ?? [])
  const [smsAi, setSmsAi] = createSignal<{ msg: SmsMsg; e: SmsExpense | null }[] | null>(null)
  const [dl, setDl] = createSignal<{ received: number; total: number } | null>(null)
  const [smsOn, setSmsOn] = createSignal(false)
  const [mailOn, setMailOn] = createSignal(false)
  onMount(() => {
    getClientId().then((v) => setCid(v ?? ''))
    hasBackgroundDrive().then(setBackgroundDrive).catch(() => null)
    getMeta<string>('rpId').then((v) => setRpId(v ?? ''))
    if (Capacitor.isNativePlatform()) getMeta<boolean>('smsAuto').then(smsAutoOn).then(setSmsOn).catch(() => null)
    if (isNative() && !standaloneApp()) mailAuto().then(setMailOn).catch(() => null)
    if (!isNative()) hasBrowserUnlock().then(setLocalUnlock).catch(() => null)
    if (isNative()) {
      Gemma.status().then(setModel).catch(() => null)
      const h = Gemma.addListener('downloadProgress', setDl)
      onCleanup(() => { h.then((x) => x.remove()) })
    }
  })
  createEffect(() => {
    if (!isNative() && webDl().status !== 'downloading') webStatus().then(setWm).catch(() => null)
  })
  const downloading = () => { const s = webDl(); return s.status === 'downloading' ? s : null }
  const dlError = () => { const s = webDl(); return s.status === 'error' ? s.message : null }
  const removeSmsAi = (id: string) => setSmsAi((l) => l!.filter((x) => x.msg.id !== id))

  return <>
    <Header title="Settings" right={<Btn variant="soft" onClick={lock}><Lock size={16} class="mr-1 inline" />Lock</Btn>} />

    <Section title="Security">
      <Card>
        <Show when={localUnlock()} fallback={isNative() ? <ChangePin /> : <p class="text-sm text-neutral-400">Lock Ember and unlock with your passkey to set a device passphrase for this browser.</p>}>
          <Btn variant="soft" disabled={busy()} onClick={() => run(async () => {
            await removeBrowserUnlock()
            setLocalUnlock(false)
            toast('Local browser unlock removed')
          })}>Remove local browser unlock</Btn>
        </Show>
        <Show when={Capacitor.isNativePlatform()}><Btn variant="soft" class="mt-2" onClick={() => run(async () => {
          const pin = prompt('Enter your PIN to enable fingerprint unlock'); if (!pin) return
          await verifyPin(pin)
          const a = await Biometric.available(); if (!a.available || !a.enrolled) throw new Error('No fingerprint is set up on this phone')
          await Biometric.enroll({ secret: pin }); await setMeta('bioEnrolled', true); toast('Fingerprint unlock on')
        })}><Fingerprint size={14} class="mr-1 inline" />Enable fingerprint unlock</Btn></Show>
        <AddPasskey />
        <p class="mt-2 text-xs text-neutral-400">Ember locks after one minute of inactivity. Reminder notifications ask you to open Ember for details.</p>
      </Card>
    </Section>

    <Show when={!standaloneApp()} fallback={<Section title="Sync"><ServerSyncCard deviceName="Phone" /></Section>}><Section title="Sync & calendar">
      <ServerSyncCard deviceName={isNative() ? 'Phone' : 'Web'} />
      <Show when={driveBackupAvailable()}><DriveBackupCard /></Show>
      {/* With a server, the server syncs and Drive keeps daily backups; Drive sync is for setups without one. */}
      <Show when={linked() === false}><Card>
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div><h3 class="font-medium">Google Drive</h3><p class="mt-1 text-sm text-neutral-400">Encrypted vault sync{settings().googleEmail ? ` · ${settings().googleEmail}` : ''}</p></div>
          <Show when={backgroundDrive()}><span class="text-sm text-emerald-300">Background sync connected</span></Show>
        </div>
        <div class="mt-3 flex flex-wrap gap-2">
          <Btn disabled={busy()} onClick={() => run(async () => {
            try {
              const r = await syncDrive()
              setDriveMismatch(false)
              toast(`Drive synced: ${r.pulled} in, ${r.pushed} out${r.pending ? ', background upload pending' : ''}${r.conflicts ? `, ${r.conflicts} conflict copies` : ''}${r.unreadable ? `, ${r.unreadable} unreadable files skipped` : ''}`)
              if (!isNative()) {
                void refreshBrowserReminderBinding().then((paired) => {
                  setDrivePhoneStatus(paired ? 'Phone reminders paired' : 'No phone paired for background reminders')
                }).catch(() => setDrivePhoneStatus('Could not load the paired phone from Drive'))
              }
            } catch (error) {
              setDriveMismatch(error instanceof DriveVaultMismatchError)
              throw error
            }
          })}><Cloud size={14} class="mr-1 inline" />Sync Drive</Btn>
        </div>
        <Show when={backgroundDriveAvailable()}><div class="mt-3 border-t border-neutral-800 pt-3">
          <p class="text-sm font-medium">Background Drive</p>
          <p class="mt-1 text-xs text-neutral-400">{backgroundDrive() ? 'Connected. Ember can renew Drive access after a refresh.' : 'Connect once to resume sync after refreshing this browser.'}</p>
          <div class="mt-2 flex flex-wrap gap-2">
            <Btn variant="soft" disabled={busy()} onClick={() => run(() => beginBackgroundDrive(settings().googleEmail))}>{backgroundDrive() ? 'Reconnect background Drive' : 'Connect background Drive'}</Btn>
            <Show when={backgroundDrive()}><Btn variant="ghost" disabled={busy()} onClick={() => run(async () => {
              await disconnectBackgroundDrive()
              clearDriveAccess()
              setBackgroundDrive(false)
            })}>Disconnect</Btn></Show>
          </div>
        </div></Show>
        <div class="mt-2 space-y-1 text-xs text-neutral-400" aria-live="polite">
          <Show when={!isNative() && !backgroundDrive() && settings().googleEmail && !signedIn()}><p>Reconnect Google to resume Drive sync.</p></Show>
          <Show when={settings().lastDriveSync}>{(at) => <p>Last successful sync <time datetime={new Date(at()).toISOString()}>{new Date(at()).toLocaleString()}</time></p>}</Show>
          <Show when={drivePhoneStatus()}><p>{drivePhoneStatus()}</p></Show>
        </div>
        <Show when={driveMismatch()}><div class="mt-3 rounded-lg bg-amber-500/10 p-3 text-sm text-amber-200">
          <p>Drive and this device have different Ember vaults.</p>
          <Show when={Capacitor.isNativePlatform()} fallback={<p class="mt-1">Open Ember in a fresh browser profile. Choose “I already have a vault” and restore from Drive. This browser profile keeps its local vault.</p>}>
            <p class="mt-1">If this phone has the vault you want on the web, publish it to Drive. Ember will retain the previous vault’s encrypted files.</p>
            <Btn variant="soft" class="mt-2" disabled={busy()} onClick={() => run(async () => {
              if (!confirm('Publish this phone’s vault as the active Ember vault in Google Drive? The previous encrypted vault will be kept.')) return
              const r = await syncDrive({ publishPhoneVault: true })
              setDriveMismatch(false)
              toast(`Phone vault published. ${r.pushed} uploaded. Restore from Drive on the web.`)
            })}>Publish this phone’s vault</Btn>
          </Show>
        </div></Show>
        <details class="mt-3 border-t border-neutral-800 pt-2">
          <summary class="cursor-pointer py-1 text-sm text-neutral-400">Advanced connection settings</summary>
          <Show when={!isNative()} fallback={<><Label>Passkey domain</Label><div class="flex gap-2"><Input aria-label="Passkey domain" value={rpId()} onInput={(e) => setRpId(e.currentTarget.value)} placeholder="yourname.github.io" /><Btn variant="soft" onClick={() => setMeta('rpId', rpId().trim()).then(() => toast('Saved'))}>Save</Btn></div></>}>
            <Label>Web OAuth Client ID</Label>
            <div class="flex gap-2"><Input aria-label="Web OAuth Client ID" value={cid()} onInput={(e) => setCid(e.currentTarget.value)} placeholder="xxxx.apps.googleusercontent.com" /><Btn variant="soft" onClick={() => setMeta('googleClientId', cid().trim()).then(() => toast('Saved'))}>Save</Btn></div>
          </Show>
        </details>
      </Card></Show>
      <CalendarCard busy={busy()} run={run} />
    </Section></Show>
    <Show when={standaloneApp()}><Section title="Calendar"><CalendarCard busy={busy()} run={run} /></Section></Show>

    <Section title="Backup">
      <Card>
        <div class="flex flex-wrap gap-2">
          <Btn variant="soft" onClick={() => run(downloadBackup)}><Download size={14} class="mr-1 inline" />Export encrypted backup</Btn>
          <label class="cursor-pointer rounded-xl bg-neutral-800 px-4 py-2.5 text-sm"><Upload size={14} class="mr-1 inline" />Import<input type="file" accept="application/json" hidden onChange={(e) => { const file = e.currentTarget.files?.[0]; if (file) void run(async () => toast(`${await importBackupFile(file)} items merged`)) }} /></label>
          <Show when={folderBackupSupported()}><Btn variant="soft" onClick={() => run(async () => toast(`Backed up to ${await backupNowToFolder()}`))}><FolderDown size={14} class="mr-1 inline" />Weekly backup folder (Windows PC)</Btn></Show>
        </div>
        <Show when={Capacitor.isNativePlatform()}><div class="mt-3 border-t border-neutral-800 pt-3">
          <Toggle on={settings().phoneBackup !== false} label="Daily backup on this phone" onChange={(v) => run(async () => { await updateSettings({ phoneBackup: v }); if (v) await maybeDailyPhoneBackup(true) })} />
          <p class="text-xs text-neutral-500">Saved in Documents/Ember, last 7 days kept. Last: {settings().lastPhoneBackup ? new Date(settings().lastPhoneBackup!).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'not yet'}. It stays even if Ember is removed, but not if the phone is lost.</p>
        </div></Show>
        <p class="mt-3 text-sm text-neutral-400">Once a month, save a backup off this device, on a laptop or USB drive. On a new device, that file and your Recovery Code bring everything back, even without Drive.</p>
        <p class="mt-1 text-xs text-neutral-500">Last folder backup: {settings().lastBackup ? new Date(settings().lastBackup!).toLocaleDateString('en-IN') : 'never'}. Backup files are encrypted and useless without your keys.</p>
      </Card>
    </Section>

    <Section title="Reminders & daily brief">
      <Card>
        <div class="flex items-center gap-2"><Clock size={16} /><span class="flex-1 text-sm">Morning brief</span><input type="time" value={settings().morningTime} onChange={(e) => { const v = e.currentTarget.value; if (v) void updateSettings({ morningTime: v }).then(() => rescheduleNative()) }} class="rounded-lg bg-neutral-800 px-2 py-1" /></div>
        <div class="mt-2 flex items-center gap-2"><Clock size={16} /><span class="flex-1 text-sm">Night review</span><input type="time" value={settings().nightTime} onChange={(e) => { const v = e.currentTarget.value; if (v) void updateSettings({ nightTime: v }).then(() => rescheduleNative()) }} class="rounded-lg bg-neutral-800 px-2 py-1" /></div>
        <Show when={!Capacitor.isNativePlatform() && typeof Notification !== 'undefined' && Notification.permission !== 'granted'}>
          <Btn variant="soft" class="mt-3" onClick={() => Notification.requestPermission().then((p) => toast(p === 'granted' ? 'Notifications on' : 'Permission denied', p !== 'granted'))}>Enable browser notifications</Btn></Show>
      </Card>
    </Section>

    {/* The relay pairing is for setups without a server; with one, the server's Phone alerts do this. */}
    <Show when={isNative() && !standaloneApp() && linked() === false}><BackgroundReminders /></Show>

    <Section title="Offline AI">
      <Card>
        <div class="mb-1 flex items-center gap-2 font-medium"><Cpu size={16} />Offline AI model</div>
        <Show when={!isNative()} fallback={<>
          <p class="text-sm text-neutral-400">{model()?.available ? `Ready: ${model()!.modelPath?.split('/').pop()} (${((model()!.sizeBytes ?? 0) / 1e9).toFixed(2)} GB)${model()!.loaded ? ` · loaded on ${model()!.backend}` : ''}` : 'No model yet. Download it once over Wi-Fi.'}</p>
          <Show when={dl() && dl()!.total > 0 && dl()!.received < dl()!.total}><div class="mt-2 h-2 rounded bg-neutral-800"><div class="h-2 rounded bg-orange-400" style={{ width: `${(dl()!.received / dl()!.total) * 100}%` }} /></div></Show>
          <div class="mt-2 flex flex-wrap gap-2">
            <For each={MODELS}>{(m) => <Btn variant="soft" disabled={busy()} onClick={() => run(async () => { await Gemma.download({ url: m.url, fileName: m.fileName }); setModel(await Gemma.status()); toast('Model ready') })}><Download size={14} class="mr-1 inline" />{m.label}</Btn>}</For>
            <Btn variant="soft" disabled={busy()} onClick={() => run(async () => { await Gemma.pickModel(); setModel(await Gemma.status()); toast('Model imported') })}>Pick .litertlm file</Btn>
          </div></>}>
          <Show when={!(wm() && !wm()!.gpu)} fallback={<p class="text-sm text-neutral-400">WebGPU is unavailable in this browser. Ember uses offline rules until a GPU is available.</p>}>
            <Show when={downloading()} fallback={<p class="text-sm text-neutral-400">{wm() ? wm()!.available ? `Ready: ${wm()!.fileName} (${((wm()!.sizeBytes ?? 0) / 1e9).toFixed(2)} GB) · runs on this computer's GPU` : 'No model yet. Download once (stays in this browser).' : 'Checking model storage…'}</p>}>{(d) => <div class="text-sm text-neutral-300">
              <p>Downloading {d().fileName}</p>
              <progress class="mt-2 h-2 w-full overflow-hidden rounded accent-orange-400" aria-label="Model download" max={d().total} value={d().received} />
              <p class="mt-1">{Math.round(d().received / d().total * 100)}% · {(d().received / 1e6).toFixed(0)} MB / {(d().total / 1e6).toFixed(0)} MB</p>
            </div>}</Show>
            <Show when={dlError()}><p class="mt-1 text-sm text-red-300" role="alert">{dlError()}</p></Show>
            <div class="mt-2 flex flex-wrap gap-2">
              <For each={WEB_MODELS}>{(m) => <Btn variant="soft" disabled={busy() || !wm()?.gpu || !!downloading()} onClick={() => run(async () => { await webDownload(m); toast('Model ready') })}><Download size={14} class="mr-1 inline" />{m.label}</Btn>}</For>
              <label class="cursor-pointer rounded-xl bg-neutral-800 px-4 py-2.5 text-sm">
                <Upload size={14} class="mr-1 inline" />Import Gemma model
                <input type="file" accept=".task" class="sr-only" disabled={busy() || !!downloading()} onChange={(event) => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (file) void run(async () => { await webImport(file); setWm(await webStatus()); toast('Gemma model ready') })
                }} />
              </label>
              <Show when={wm()?.available}>
                <Btn variant="soft" disabled={busy() || !!downloading()} onClick={() => run(webExport)}>Export Gemma model</Btn>
                <Btn variant="soft" disabled={busy() || !!downloading()} onClick={() => run(async () => { await webDelete(); setWm(await webStatus()); toast('Model removed') })}>Remove model</Btn>
              </Show>
            </div>
          </Show>
        </Show>
      </Card>
    </Section>

    <Show when={Capacitor.isNativePlatform()}><Section title="Bank SMS">
      <Card>
        <div class="flex items-center gap-2 font-medium"><MessageSquare size={16} />Auto-add expenses from bank/UPI SMS</div>
        <p class="text-sm text-neutral-400">SMS are read only on this phone and saved encrypted. OTPs and promotional messages are ignored.</p>
        <Toggle on={smsOn()} label="Auto-read SMS" onChange={(v) => run(async () => { await setMeta('smsAuto', v); setSmsOn(v); if (v) toast(smsResult(await scanSms())) })} />
        <Show when={smsOn()}><Btn variant="soft" disabled={busy()} onClick={() => run(async () => toast(smsResult(await scanSms())))}>Scan now</Btn></Show>
        <Show when={settings().smsScan}>{(s) => <p class={`mt-2 text-sm ${s().error ? 'text-red-400' : 'text-neutral-500'}`}>{smsScanText(s())}</p>}</Show>
        <Show when={smsUnread().length > 0 && !smsAi()}><div class="mt-3 rounded-lg border border-neutral-800 p-3 text-sm">
          <div class="text-neutral-300">{smsUnread().length} bank messages couldn't be read automatically.</div>
          <div class="mt-2 flex gap-2">
            <Btn variant="soft" disabled={busy()} onClick={() => run(async () => setSmsAi(await askGemmaAboutSms()))}>Ask offline AI</Btn>
            <Btn variant="ghost" disabled={busy()} onClick={() => run(async () => { await dismissUnreadSms(smsUnread().map((m) => m.id)); toast('Dismissed') })}>Dismiss</Btn>
          </div></div></Show>
        <Show when={smsAi()}>{(list) => <div class="mt-3 space-y-2">
          <For each={list()}>{({ msg, e }) => <div class="rounded-lg border border-neutral-800 p-3 text-sm">
            <div class="line-clamp-2 text-neutral-500">{msg.body}</div>
            {e ? <div class="mt-1 font-medium">{e.kind === 'income' ? 'Income' : 'Spent'} ₹{e.amount} — {e.title}</div> : <div class="mt-1 text-neutral-400">Not a payment</div>}
            <div class="mt-2 flex gap-2">
              <Show when={e}>{(exp) => <Btn variant="soft" onClick={() => run(async () => { await saveSmsExpense(exp()); await dismissUnreadSms([msg.id]); removeSmsAi(msg.id); toast('Saved') })}>Save</Btn>}</Show>
              <Btn variant="ghost" onClick={() => run(async () => { await dismissUnreadSms([msg.id]); removeSmsAi(msg.id) })}>Skip</Btn>
            </div></div>}</For>
          <Show when={list().length === 0}><Btn variant="ghost" onClick={() => setSmsAi(null)}>Done</Btn></Show>
        </div>}</Show>
      </Card>
    </Section></Show>

    <Show when={isNative() && !standaloneApp()}><Section title="Bank email">
      <Card>
        <div class="flex items-center gap-2 font-medium"><Mail size={16} />Auto-add expenses from bank and UPI emails</div>
        <p class="text-sm text-neutral-400">Ember gets read-only access to Gmail and opens only emails from banks, cards and UPI apps, on this phone. Only the expense is saved. A payment that also came by SMS, or that you typed yourself, is counted once.</p>
        <Toggle on={mailOn()} label="Auto-read bank email" onChange={(v) => run(async () => {
          if (v) toast(mailResult(await scanMail(true)))
          await setMeta('mailAuto', v); setMailOn(v)
        })} />
        <Show when={mailOn()}>
          <Btn variant="soft" disabled={busy()} onClick={() => run(async () => toast(mailResult(await scanMail(true))))}>Scan email now</Btn>
          <label class="mt-3 block text-sm text-neutral-400">More senders (optional)
            <Input value={(settings().mailSenders ?? []).join(', ')} placeholder="mybank.com, wallet.in" onChange={(e) => run(async () => {
              // A new sender's older emails count too.
              await useVault.getState().updateSettings({ mailSenders: cleanSenders(e.currentTarget.value), mailLastRead: undefined })
              toast('Senders saved')
            })} />
          </label>
        </Show>
        <Show when={settings().mailScan}>{(s) => <p class={`mt-2 text-sm ${s().error ? 'text-red-400' : 'text-neutral-500'}`}>{mailScanText(s())}</p>}</Show>
      </Card>
    </Section></Show>
  </>
}

function CalendarCard(props: { busy: boolean; run: ReturnType<typeof useBusy>[1] }) {
  return <Card>
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div><h3 class="font-medium">Google Calendar</h3><p class="mt-1 text-sm text-neutral-400">Share a title and schedule by enabling Calendar on that item.</p></div>
      <Btn variant="soft" disabled={props.busy} onClick={() => props.run(async () => { const r = await syncCalendar(); toast(`Calendar: ${r.pushed} sent, ${r.pulled} received`) })}><CalendarDays size={14} class="mr-1 inline" />Sync Calendar</Btn>
    </div>
  </Card>
}

function BackgroundReminders() {
  const [paired, setPaired] = createSignal(false)
  const [show, setShow] = createSignal(false)
  const [relay, setRelay] = createSignal(DEFAULT_REMINDER_RELAY ?? '')
  const [activation, setActivation] = createSignal('')
  const [busy, run] = useBusy()
  onMount(() => { reminderPushPaired().then(setPaired).catch(() => null) })

  return <Section title="Background reminders">
    <Card>
      <p class="mb-2 text-sm text-neutral-400">Receive encrypted web reminders on this phone while Ember is closed. Notifications show a private, generic reminder.</p>
      <Show when={!paired()} fallback={<Btn variant="soft" disabled={busy()} onClick={() => run(async () => {
        await removeReminderPush(); setPaired(false); toast('Background reminders disabled')
      })}>Disable background reminders</Btn>}>
        <Show when={show()} fallback={<Btn variant="soft" onClick={() => setShow(true)}>Pair this phone</Btn>}>
          <Show when={!DEFAULT_REMINDER_RELAY}><Label>Ember relay URL</Label><Input value={relay()} onInput={(event) => setRelay(event.currentTarget.value)} /></Show>
          <Label>Relay pairing code</Label><Input type="password" autocomplete="off" value={activation()} onInput={(event) => setActivation(event.currentTarget.value)} />
          <Btn class="mt-2" disabled={busy() || !relay() || !activation()} onClick={() => run(async () => {
            try { await pairReminderPush(relay().trim(), activation().trim()); setPaired(true); setShow(false); toast('Background reminders paired') }
            finally { setActivation('') }
          })}>Enable background reminders</Btn>
        </Show>
      </Show>
    </Card>
  </Section>
}

function ChangePin() {
  const [pin, setP] = createSignal('')
  return <div class="flex gap-2"><Input aria-label="New quick unlock PIN" type="password" inputMode="numeric" maxLength={12} placeholder="New PIN (6–12 digits)" value={pin()} onInput={(e) => { const v = e.currentTarget.value.replace(/\D/g, ''); e.currentTarget.value = v; setP(v) }} />
    <Btn variant="soft" disabled={pin().length < 6} onClick={async () => { try { await setPin(dataKey(), pin()); setP(''); const bio = await getMeta('bioEnrolled'); await delMeta('bioEnrolled'); toast(bio ? 'PIN changed — turn fingerprint unlock on again' : 'PIN changed') } catch (e) { toastErr(e) } }}>Set</Btn></div>
}

function AddPasskey() {
  const [mode, setMode] = createSignal<'computer' | 'other' | null>(null)
  const [password, setPassword] = createSignal('')
  const [creating, setCreating] = createSignal(false)
  const [busy, run] = useBusy()
  const native = Capacitor.isNativePlatform()
  return <div class="mt-2">
    <Show when={mode()} fallback={<div class="flex flex-wrap gap-2">
      <Show when={!native}><Btn variant="soft" onClick={() => setMode('computer')}><KeyRound size={14} class="mr-1 inline" />Add a passkey on this computer</Btn></Show>
      <Btn variant="soft" onClick={() => setMode('other')}>Add another passkey</Btn>
    </div>}><form onSubmit={(event) => {
      event.preventDefault()
      void run(async () => {
        const onThisDevice = mode() === 'computer'
        try {
          const synced = await addPasskey(password(), onThisDevice ? 'This computer' : native ? 'Phone' : 'Backup passkey', onThisDevice, () => setCreating(true))
          setMode(null)
          toast(synced ? 'Passkey added and vault entry synced' : 'Passkey added. Sync Drive to publish the vault entry.')
        } finally { setPassword(''); setCreating(false) }
      })
    }}>
      <p class="text-sm text-neutral-400" role="status">{creating() ? 'Step 2 of 2. Save the new passkey in Windows Hello or another PRF-capable provider.' : 'Step 1 of 2. Verify with the passkey you already use to open Ember.'}</p>
      <Label>Master password</Label>
      <Input type="password" autocomplete="current-password" value={password()} onInput={(event) => setPassword(event.currentTarget.value)} />
      <div class="mt-2 flex gap-2">
        <Btn type="submit" disabled={busy() || !password()}>Continue</Btn>
        <Btn type="button" variant="ghost" disabled={busy()} onClick={() => { setMode(null); setPassword('') }}>Cancel</Btn>
      </div>
    </form></Show>
  </div>
}

function smsResult(r: { added: number; fixed: number }) {
  const added = r.added === 1 ? '1 new expense' : `${r.added} new expenses`
  return r.fixed ? `${added}, ${r.fixed} older SMS entries corrected` : added
}

const mailResult = (added: number) => added === 1 ? '1 new expense from email' : `${added} new expenses from email`

function mailScanText(s: { at: number; left?: number; read?: number; added?: number; matched?: number; skipped?: number; error?: string }) {
  const when = new Date(s.at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
  if (s.error) return `Last check ${when} failed: ${s.error}`
  const parts = [`${s.read ?? 0} payment emails`, `${s.added ?? 0} added`]
  if (s.matched) parts.push(`${s.matched} already there`)
  if (s.left) parts.push(`${s.left} emails still to read`)
  if (s.skipped) parts.push(`${s.skipped} could not be handled`)
  return `Last check ${when}: ${parts.join(', ')}.`
}

function smsScanText(s: { at: number; read?: number; added?: number; skipped?: number; error?: string }) {
  const when = new Date(s.at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
  if (s.error) return `Last check ${when} failed: ${s.error}`
  const parts = [`${s.read ?? 0} new bank SMS`, `${s.added ?? 0} added`]
  if (s.skipped) parts.push(`${s.skipped} could not be handled`)
  return `Last check ${when}: ${parts.join(', ')}.`
}
