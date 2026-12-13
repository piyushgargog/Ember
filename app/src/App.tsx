import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CrashBoundary, logCrash } from './components/Crash'
import { Home, CheckSquare, Wallet, KeyRound, LayoutGrid, Plus, ChevronLeft, StickyNote, CalendarHeart, MapPin, Pill, Trash2, Settings as Cog, Sparkles, Flame, Lock } from 'lucide-react'
import { Capacitor } from '@capacitor/core'
import { ready } from './crypto/core'
import { onRecordSaved, useVault } from './store/vault'
import { Toasts, Sheet, cx, Header, popBack, pushBack, toast } from './components/ui'
import Setup from './screens/Setup'
import Unlock from './screens/Unlock'
import Today from './screens/Today'
import Assistant from './screens/Assistant'
import Settings from './screens/Settings'
import { Tasks, Money, Vault, Notes, Dates, Items, Meds, Trash } from './screens/Lists'
import { startWebReminderLoop, setupNative, rescheduleNative, flushPending, setReplyHandler } from './lib/reminders'
import { maybeWeeklyBackup } from './sync/backup'
import { DriveVaultMismatchError, stageAndroidDriveChanges, syncDrive } from './sync/drive'
import { createDriveChangePoller } from './sync/driveChanges'
import { completeDriveSignIn, signedIn } from './sync/google'
import { DriveReconnectError, hasBackgroundDrive } from './sync/driveOAuth'
import { pushBrowserReminder, startDriveSignals } from './sync/reminderPush'
import { getMeta } from './db/db'
import { importSms } from './lib/smsImport'
import { App as CapApp } from '@capacitor/app'
import { listen } from './ai/voice'

// Widget deep links (ember://add, ember://voice) may arrive while locked; keep until Shell mounts.
let pendingLink: string | null = null
let linkHandler: ((url: string) => void) | null = null
if (Capacitor.isNativePlatform()) {
  CapApp.getLaunchUrl().then((r) => { if (r?.url) { pendingLink = r.url; linkHandler?.(r.url) } })
  CapApp.addListener('appUrlOpen', ({ url }) => { pendingLink = url; linkHandler?.(url) })
  // Android back: close the top sheet / go up one screen; on the home screen, send the app to the background.
  CapApp.addListener('backButton', () => { if (!popBack()) CapApp.minimizeApp() })
}

const AUTO_LOCK_MS = 60_000
type Tab = 'today' | 'tasks' | 'money' | 'vault' | 'more'
type Sub = null | 'notes' | 'dates' | 'items' | 'meds' | 'trash' | 'settings'

export default function App() {
  const status = useVault((s) => s.status)
  const [bootErr, setBootErr] = useState<string | null>(null)
  const boot = () => { setBootErr(null); ready().then(() => useVault.getState().init()).catch((e) => { logCrash('boot', e); setBootErr(e instanceof Error ? e.message : String(e)) }) }
  useEffect(() => {
    boot()
    setupNative().catch((e) => logCrash('setupNative', e))
    let active = true
    void completeDriveSignIn().then(async (connected) => {
      if (!active || !connected) return
      toast('Background Drive connected')
      if (useVault.getState().status === 'unlocked') await syncDrive({ interactive: false })
    }).catch((error) => { if (active) toast(error instanceof Error ? error.message : 'Could not connect background Drive.', true) })
    return () => { active = false }
  }, [])
  useAutoLock(status === 'unlocked')
  useEffect(() => { if (status === 'unlocked') afterUnlock() }, [status])
  useEffect(() => { if (status === 'unlocked') return startDriveSync() }, [status])
  return <div className="h-full">
    {status === 'loading' && (bootErr ? <div className="mx-auto flex h-full max-w-sm flex-col justify-center gap-3 p-6"><div className="text-xl font-semibold">Ember couldn’t start</div><pre className="whitespace-pre-wrap rounded-xl bg-neutral-900 p-3 text-xs text-red-300">{bootErr}</pre><button onClick={boot} className="rounded-xl bg-orange-400 py-3 font-semibold text-neutral-950">Try again</button></div>
      : <div className="flex h-full items-center justify-center text-sm text-neutral-600">Opening Ember…</div>)}
    {status === 'new' && <Setup />}
    {status === 'locked' && <Unlock />}
    {status === 'unlocked' && <Shell />}
    <Toasts />
  </div>
}

