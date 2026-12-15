import { For, Match, Show, Switch, createEffect, createSignal, onCleanup, onMount, type JSX } from 'solid-js'
import { CrashBoundary, logCrash } from './components/Crash'
import { emberLink } from './lib/links'
import { CalendarDays, Search, Home, CheckSquare, Wallet, KeyRound, LayoutGrid, Plus, ChevronLeft, ChevronRight, StickyNote, CalendarHeart, MapPin, Pill, Trash2, Settings as Cog, Sparkles, Flame, Lock } from 'lucide-solid'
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
  const [bootErr, setBootErr] = createSignal<string | null>(null)
  const boot = () => { setBootErr(null); void import('./lib/files').then((m) => m.sweepSharedFiles()).catch(() => null); ready().then(() => useVault.getState().init()).catch((e) => { logCrash('boot', e); setBootErr(e instanceof Error ? e.message : String(e)) }) }
  onMount(() => {
    boot()
    setupNative().catch((e) => logCrash('setupNative', e))
    let active = true
    void completeDriveSignIn().then(async (connected) => {
      if (!active || !connected) return
      toast('Background Drive connected')
      if (useVault.getState().status === 'unlocked') await syncDrive({ interactive: false })
    }).catch((error) => { if (active) toast(error instanceof Error ? error.message : 'Could not connect background Drive.', true) })
    onCleanup(() => { active = false })
  })
  useAutoLock(() => status() === 'unlocked')
  createEffect(() => {
    if (status() !== 'unlocked') return
    void afterUnlock()
    onCleanup(startDriveSync())
  })
  return <div class="h-full">
    <Switch>
      <Match when={status() === 'loading'}>
        <Show when={bootErr()} fallback={<div class="flex h-full items-center justify-center text-sm text-neutral-600">Opening Ember…</div>}>
          <div class="mx-auto flex h-full max-w-sm flex-col justify-center gap-3 p-6"><div class="text-xl font-semibold">Ember couldn’t start</div><pre class="whitespace-pre-wrap rounded-xl bg-neutral-900 p-3 text-xs text-red-300">{bootErr()}</pre><button onClick={boot} class="rounded-xl bg-orange-400 py-3 font-semibold text-neutral-950">Try again</button></div>
        </Show>
      </Match>
      <Match when={status() === 'new'}><Setup /></Match>
      <Match when={status() === 'locked'}><Unlock /></Match>
      <Match when={status() === 'unlocked'}><Shell /></Match>
    </Switch>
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

function useAutoLock(active: () => boolean) {
  createEffect(() => {
    if (!active()) return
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
    onCleanup(() => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, reset)); document.removeEventListener('visibilitychange', vis) })
  })
}

