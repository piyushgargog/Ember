import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js'
import { CalendarClock, Check, Clock, Sun, Moon, CalendarDays, CalendarRange, Search, Sparkles, Pill, Receipt, Cake } from 'lucide-solid'
import { useVault } from '../store/vault'
import { dueNow, act, type Alert } from '../lib/reminders'
import { facts, smartSummary, describe } from '../ai/assistant'
import { NotifyWarning } from '../components/NotifyWarning'
import { backupOverdue, downloadBackup } from '../sync/backup'
import { fmtWhen } from '../lib/parse'
import { dateOccurrence, completeWithUndo } from '../lib/actions'
import { todaysGoogleEvents } from '../sync/calendar'
import { signedIn } from '../sync/google'
import { Card, Header, Section, Empty, money, Btn, Input, cx, toast, toastErr } from '../components/ui'
import { Editor } from '../components/Editor'
import { searchRecords } from '../lib/search'
import { expiresIn, expiringSoon } from '../lib/expiry'
import type { AnyRecord, Note, Task } from '../types'

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
const shortDay = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
function relativeWhen(ms: number) {
  const day = new Date(ms); day.setHours(0, 0, 0, 0)
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const diff = Math.round((day.getTime() - today.getTime()) / 864e5)
  return diff === 0 ? `today, ${clock(ms)}` : diff === 1 ? `tomorrow, ${clock(ms)}` : fmtWhen(ms)
}