async function afterUnlock() {
  await flushPending()
  await rescheduleNative()
  maybeWeeklyBackup().catch(() => null)
  if (Capacitor.isNativePlatform() && (await getMeta('smsAuto'))) importSms().catch(() => null)
  scheduleSummaryNotifications()
}

function startDriveSync() {
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let warned = false
  let reconnectWarned = false
  const sync = async (afterCurrent = false, announceUpload = false) => {
    if (!navigator.onLine || useVault.getState().status !== 'unlocked') return
    const restoring = await getMeta<boolean>('syncAfterUnlock')
    const connected = !!useVault.getState().settings.googleEmail || restoring
    if (!signedIn() && !(Capacitor.isNativePlatform() && connected) && !await hasBackgroundDrive()) {
      if (restoring && !warned) { warned = true; toast('Open Settings → Sync Drive to finish restoring your vault.', true) }
      return
    }
    try {
      const result = await syncDrive({ interactive: false, afterCurrent })
      warned = false
      if (announceUpload && result.pushed > 0) toast('Encrypted changes uploaded to Drive')
      return true
    } catch (error) {
      if (!warned && (restoring || error instanceof DriveVaultMismatchError || error instanceof DriveReconnectError)) {
        warned = true
        toast(error instanceof DriveReconnectError ? error.message : error instanceof DriveVaultMismatchError ? error.message + ' Open Settings → Sync Drive.' : 'Drive restore is pending. Open Settings → Sync Drive to retry.', true)
      }
    }
  }
  const unsubscribe = onRecordSaved((record) => {
    if (!Capacitor.isNativePlatform() && useVault.getState().settings.googleEmail && !signedIn()) {
      if (!reconnectWarned) void hasBackgroundDrive().then((connected) => {
        if (!connected) toast('Saved here. Open Settings → Sync Drive to reconnect Google.', true)
      }).catch(() => null)
      reconnectWarned = true
    } else reconnectWarned = false
    void pushBrowserReminder(record).then((result) => {
      if (result === 'accepted') toast('Encrypted phone reminder accepted by Firebase')
    }).catch(() => toast('Phone reminder delivery could not be confirmed. Drive sync will still run.', true))
    if (!Capacitor.isNativePlatform()) {
      void sync(true, true)
      return
    }
    const staged = stageAndroidDriveChanges().catch(() => null)
    return staged.then(() => {
      clearTimeout(saveTimer)
      if (useVault.getState().status === 'unlocked') saveTimer = setTimeout(sync, 1500)
    })
  })
  const timer = setInterval(sync, 30_000)
  const pollDriveChanges = createDriveChangePoller(() => sync(true))
  const stopDriveSignals = startDriveSignals(() => sync(true))
  const changeTimer = Capacitor.isNativePlatform() ? undefined : setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && useVault.getState().status === 'unlocked') {
      void pollDriveChanges()
    }
  }, 5_000)
  const syncOnAvailability = () => { void sync() }
  document.addEventListener('visibilitychange', syncOnAvailability)
  window.addEventListener('online', syncOnAvailability)
  void stageAndroidDriveChanges().catch(() => null).then(syncOnAvailability)
  return () => {
    unsubscribe()
    stopDriveSignals?.()
    clearTimeout(saveTimer)
    clearInterval(timer)
    clearInterval(changeTimer)
    document.removeEventListener('visibilitychange', syncOnAvailability)
    window.removeEventListener('online', syncOnAvailability)
  }
}

/** Prompt for the on-device brief without passing its contents to the OS. */
async function scheduleSummaryNotifications() {
  if (Capacitor.isNativePlatform()) return // phone: pre-scheduled with reminders (lib/reminders.ts)
  const v = useVault.getState()
  const today = new Date().toDateString()
  for (const when of ['morning', 'night'] as const) {
    const [h, m] = (when === 'morning' ? v.settings.morningTime : v.settings.nightTime).split(':').map(Number)
    const at = new Date(); at.setHours(h, m, 0, 0)
    if (Date.now() < at.getTime() || v.settings.lastSummary?.[when] === today) continue
    if (Date.now() - at.getTime() > 3 * 3600e3) continue // too late, skip
    await v.updateSettings({ lastSummary: { ...(useVault.getState().settings.lastSummary ?? {}), [when]: today } })
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(when === 'morning' ? 'Aaj ka plan' : 'Aaj ka hisaab', { body: 'Open Ember to view.' })
    }
  }
}