function Shell() {
  const [tab, setTab] = createSignal<Tab>('today')
  const [sub, setSub] = createSignal<Sub>(null)
  const [ai, setAi] = createSignal<{ open: boolean; initial?: string; draft?: string }>({ open: false })
  onMount(() => {
    onCleanup(startWebReminderLoop(() => {}))
    setReplyHandler((text) => setAi({ open: true, initial: text }))
    // Monthly payments become bills a few seconds after records change (SMS import, a new expense, a sync).
    let timer = setTimeout(autoCreateSubscriptionBills, 4000)
    const stop = useVault.subscribe((s, prev) => { if (s.records !== prev.records) { clearTimeout(timer); timer = setTimeout(autoCreateSubscriptionBills, 4000) } })
    onCleanup(() => { clearTimeout(timer); stop() })
    linkHandler = async (url) => {
      pendingLink = null
      const link = emberLink(url)
      if (link?.host === 'voice') { try { const t = await listen(); setAi({ open: true, initial: t }) } catch { setAi({ open: true }) } }
      else if (link?.host === 'search') openSearch()
      // Text shared from another app: show it for review, never act on it automatically.
      else if (link?.host === 'share') setAi({ open: true, draft: (link.params.get('text') ?? '').slice(0, 4000) })
      else if (link) setAi({ open: true })
    }
    if (pendingLink) void linkHandler(pendingLink)
    onCleanup(() => { linkHandler = null })
  })
  let scroller: HTMLElement | undefined
  createEffect(() => {
    if (tab() === 'today' && !sub()) return
    onCleanup(pushBack(() => { if (sub()) setSub(null); else setTab('today') }))
  })
  const go = (t: Tab) => { setTab(t); setSub(null); scroller?.scrollTo(0, 0) }
  const open = (page: Sub) => { setTab('more'); setSub(page); scroller?.scrollTo(0, 0) }
  const openAssistant = () => setAi({ open: true })
  const navigation: { tab: Tab; label: string; icon: () => JSX.Element }[] = [
    { tab: 'today', label: 'Today', icon: () => <Home size={19} /> },
    { tab: 'tasks', label: 'Tasks', icon: () => <CheckSquare size={19} /> },
    { tab: 'money', label: 'Money', icon: () => <Wallet size={19} /> },
    { tab: 'vault', label: 'Vault', icon: () => <KeyRound size={19} /> },
    { tab: 'more', label: 'More', icon: () => <LayoutGrid size={19} /> },
  ]
  const page = () => `${tab()}/${sub() ?? ''}`

  return <div class="mx-auto flex h-full max-w-lg flex-col lg:max-w-none lg:flex-row">
    <aside class="hidden w-60 shrink-0 flex-col gap-6 overflow-y-auto border-r border-neutral-800 bg-neutral-900/60 px-4 py-7 lg:flex xl:w-64 xl:px-5">
      <button type="button" onClick={() => go('today')} class="flex items-center gap-3 px-2 text-left font-display text-[1.4rem] font-bold"><span class="grid size-9 place-items-center rounded-xl bg-orange-400 text-neutral-950"><Flame size={20} /></span>Ember</button>
      <button type="button" onClick={openAssistant} class="flex items-center justify-center gap-2 rounded-xl bg-orange-400 px-3 py-2.5 text-sm font-semibold text-neutral-950 transition-colors hover:bg-orange-300"><Plus size={18} />Add or ask</button>
      <button type="button" onClick={openSearch} class="-mt-3 flex items-center gap-2.5 rounded-xl border border-neutral-800 px-3 py-2 text-sm text-neutral-400 transition-colors hover:bg-neutral-800/60 hover:text-neutral-200"><Search size={16} />Search<kbd class="ml-auto font-sans text-xs text-neutral-500">Ctrl K</kbd></button>
      <nav aria-label="Workspace" class="grid gap-5">
        <NavGroup label="Plan">
          <NavBtn icon={<Home size={18} />} label="Today" on={tab() === 'today' && !sub()} onClick={() => go('today')} desktop />
          <NavBtn icon={<CheckSquare size={18} />} label="Tasks" on={tab() === 'tasks' && !sub()} onClick={() => go('tasks')} desktop />
          <NavBtn icon={<CalendarDays size={18} />} label="Calendar" on={sub() === 'calendar'} onClick={() => open('calendar')} desktop />
          <NavBtn icon={<CalendarHeart size={18} />} label="Important dates" on={sub() === 'dates'} onClick={() => open('dates')} desktop />
          <NavBtn icon={<Pill size={18} />} label="Medicines" on={sub() === 'meds'} onClick={() => open('meds')} desktop />
        </NavGroup>
        <NavGroup label="Money">
          <NavBtn icon={<Wallet size={18} />} label="Spending and bills" on={tab() === 'money' && !sub()} onClick={() => go('money')} desktop />
        </NavGroup>
        <NavGroup label="Keep">
          <NavBtn icon={<StickyNote size={18} />} label="Notes" on={sub() === 'notes'} onClick={() => open('notes')} desktop />
          <NavBtn icon={<MapPin size={18} />} label="Where is it?" on={sub() === 'items'} onClick={() => open('items')} desktop />
          <NavBtn icon={<KeyRound size={18} />} label="Vault" on={tab() === 'vault' && !sub()} onClick={() => go('vault')} desktop />
        </NavGroup>
      </nav>
      <nav aria-label="Preferences" class="mt-auto grid gap-0.5 border-t border-neutral-800 pt-4">
        <NavBtn icon={<Cog size={18} />} label="Settings" on={sub() === 'settings'} onClick={() => open('settings')} desktop />
        <NavBtn icon={<Trash2 size={18} />} label="Trash" on={sub() === 'trash'} onClick={() => open('trash')} desktop />
        <NavBtn icon={<Lock size={18} />} label="Lock Ember" on={false} onClick={() => useVault.getState().lock()} desktop />
      </nav>
    </aside>
    <main ref={scroller} class="min-w-0 flex-1 overflow-y-auto [color-scheme:dark]">
      <div class={cx('mx-auto px-4 pb-28 lg:px-8 lg:pb-10 lg:pt-4 xl:px-12', tab() === 'today' ? 'max-w-6xl' : 'max-w-4xl')}>
        <Show when={page()} keyed>{(_page: string) => <CrashBoundary>
          <Show when={tab() === 'more' && sub()} fallback={<Switch>
            <Match when={tab() === 'today'}><Today /></Match>
            <Match when={tab() === 'tasks'}><Tasks /></Match>
            <Match when={tab() === 'money'}><Money /></Match>
            <Match when={tab() === 'vault'}><Vault /></Match>
            <Match when={tab() === 'more'}><More open={open} /></Match>
          </Switch>}>
            <button onClick={() => setSub(null)} class="safe-t -ml-1 mt-3 flex items-center text-sm text-neutral-400 lg:hidden"><ChevronLeft size={16} />More</button>
            <Switch>
              <Match when={sub() === 'notes'}><Notes /></Match>
              <Match when={sub() === 'dates'}><Dates /></Match>
              <Match when={sub() === 'items'}><Items /></Match>
              <Match when={sub() === 'meds'}><Meds /></Match>
              <Match when={sub() === 'trash'}><Trash /></Match>
              <Match when={sub() === 'settings'}><Settings /></Match>
              <Match when={sub() === 'calendar'}><Calendar /></Match>
            </Switch>
          </Show>
        </CrashBoundary>}</Show>
      </div>
    </main>
    <button onClick={openAssistant} aria-label="Add or ask" class="fixed bottom-[4.25rem] left-1/2 z-30 mb-[env(safe-area-inset-bottom)] flex h-14 w-14 -translate-x-1/2 items-center justify-center rounded-full bg-orange-400 text-neutral-950 shadow-lg shadow-orange-500/30 ring-4 ring-neutral-950 active:scale-95 lg:hidden"><Plus size={28} /></button>
    <nav aria-label="Workspace" class="safe-b fixed inset-x-0 bottom-0 z-20 border-t border-neutral-800 bg-neutral-950/95 backdrop-blur lg:hidden">
      <div class="mx-auto grid max-w-lg grid-cols-5 px-2 pt-1">
        <For each={navigation}>{(n) => <NavBtn icon={n.icon()} label={n.label} on={tab() === n.tab} onClick={() => go(n.tab)} />}</For>
      </div>
    </nav>
    <Sheet open={ai().open} onClose={() => setAi({ open: false })} title={<span class="flex items-center gap-2"><Sparkles size={18} class="text-orange-400" />Add or ask</span>}>
      <div class="h-[70vh]"><CrashBoundary><Assistant initial={ai().initial} draft={ai().draft} /></CrashBoundary></div>
    </Sheet>
    <CrashBoundary><SearchAll /></CrashBoundary>
  </div>
}