export default function Today() {
  const records = useVault((s) => s.records)
  const all = createMemo(() => Object.values(records()))
  const f = createMemo(() => facts(all()))
  const [now, setNow] = createSignal(Date.now())
  const alerts = createMemo<Alert[]>(() => { now(); return dueNow(all()) })
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  const [summary, setSummary] = createSignal<string | null>(null)
  const [briefBusy, setBriefBusy] = createSignal(false)
  const brief = async (when: 'morning' | 'night' | 'week') => { if (briefBusy()) return; setBriefBusy(true); setSummary(null); try { setSummary(await smartSummary(all(), when)) } finally { setBriefBusy(false) } }
  const [gEvents, setG] = createSignal<{ title: string; at: string }[]>([])
  const [q, setQ] = createSignal('')
  onMount(() => {
    const id = setInterval(() => setNow(Date.now()), 30000)
    onCleanup(() => clearInterval(id))
    if (signedIn('calendar')) todaysGoogleEvents().then(setG).catch(() => null)
  })
  const hour = new Date().getHours()
  const expiring = createMemo(() => expiringSoon(all()))
  const pinned = createMemo(() => all().filter((r): r is Note => r.type === 'note' && !!r.pinned && !r.deletedAt))
  const results = createMemo(() => searchRecords(records(), q(), 30))

  // The one thing most likely to be forgotten: something ringing now, else the next timed task.
  const timeline = createMemo(() => [...f().overdue, ...f().today].sort((a, b) => a.due! - b.due!))
  const upcoming = createMemo(() => { now(); return all().filter((r): r is Task => r.type === 'task' && !r.done && !r.deletedAt && !r.secret && !!r.due && r.due >= Date.now())
    .sort((a, b) => a.due! - b.due!)[0] })
  const rest = () => alerts().slice(1)

  return <>
    <Header title={hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'} sub={new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })} />
    <div class="relative mb-6 lg:max-w-xl"><Search size={17} class="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label="Search Ember" value={q()} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Search tasks, notes, places…" class="pl-10" /></div>
    <NotifyWarning />
    <BackupNudge count={all().filter((r) => !r.deletedAt).length} />
    <Show when={!q().trim()} fallback={<Section title={results().length ? `${results().length} found` : 'Search'}><Show when={results().length} fallback={<Empty>Nothing matches “{q().trim()}”. Try a shorter word.</Empty>}><For each={results()}>{(r) => <Card onClick={() => setEdit(r)}><div class="text-sm">{describe(r)}</div></Card>}</For></Show></Section>}>
      <div class="grid min-w-0 lg:grid-cols-[minmax(0,1.6fr)_minmax(17rem,1fr)] lg:gap-10">
        <div class="min-w-0">
          <NextUp ringing={alerts()[0]} upcoming={upcoming()} onOpen={setEdit} />

          <Show when={rest().length > 0}><Section title="Also ringing"><For each={rest()}>{(a) => <Card class="flex items-center gap-3">
            <div class="min-w-0 flex-1"><div class="font-medium">{a.title}</div><div class="text-xs text-neutral-400">{a.body}</div></div>
            <Btn variant="soft" class="px-3 py-1.5" onClick={() => act(a, 'done')} aria-label={`Mark ${a.title} done`}><Check size={15} /></Btn>
            <Btn variant="ghost" class="px-3 py-1.5" onClick={() => act(a, 'snooze15')}>15m</Btn></Card>}</For></Section></Show>

          <Section title="Today"><Show when={timeline().length} fallback={<Empty>{all().length ? 'Nothing timed for today. Add something with a time, like “dawai 9 baje”.' : 'Your vault is empty. Tap Add or ask and type “kal 10 baje bank jaana”.'}</Empty>}>
            <For each={timeline()}>{(t) => <TimelineRow task={t} onOpen={() => setEdit(t)} />}</For></Show></Section>

          <Show when={gEvents().length > 0}><Section title="Google Calendar"><For each={gEvents()}>{(e) => <Card class="flex items-center gap-3 text-sm"><CalendarDays size={15} class="shrink-0 text-sky-300" /><span class="flex-1">{e.title}</span><span class="text-xs tabular-nums text-neutral-400">{e.at.length > 10 ? clock(new Date(e.at).getTime()) : 'All day'}</span></Card>}</For></Section></Show>
        </div>

        <aside aria-label="This week" class="min-w-0">
          <Show when={f().bills.length > 0}><Section title="Bills this week"><For each={f().bills}>{(b) => <Card onClick={() => setEdit(b)} class="flex items-center gap-3 text-sm"><Receipt size={15} class="shrink-0 text-neutral-500" /><span class="flex-1">{b.title}</span><span class="tabular-nums text-neutral-400">{b.amount ? money(b.amount) + ', ' : ''}{shortDay(b.due)}</span></Card>}</For></Section></Show>
          <Show when={f().dates.length > 0}><Section title="Coming up"><For each={f().dates}>{(d) => <Card onClick={() => setEdit(d)} class="flex items-center gap-3 text-sm"><Cake size={15} class="shrink-0 text-neutral-500" /><span class="flex-1">{d.title}</span><span class="tabular-nums text-neutral-400">{shortDay(dateOccurrence(d))}</span></Card>}</For></Section></Show>
          <Show when={expiring().length > 0}><Section title="Renew soon"><For each={expiring()}>{(v) => <Card onClick={() => setEdit(v)} class="flex items-center gap-3 text-sm"><CalendarClock size={15} class="shrink-0 text-orange-300" /><span class="flex-1">{v.title}</span><span class="text-neutral-400">{expiresIn(v.expires)}</span></Card>}</For></Section></Show>
          <Show when={f().meds.length > 0}><Section title="Medicines"><For each={f().meds}>{(m) => <Card onClick={() => setEdit(m)} class="flex items-center gap-3 text-sm"><Pill size={15} class="shrink-0 text-neutral-500" /><span class="flex-1">{m.name}</span><span class="tabular-nums text-neutral-400">{m.times.join(', ')}</span></Card>}</For></Section></Show>
          <Show when={pinned().length > 0}><Section title="Pinned notes"><For each={pinned()}>{(n) => <Card onClick={() => setEdit(n)}><div class="font-medium">{n.title}</div><div class="mt-0.5 line-clamp-2 text-sm text-neutral-400">{n.body}</div></Card>}</For></Section></Show>
          <Section title="Spent">
            <div class="grid grid-cols-2 divide-x divide-neutral-800 rounded-2xl border border-neutral-800 bg-neutral-900">
              <div class="px-4 py-3.5"><p class="text-sm text-neutral-400">Today</p><p class="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(f().todaySpent)}</p></div>
              <div class="px-4 py-3.5"><p class="text-sm text-neutral-400">This month</p><p class="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(f().monthSpent)}</p></div>
            </div>
          </Section>
          <Section title="Daily brief">
            <Card class="p-4">
              <div class="flex flex-wrap gap-2">
                <Btn variant="soft" class="px-3 py-1.5" disabled={briefBusy()} onClick={() => brief('morning')}><Sun size={14} class="mr-1.5 inline" />Plan my day</Btn>
                <Btn variant="soft" class="px-3 py-1.5" disabled={briefBusy()} onClick={() => brief('night')}><Moon size={14} class="mr-1.5 inline" />Review today</Btn>
                <Btn variant="soft" class="px-3 py-1.5" disabled={briefBusy()} onClick={() => brief('week')}><CalendarRange size={14} class="mr-1.5 inline" />Review my week</Btn>
              </div>
              <Show when={!briefBusy()} fallback={<p role="status" class="mt-3 flex items-center gap-2 text-sm text-neutral-400"><Sparkles size={14} class="text-glow" />Writing your brief…</p>}>
                <Show when={summary()}><p class="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-neutral-200">{summary()}</p></Show>
              </Show>
            </Card>
          </Section>
        </aside>
      </div>
    </Show>
    <Editor rec={edit()} onClose={() => setEdit(null)} />
  </>
}

function BackupNudge(props: { count: number }) {
  const settings = useVault((s) => s.settings) // re-check when the export or snooze time changes
  const overdue = () => { settings(); return backupOverdue(props.count) }
  const last = () => Math.max(settings().lastExport ?? 0, settings().lastBackup ?? 0)
  return <Show when={overdue()}><Card class="mb-6 flex flex-wrap items-center gap-3 text-sm">
    <div class="min-w-0 flex-1"><div class="font-medium text-neutral-100">Save a backup off this device</div>
      <div class="text-neutral-300">{last() ? `Last backup ${new Date(last()).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}.` : 'No backup yet.'} If this device is lost, the file and your Recovery Code bring everything back.</div></div>
    <div class="flex gap-2">
      <Btn class="px-3.5 py-2" onClick={() => downloadBackup().then(() => toast('Backup saved. Keep it on a laptop or USB drive.')).catch(toastErr)}>Export backup</Btn>
      <Btn variant="ghost" class="px-3 py-2" onClick={() => useVault.getState().updateSettings({ backupNudgeSnoozed: Date.now() })}>Later</Btn>
    </div>
  </Card></Show>
}

function NextUp(props: { ringing?: Alert; upcoming?: Task; onOpen: (r: AnyRecord) => void }) {
  const title = () => props.ringing ? props.ringing.title : props.upcoming?.title
  return <Show when={props.ringing || props.upcoming}><section aria-label="Next" class="kindle mb-8 rounded-3xl border border-orange-400/40 bg-[radial-gradient(120%_140%_at_0%_0%,rgba(255,122,26,0.16),transparent_60%)] p-5 lg:p-7">
    <p class="flex items-center gap-2 text-sm font-medium text-glow">
      <span class="size-2.5 rounded-full bg-orange-400" />
      {props.ringing ? 'Ringing now' : `Next, ${relativeWhen(props.upcoming!.due!)}`}
    </p>
    <h2 class="mt-2 text-[1.9rem] font-bold leading-[1.1] text-neutral-50 lg:text-[2.6rem]">
      {props.upcoming && !props.ringing ? <button type="button" onClick={() => props.onOpen(props.upcoming!)} class="text-left hover:underline hover:decoration-orange-400/60 hover:underline-offset-4">{title()}</button> : title()}
    </h2>
    <Show when={props.ringing}>{(ringing) => <p class="mt-1 text-sm text-neutral-300">{ringing().body}</p>}</Show>
    <div class="mt-5 flex flex-wrap gap-2">
      <Show when={props.ringing} fallback={<Btn variant="soft" onClick={() => completeWithUndo(props.upcoming!)}><Check size={15} class="mr-1.5 inline" />Mark done</Btn>}>{(ringing) => <>
        <Btn onClick={() => act(ringing(), 'done')}><Check size={15} class="mr-1.5 inline" />Done</Btn>
        <Btn variant="soft" onClick={() => act(ringing(), 'snooze15')}><Clock size={15} class="mr-1.5 inline" />15 min</Btn>
        <Btn variant="soft" onClick={() => act(ringing(), 'snooze60')}>1 hour</Btn>
      </>}</Show>
    </div>
  </section></Show>
}

function TimelineRow(props: { task: Task; onOpen: () => void }) {
  const late = () => props.task.due! < Date.now()
  const earlierDay = () => new Date(props.task.due!).toDateString() !== new Date().toDateString()
  return <Card class="flex items-center gap-4">
    <span class={cx('w-16 shrink-0 text-sm tabular-nums', late() ? 'font-medium text-kiln' : 'text-neutral-400')}>{earlierDay() ? shortDay(props.task.due!) : clock(props.task.due!)}</span>
    <button type="button" onClick={() => props.onOpen()} class="min-w-0 flex-1 text-left"><span class="block truncate">{props.task.title}</span><Show when={late()}><span class="text-xs text-kiln">Overdue</span></Show></button>
    <button type="button" onClick={() => completeWithUndo(props.task)} class="grid size-7 shrink-0 place-items-center rounded-full border-2 border-neutral-600 text-transparent transition-colors hover:border-sage hover:text-sage" aria-label={`Complete ${props.task.title}`}><Check size={14} /></button>
  </Card>
}
