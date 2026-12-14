import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CrashBoundary, logCrash } from './components/Crash'
import { emberLink } from './lib/links'
import { CalendarDays, Search, Home, CheckSquare, Wallet, KeyRound, LayoutGrid, Plus, ChevronLeft, ChevronRight, StickyNote, CalendarHeart, MapPin, Pill, Trash2, Settings as Cog, Sparkles, Flame, Lock } from 'lucide-react'
import { Capacitor } from '@capacitor/core'
import { ready } from './crypto/core'
import { useVault } from './store/vault'
import { Toasts, Sheet, cx, Header, Section, Btn, popBack, pushBack, toast, toastErr } from './components/ui'
import Setup from './screens/Setup'
import Unlock from './screens/Unlock'
import Today from './screens/Today'
import Assistant from './screens/Assistant'
import { SearchAll, openSearch } from './components/SearchAll'
import { autoCreateSubscriptionBills } from './lib/autoBills'
import { Calendar } from './screens/Calendar'
import Settings from './screens/Settings'
import { Tasks, Money, Vault, Notes, Dates, Items, Meds, Trash } from './screens/Lists'
import { startWebReminderLoop, setupNative, rescheduleNative, flushPending, setReplyHandler } from './lib/reminders'
import { applyPendingRestore, maybeDailyPhoneBackup, maybeWeeklyBackup } from './sync/backup'
import { getMeta } from './db/db'
import { syncDrive } from './sync/drive'
import { completeDriveSignIn } from './sync/google'
import { startDriveSync } from './sync/autoSync'
import { importSms } from './lib/smsImport'
import { App as CapApp } from '@capacitor/app'
import { listen } from './ai/voice'

// Widget and share deep links (ember://add, ember://voice, ember://share) may arrive while locked; keep until Shell mounts.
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
type Sub = null | 'notes' | 'dates' | 'items' | 'meds' | 'trash' | 'settings' | 'calendar'

export default function App() {
  const status = useVault((s) => s.status)
  const [bootErr, setBootErr] = useState<string | null>(null)
  const boot = () => { setBootErr(null); void import('./lib/files').then((m) => m.sweepSharedFiles()).catch(() => null); ready().then(() => useVault.getState().init()).catch((e) => { logCrash('boot', e); setBootErr(e instanceof Error ? e.message : String(e)) }) }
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
  try {
    const restored = await applyPendingRestore()
    if (restored !== null) toast(`Backup restored: ${restored} items`)
  } catch (error) { toastErr(error) }
  await flushPending()
  await rescheduleNative()
  maybeWeeklyBackup().catch(() => null)
  maybeDailyPhoneBackup().catch((e) => logCrash('phone backup', e))
  if (Capacitor.isNativePlatform() && (await getMeta('smsAuto'))) importSms().catch(() => null)
  scheduleSummaryNotifications()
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
    let lastActivity = Date.now()
    function lockNow() { useVault.getState().lock() }
    // Timers stop while a laptop sleeps, so check the clock: the first touch after a long sleep locks instead of resetting.
    const reset = () => {
      if (Date.now() - lastActivity >= AUTO_LOCK_MS) return lockNow()
      lastActivity = Date.now(); clearTimeout(t); t = setTimeout(lockNow, AUTO_LOCK_MS)
    }
    const vis = () => { if (!document.hidden) reset() }
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart', 'focus']
    evs.forEach((e) => window.addEventListener(e, reset, { passive: true }))
    document.addEventListener('visibilitychange', vis)
    return () => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, reset)); document.removeEventListener('visibilitychange', vis) }
  }, [active])
}