function useAutoLock(active: boolean) {
  useEffect(() => {
    if (!active) return
    let t = setTimeout(lockNow, AUTO_LOCK_MS)
    function lockNow() { useVault.getState().lock() }
    const reset = () => { clearTimeout(t); t = setTimeout(lockNow, AUTO_LOCK_MS) }
    let hiddenAt = 0
    const vis = () => { if (document.hidden) hiddenAt = Date.now(); else if (hiddenAt && Date.now() - hiddenAt > AUTO_LOCK_MS) lockNow(); else reset() }
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart']
    evs.forEach((e) => window.addEventListener(e, reset, { passive: true }))
    document.addEventListener('visibilitychange', vis)
    return () => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, reset)); document.removeEventListener('visibilitychange', vis) }
  }, [active])
}

function Shell() {
  const [tab, setTab] = useState<Tab>('today')
  const [sub, setSub] = useState<Sub>(null)
  const [ai, setAi] = useState<{ open: boolean; initial?: string }>({ open: false })
  const [, setTick] = useState(0)
  useEffect(() => startWebReminderLoop(() => setTick((x) => x + 1)), [])
  useEffect(() => { setReplyHandler((text) => setAi({ open: true, initial: text })) }, [])
  useEffect(() => {
    linkHandler = async (url) => {
      pendingLink = null
      if (url.startsWith('ember://voice')) { try { const t = await listen(); setAi({ open: true, initial: t }) } catch { setAi({ open: true }) } }
      else if (url.startsWith('ember://add')) setAi({ open: true })
    }
    if (pendingLink) linkHandler(pendingLink)
    return () => { linkHandler = null }
  }, [])
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => tab === 'today' && !sub ? undefined : pushBack(() => { if (sub) setSub(null); else setTab('today') }), [tab, sub])
  const go = (t: Tab) => { setTab(t); setSub(null); scroller.current?.scrollTo(0, 0) }
  const open = (page: Sub) => { setTab('more'); setSub(page); scroller.current?.scrollTo(0, 0) }
  const openAssistant = () => setAi({ open: true })
  const navigation: { tab: Tab; label: string; icon: ReactNode }[] = [
    { tab: 'today', label: 'Today', icon: <Home size={19} /> },
    { tab: 'tasks', label: 'Tasks', icon: <CheckSquare size={19} /> },
    { tab: 'money', label: 'Money', icon: <Wallet size={19} /> },
    { tab: 'vault', label: 'Vault', icon: <KeyRound size={19} /> },
    { tab: 'more', label: 'More', icon: <LayoutGrid size={19} /> },
  ]

  let body: ReactNode
  if (tab === 'more' && sub) body = <><button onClick={() => setSub(null)} className="safe-t -ml-1 mt-3 flex items-center text-sm text-neutral-400 lg:hidden"><ChevronLeft size={16} />More</button>
    {sub === 'notes' && <Notes />}{sub === 'dates' && <Dates />}{sub === 'items' && <Items />}{sub === 'meds' && <Meds />}{sub === 'trash' && <Trash />}{sub === 'settings' && <Settings />}</>
  else body = { today: <Today />, tasks: <Tasks />, money: <Money />, vault: <Vault />, more: <More open={open} /> }[tab]

  return <div className="mx-auto flex h-full max-w-lg flex-col lg:max-w-none lg:flex-row">
    <aside className="hidden w-56 shrink-0 flex-col gap-5 overflow-y-auto border-r border-neutral-800 bg-[#11100f] px-4 py-6 lg:flex xl:w-64 xl:px-6">
      <button type="button" onClick={() => go('today')} className="flex items-center gap-3 px-2 text-left text-xl font-bold tracking-tight"><span className="grid size-9 place-items-center rounded-xl bg-orange-400 text-neutral-950"><Flame size={21} /></span>Ember</button>
      <button type="button" onClick={openAssistant} className="flex items-center gap-2 rounded-xl bg-orange-400 px-3 py-2.5 text-sm font-semibold text-neutral-950 hover:bg-orange-300"><Plus size={18} />Add or ask</button>
      <nav aria-label="Workspace" className="grid gap-1">
        {navigation.map(({ tab: target, icon, label }) => <NavBtn key={target} icon={icon} label={label} on={tab === target && !sub} onClick={() => go(target)} desktop />)}
        <NavBtn icon={<StickyNote size={19} />} label="Notes" on={sub === 'notes'} onClick={() => open('notes')} desktop />
      </nav>
      <nav aria-label="Preferences" className="mt-auto grid gap-1 border-t border-neutral-800 pt-3">
        <NavBtn icon={<Cog size={19} />} label="Settings" on={sub === 'settings'} onClick={() => open('settings')} desktop />
        <NavBtn icon={<Lock size={19} />} label="Lock Ember" on={false} onClick={() => useVault.getState().lock()} desktop />
      </nav>
    </aside>
    <main ref={scroller} className="min-w-0 flex-1 overflow-y-auto [color-scheme:dark]">
      <div className={cx('mx-auto px-4 pb-28 lg:px-8 lg:pb-10 lg:pt-4 xl:px-12', tab === 'today' ? 'max-w-6xl' : 'max-w-4xl')}><CrashBoundary key={`${tab}/${sub}`}>{body}</CrashBoundary></div>
    </main>
    <button onClick={openAssistant} aria-label="Add or ask" className="fixed bottom-[4.25rem] left-1/2 z-30 mb-[env(safe-area-inset-bottom)] flex h-14 w-14 -translate-x-1/2 items-center justify-center rounded-full bg-orange-400 text-neutral-950 shadow-lg shadow-orange-500/20 active:scale-95 lg:hidden"><Plus size={28} /></button>
    <nav aria-label="Workspace" className="safe-b fixed inset-x-0 bottom-0 z-20 border-t border-neutral-900 bg-neutral-950/95 backdrop-blur lg:hidden">
      <div className="mx-auto grid max-w-lg grid-cols-5 px-2 pt-1">
        {navigation.map(({ tab: target, icon, label }) => <NavBtn key={target} icon={icon} label={label} on={tab === target} onClick={() => go(target)} />)}
      </div>
    </nav>
    <Sheet open={ai.open} onClose={() => setAi({ open: false })} title={<span className="flex items-center gap-2"><Sparkles size={18} className="text-orange-400" />Add or ask</span>}>
      <div className="h-[70vh]"><CrashBoundary><Assistant initial={ai.initial} /></CrashBoundary></div>
    </Sheet>
  </div>
}