function NavBtn(props: { icon: JSX.Element; label: string; on: boolean; onClick: () => void; desktop?: boolean }) {
  return <button type="button" onClick={() => props.onClick()} aria-current={props.on ? 'page' : undefined} class={cx(
    'flex items-center rounded-xl transition-colors',
    props.desktop ? 'gap-3 px-3 py-2 text-sm hover:bg-neutral-800/60 hover:text-neutral-100' : 'flex-col gap-1 py-2 text-[11px] font-medium',
    props.desktop ? (props.on ? 'bg-neutral-800 text-neutral-50' : 'text-neutral-400') : (props.on ? 'text-orange-400' : 'text-neutral-500'),
  )}>{props.icon}{props.label}</button>
}

function NavGroup(props: { label: string; children: JSX.Element }) {
  return <div role="group" aria-label={props.label}><p class="mb-1 px-3 text-xs font-medium text-neutral-500">{props.label}</p><div class="grid gap-0.5">{props.children}</div></div>
}

function More(props: { open: (s: Sub) => void }) {
  const groups: { title: string; items: { s: Sub; icon: () => JSX.Element; l: string; d: string }[] }[] = [
    { title: 'Plan', items: [
      { s: 'calendar', icon: () => <CalendarDays size={19} />, l: 'Calendar', d: 'Tasks, bills, birthdays and renewals by day' },
      { s: 'dates', icon: () => <CalendarHeart size={19} />, l: 'Important dates', d: 'Birthdays, anniversaries, renewals' },
      { s: 'meds', icon: () => <Pill size={19} />, l: 'Medicines', d: 'Doses and daily reminders' },
    ] },
    { title: 'Keep', items: [
      { s: 'notes', icon: () => <StickyNote size={19} />, l: 'Notes', d: 'Text, checklists, photos, voice' },
      { s: 'items', icon: () => <MapPin size={19} />, l: 'Where is it?', d: 'Where you kept things' },
    ] },
    { title: 'Ember', items: [
      { s: 'settings', icon: () => <Cog size={19} />, l: 'Settings', d: 'Sync, security, AI model, backup' },
      { s: 'trash', icon: () => <Trash2 size={19} />, l: 'Trash', d: 'Deleted items stay for 30 days' },
    ] },
  ]
  return <><Header title="More" />
    <button type="button" onClick={openSearch} class="mb-7 flex w-full items-center gap-3 rounded-2xl border border-neutral-800 bg-neutral-900 px-4 py-3 text-left text-neutral-400 transition-colors hover:bg-neutral-800/70"><Search size={18} />Search everything</button>
    <For each={groups}>{(g) => <Section title={g.title}><For each={g.items}>{(i) =>
    <button type="button" onClick={() => props.open(i.s)} class="card flex w-full items-center gap-3.5 rounded-2xl border border-neutral-800 bg-neutral-900 p-3.5 text-left transition-colors hover:bg-neutral-800/70"><span class="text-neutral-400">{i.icon()}</span><span class="min-w-0 flex-1"><span class="block font-medium">{i.l}</span><span class="block text-sm text-neutral-400">{i.d}</span></span><ChevronRight size={17} class="text-neutral-600" /></button>}</For></Section>}</For>
    <Btn variant="soft" class="mt-2 w-full" onClick={() => useVault.getState().lock()}><Lock size={15} class="mr-2 inline" />Lock Ember</Btn></>
}