function Shell() {
  const [tab, setTab] = useState<Tab>('today')
  const [sub, setSub] = useState<Sub>(null)
  const [ai, setAi] = useState<{ open: boolean; initial?: string; draft?: string }>({ open: false })
  const [, setTick] = useState(0)
  useEffect(() => startWebReminderLoop(() => setTick((x) => x + 1)), [])
  useEffect(() => { setReplyHandler((text) => setAi({ open: true, initial: text })) }, [])
  useEffect(() => {
    // Monthly payments become bills a few seconds after records change (SMS import, a new expense, a sync).
    let timer = setTimeout(autoCreateSubscriptionBills, 4000)
    const stop = useVault.subscribe((s, prev) => { if (s.records !== prev.records) { clearTimeout(timer); timer = setTimeout(autoCreateSubscriptionBills, 4000) } })
    return () => { clearTimeout(timer); stop() }
  }, [])
  useEffect(() => {
    linkHandler = async (url) => {
      pendingLink = null
      const link = emberLink(url)
      if (link?.host === 'voice') { try { const t = await listen(); setAi({ open: true, initial: t }) } catch { setAi({ open: true }) } }
      else if (link?.host === 'search') openSearch()
      // Text shared from another app: show it for review, never act on it automatically.
      else if (link?.host === 'share') setAi({ open: true, draft: (link.params.get('text') ?? '').slice(0, 4000) })
      else if (link) setAi({ open: true })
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
    {sub === 'notes' && <Notes />}{sub === 'dates' && <Dates />}{sub === 'items' && <Items />}{sub === 'meds' && <Meds />}{sub === 'trash' && <Trash />}{sub === 'settings' && <Settings />}{sub === 'calendar' && <Calendar />}</>
  else body = { today: <Today />, tasks: <Tasks />, money: <Money />, vault: <Vault />, more: <More open={open} /> }[tab]

  return <div className="mx-auto flex h-full max-w-lg flex-col lg:max-w-none lg:flex-row">
    <aside className="hidden w-60 shrink-0 flex-col gap-6 overflow-y-auto border-r border-neutral-800 bg-neutral-900/60 px-4 py-7 lg:flex xl:w-64 xl:px-5">
      <button type="button" onClick={() => go('today')} className="flex items-center gap-3 px-2 text-left font-display text-[1.4rem] font-bold"><span className="grid size-9 place-items-center rounded-xl bg-orange-400 text-neutral-950"><Flame size={20} /></span>Ember</button>
      <button type="button" onClick={openAssistant} className="flex items-center justify-center gap-2 rounded-xl bg-orange-400 px-3 py-2.5 text-sm font-semibold text-neutral-950 transition-colors hover:bg-orange-300"><Plus size={18} />Add or ask</button>
      <button type="button" onClick={openSearch} className="-mt-3 flex items-center gap-2.5 rounded-xl border border-neutral-800 px-3 py-2 text-sm text-neutral-400 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"><Search size={16} />Search<kbd className="ml-auto font-sans text-xs text-neutral-500">Ctrl K</kbd></button>
      <nav aria-label="Workspace" className="grid gap-5">
        <NavGroup label="Plan">
          <NavBtn icon={<Home size={18} />} label="Today" on={tab === 'today' && !sub} onClick={() => go('today')} desktop />
          <NavBtn icon={<CheckSquare size={18} />} label="Tasks" on={tab === 'tasks' && !sub} onClick={() => go('tasks')} desktop />
          <NavBtn icon={<CalendarDays size={18} />} label="Calendar" on={sub === 'calendar'} onClick={() => open('calendar')} desktop />
          <NavBtn icon={<CalendarHeart size={18} />} label="Important dates" on={sub === 'dates'} onClick={() => open('dates')} desktop />
          <NavBtn icon={<Pill size={18} />} label="Medicines" on={sub === 'meds'} onClick={() => open('meds')} desktop />
        </NavGroup>
        <NavGroup label="Money">
          <NavBtn icon={<Wallet size={18} />} label="Spending and bills" on={tab === 'money' && !sub} onClick={() => go('money')} desktop />
        </NavGroup>
        <NavGroup label="Keep">
          <NavBtn icon={<StickyNote size={18} />} label="Notes" on={sub === 'notes'} onClick={() => open('notes')} desktop />
          <NavBtn icon={<MapPin size={18} />} label="Where is it?" on={sub === 'items'} onClick={() => open('items')} desktop />
          <NavBtn icon={<KeyRound size={18} />} label="Vault" on={tab === 'vault' && !sub} onClick={() => go('vault')} desktop />
        </NavGroup>
      </nav>
      <nav aria-label="Preferences" className="mt-auto grid gap-0.5 border-t border-neutral-800 pt-4">
        <NavBtn icon={<Cog size={18} />} label="Settings" on={sub === 'settings'} onClick={() => open('settings')} desktop />
        <NavBtn icon={<Trash2 size={18} />} label="Trash" on={sub === 'trash'} onClick={() => open('trash')} desktop />
        <NavBtn icon={<Lock size={18} />} label="Lock Ember" on={false} onClick={() => useVault.getState().lock()} desktop />
      </nav>
    </aside>
    <main ref={scroller} className="min-w-0 flex-1 overflow-y-auto [color-scheme:dark]">
      <div className={cx('mx-auto px-4 pb-28 lg:px-8 lg:pb-10 lg:pt-4 xl:px-12', tab === 'today' ? 'max-w-6xl' : 'max-w-4xl')}><CrashBoundary key={`${tab}/${sub}`}>{body}</CrashBoundary></div>
    </main>
    <button onClick={openAssistant} aria-label="Add or ask" className="fixed bottom-[4.25rem] left-1/2 z-30 mb-[env(safe-area-inset-bottom)] flex h-14 w-14 -translate-x-1/2 items-center justify-center rounded-full bg-orange-400 text-neutral-950 shadow-lg shadow-orange-500/30 ring-4 ring-neutral-950 active:scale-95 lg:hidden"><Plus size={28} /></button>
    <nav aria-label="Workspace" className="safe-b fixed inset-x-0 bottom-0 z-20 border-t border-neutral-800 bg-neutral-950/95 backdrop-blur lg:hidden">
      <div className="mx-auto grid max-w-lg grid-cols-5 px-2 pt-1">
        {navigation.map(({ tab: target, icon, label }) => <NavBtn key={target} icon={icon} label={label} on={tab === target} onClick={() => go(target)} />)}
      </div>
    </nav>
    <Sheet open={ai.open} onClose={() => setAi({ open: false })} title={<span className="flex items-center gap-2"><Sparkles size={18} className="text-orange-400" />Add or ask</span>}>
      <div className="h-[70vh]"><CrashBoundary><Assistant initial={ai.initial} draft={ai.draft} /></CrashBoundary></div>
    </Sheet>
    <CrashBoundary><SearchAll /></CrashBoundary>
  </div>
}

function NavBtn({ icon, label, on, onClick, desktop }: { icon: ReactNode; label: string; on: boolean; onClick: () => void; desktop?: boolean }) {
  return <button type="button" onClick={onClick} aria-current={on ? 'page' : undefined} className={cx(
    'flex items-center rounded-xl transition-colors',
    desktop ? 'gap-3 px-3 py-2 text-sm hover:bg-neutral-800/60 hover:text-neutral-100' : 'flex-col gap-1 py-2 text-[11px] font-medium',
    desktop ? (on ? 'bg-neutral-800 text-neutral-50' : 'text-neutral-400') : (on ? 'text-orange-400' : 'text-neutral-500'),
  )}>{icon}{label}</button>
}

function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  return <div role="group" aria-label={label}><p className="mb-1 px-3 text-xs font-medium text-neutral-500">{label}</p><div className="grid gap-0.5">{children}</div></div>
}

function More({ open }: { open: (s: Sub) => void }) {
  const groups: { title: string; items: { s: Sub; icon: ReactNode; l: string; d: string }[] }[] = [
    { title: 'Plan', items: [
      { s: 'calendar', icon: <CalendarDays size={19} />, l: 'Calendar', d: 'Tasks, bills, birthdays and renewals by day' },
      { s: 'dates', icon: <CalendarHeart size={19} />, l: 'Important dates', d: 'Birthdays, anniversaries, renewals' },
      { s: 'meds', icon: <Pill size={19} />, l: 'Medicines', d: 'Doses and daily reminders' },
    ] },
    { title: 'Keep', items: [
      { s: 'notes', icon: <StickyNote size={19} />, l: 'Notes', d: 'Text, checklists, photos, voice' },
      { s: 'items', icon: <MapPin size={19} />, l: 'Where is it?', d: 'Where you kept things' },
    ] },
    { title: 'Ember', items: [
      { s: 'settings', icon: <Cog size={19} />, l: 'Settings', d: 'Sync, security, AI model, backup' },
      { s: 'trash', icon: <Trash2 size={19} />, l: 'Trash', d: 'Deleted items stay for 30 days' },
    ] },
  ]
  return <><Header title="More" />
    <button type="button" onClick={openSearch} className="mb-7 flex w-full items-center gap-3 rounded-2xl border border-neutral-800 bg-neutral-900 px-4 py-3 text-left text-neutral-400 transition-colors hover:bg-neutral-800/70"><Search size={18} />Search everything</button>
    {groups.map((g) => <Section key={g.title} title={g.title}>{g.items.map((i) =>
    <button type="button" key={i.l} onClick={() => open(i.s)} className="card flex w-full items-center gap-3.5 rounded-2xl border border-neutral-800 bg-neutral-900 p-3.5 text-left transition-colors hover:bg-neutral-800/70"><span className="text-neutral-400">{i.icon}</span><span className="min-w-0 flex-1"><span className="block font-medium">{i.l}</span><span className="block text-sm text-neutral-400">{i.d}</span></span><ChevronRight size={17} className="text-neutral-600" /></button>)}</Section>)}
    <Btn variant="soft" className="mt-2 w-full" onClick={() => useVault.getState().lock()}><Lock size={15} className="mr-2 inline" />Lock Ember</Btn></>
}