function NavBtn({ icon, label, on, onClick, desktop }: { icon: ReactNode; label: string; on: boolean; onClick: () => void; desktop?: boolean }) {
  return <button type="button" onClick={onClick} aria-current={on ? 'page' : undefined} className={cx(
    'flex items-center rounded-xl focus-visible:outline-2 focus-visible:outline-orange-400',
    desktop ? 'gap-3 px-3 py-2.5 text-sm hover:bg-neutral-800/60' : 'flex-col gap-0.5 py-2 text-[11px]',
    on ? 'text-orange-400' : 'text-neutral-400', on && desktop && 'bg-orange-400/10',
  )}>{icon}{label}</button>
}

function More({ open }: { open: (s: Sub) => void }) {
  const items: { s: Sub; icon: ReactNode; l: string; d: string }[] = [
    { s: 'notes', icon: <StickyNote size={20} />, l: 'Notes', d: 'Text, checklists, photos, voice' },
    { s: 'dates', icon: <CalendarHeart size={20} />, l: 'Important dates', d: 'Birthdays, anniversaries, expiry' },
    { s: 'items', icon: <MapPin size={20} />, l: 'Where is it?', d: 'Where you kept things' },
    { s: 'meds', icon: <Pill size={20} />, l: 'Medicines', d: 'Daily medicine reminders' },
    { s: 'trash', icon: <Trash2 size={20} />, l: 'Trash', d: '30-day recovery' },
    { s: 'settings', icon: <Cog size={20} />, l: 'Settings', d: 'AI model, sync, backup, security' },
  ]
  return <><Header title="More" /><div className="grid grid-cols-2 gap-2 lg:grid-cols-3 lg:gap-3">{items.map((i) =>
    <button key={i.l} type="button" onClick={() => open(i.s)} className="rounded-2xl border border-neutral-800 bg-neutral-900/60 p-4 text-left transition hover:border-neutral-600 focus-visible:outline-2 focus-visible:outline-orange-400"><div className="mb-2 text-orange-400">{i.icon}</div><div className="font-medium">{i.l}</div><div className="text-xs text-neutral-400">{i.d}</div></button>)}</div></>
}
