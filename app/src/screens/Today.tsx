import { For, Show, createMemo, createSignal, onCleanup, onMount, type JSX } from 'solid-js'
import { Check, Sun, Moon, CalendarDays, CalendarRange, Search, Sparkles, Pill, Receipt, Cake, CalendarClock } from 'lucide-solid'
import { useVault } from '../store/vault'
import { dueNow, act, type Alert } from '../lib/reminders'
import { facts, smartSummary } from '../ai/assistant'
import { NotifyWarning } from '../components/NotifyWarning'
import { backupOverdue, downloadBackup } from '../sync/backup'
import { dateOccurrence, completeWithUndo } from '../lib/actions'
import { todaysGoogleEvents } from '../sync/calendar'
import { signedIn } from '../sync/google'
import { Card, Header, Section, money, Btn, cx, toast, toastErr } from '../components/ui'
import { Editor } from '../components/Editor'
import { openSearch } from '../components/SearchAll'
import { expiresIn, expiringSoon } from '../lib/expiry'
import type { AnyRecord, Note, Task } from '../types'

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
const shortDay = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
function until(ms: number) {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `in ${minutes} min`
  return minutes % 60 ? `in ${Math.floor(minutes / 60)} h ${minutes % 60} min` : `in ${minutes / 60} h`
}

export default function Today() {
  const records = useVault((s) => s.records)
  const all = createMemo(() => Object.values(records()))
  const [now, setNow] = createSignal(Date.now())
  const f = createMemo(() => { now(); return facts(all()) })
  const alerts = createMemo<Alert[]>(() => { now(); return dueNow(all()) })
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  const [summary, setSummary] = createSignal<string | null>(null)
  const [briefBusy, setBriefBusy] = createSignal(false)
  const brief = async (when: 'morning' | 'night' | 'week') => { if (briefBusy()) return; setBriefBusy(true); setSummary(null); try { setSummary(await smartSummary(all(), when)) } finally { setBriefBusy(false) } }
  const [gEvents, setG] = createSignal<{ title: string; at: string }[]>([])
  onMount(() => {
    const id = setInterval(() => setNow(Date.now()), 30000)
    onCleanup(() => clearInterval(id))
    if (signedIn('calendar')) todaysGoogleEvents().then(setG).catch(() => null)
  })
  const expiring = createMemo(() => expiringSoon(all()))
  const pinned = createMemo(() => all().filter((r): r is Note => r.type === 'note' && !!r.pinned && !r.deletedAt))
  const upcoming = createMemo(() => all().filter((r): r is Task => r.type === 'task' && !r.done && !r.deletedAt && !r.secret && !!r.due && r.due >= now())
    .sort((a, b) => a.due! - b.due!)[0])

  // The day as one line: what is past, what rings now, the next thing (also when it is not today), the rest.
  const ringing = createMemo(() => new Set(alerts().map((a) => a.recId)))
  const tasks = createMemo(() => {
    const day = [...f().overdue, ...f().today], next = upcoming()
    if (next && !day.some((t) => t.id === next.id)) day.push(next)
    return day.filter((t) => !ringing().has(t.id)).sort((a, b) => a.due! - b.due!)
  })
  const past = () => tasks().filter((t) => t.due! < now())
  const ahead = () => tasks().filter((t) => t.due! >= now())
  const glowing = () => alerts().length ? undefined : upcoming()?.id
  const count = () => {
    const today = f().today.length, before = f().overdue.length
    return !today && !before ? 'Nothing timed for today.' : before ? `${today} for today, ${before} left from before.` : `${today} for today.`
  }

  return <>
    <Header title={new Date(now()).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' }).replace(/^(\w+) /, '$1, ')} sub={count()}
      right={<button type="button" onClick={openSearch} aria-label="Search Ember" class="grid size-11 place-items-center rounded-full text-neutral-300 hover:bg-neutral-800 lg:hidden"><Search size={21} /></button>} />
    <NotifyWarning />
    <div class="grid min-w-0 lg:grid-cols-[minmax(0,1.6fr)_minmax(17rem,1fr)] lg:gap-10">
      <div class="min-w-0">
        <Show when={past().length || alerts().length || ahead().length} fallback={<p class="mb-9 max-w-prose leading-relaxed text-neutral-300">{all().length ? 'Add something with a time, like “dawai 9 baje”, and it shows up here.' : 'Your vault is empty. Tap the plus and type “kal 10 baje bank jaana”.'}</p>}>
          <ol aria-label="Today" class="mb-9">
            <For each={past()}>{(t) => <TaskMoment task={t} now={now()} onOpen={() => setEdit(t)} />}</For>
            <For each={alerts()}>{(a) => <Moment glow when={clock(a.at)} title={a.title} note={a.body && a.body !== 'Task' ? `Ringing now. ${a.body}` : 'Ringing now'} onOpen={() => { const r = records()[a.recId]; if (r) setEdit(r) }}>
              <div class="mt-4 flex flex-wrap gap-2">
                <Btn onClick={() => act(a, 'done')} aria-label={`Mark ${a.title} done`}><Check size={15} class="mr-1.5 inline" />Done</Btn>
                <Btn variant="soft" aria-label={`Remind me of ${a.title} in 15 minutes`} onClick={() => act(a, 'snooze15')}>15 min</Btn>
                <Btn variant="soft" aria-label={`Remind me of ${a.title} in 1 hour`} onClick={() => act(a, 'snooze60')}>1 hour</Btn>
              </div>
            </Moment>}</For>
            <For each={ahead()}>{(t) => <TaskMoment task={t} now={now()} glow={glowing() === t.id} onOpen={() => setEdit(t)} />}</For>
          </ol>
        </Show>
        <BackupNudge count={all().filter((r) => !r.deletedAt).length} />
        <Show when={gEvents().length > 0}><Quiet title="Google Calendar"><For each={gEvents()}>{(e) => <Line icon={<CalendarDays size={16} />} name={e.title} note={e.at.length > 10 ? clock(new Date(e.at).getTime()) : 'All day'} />}</For></Quiet></Show>
      </div>

      <aside aria-label="This week" class="min-w-0">
        <section class="mb-7 flex items-end justify-between gap-4 border-t border-neutral-800 pt-5 lg:block lg:border-0 lg:pt-0">
          <div><h2 class="font-sans text-[0.95rem] tracking-normal text-neutral-400">Spent today</h2><p class="font-display text-[2.1rem] font-bold leading-tight tabular-nums text-neutral-50">{money(f().todaySpent)}</p></div>
          <p class="pb-1.5 text-sm tabular-nums text-neutral-400 lg:pb-0">{money(f().monthSpent)} this month</p>
        </section>
        <Show when={f().bills.length > 0}><Quiet title="Bills this week"><For each={f().bills}>{(b) => <Line icon={<Receipt size={16} />} name={b.title} note={(b.amount ? money(b.amount) + ', ' : '') + shortDay(b.due)} onOpen={() => setEdit(b)} />}</For></Quiet></Show>
        <Show when={f().dates.length > 0}><Quiet title="Coming up"><For each={f().dates}>{(d) => <Line icon={<Cake size={16} />} name={d.title} note={shortDay(dateOccurrence(d))} onOpen={() => setEdit(d)} />}</For></Quiet></Show>
        <Show when={expiring().length > 0}><Quiet title="Renew soon"><For each={expiring()}>{(v) => <Line icon={<CalendarClock size={16} />} name={v.title} note={expiresIn(v.expires)} onOpen={() => setEdit(v)} />}</For></Quiet></Show>
        <Show when={f().meds.length > 0}><Quiet title="Medicines"><For each={f().meds}>{(m) => <Line icon={<Pill size={16} />} name={m.name} note={m.times.join(', ')} onOpen={() => setEdit(m)} />}</For></Quiet></Show>
        <Show when={pinned().length > 0}><Section title="Pinned notes"><For each={pinned()}>{(n) => <Card onClick={() => setEdit(n)}><div class="font-medium">{n.title}</div><div class="mt-0.5 line-clamp-2 text-sm text-neutral-400">{n.body}</div></Card>}</For></Section></Show>
        <Quiet title="Daily brief">
          <div class="flex flex-wrap gap-2 pt-1">
            <Btn variant="soft" class="px-3" disabled={briefBusy()} onClick={() => brief('morning')}><Sun size={14} class="mr-1.5 inline" />Plan my day</Btn>
            <Btn variant="soft" class="px-3" disabled={briefBusy()} onClick={() => brief('night')}><Moon size={14} class="mr-1.5 inline" />Review today</Btn>
            <Btn variant="soft" class="px-3" disabled={briefBusy()} onClick={() => brief('week')}><CalendarRange size={14} class="mr-1.5 inline" />Review my week</Btn>
          </div>
          <Show when={!briefBusy()} fallback={<p role="status" class="mt-3 flex items-center gap-2 text-sm text-neutral-400"><Sparkles size={14} class="text-glow" />Writing your brief…</p>}>
            <Show when={summary()}><p class="mt-3 whitespace-pre-wrap leading-relaxed text-neutral-200">{summary()}</p></Show>
          </Show>
        </Quiet>
      </aside>
    </div>
    <Editor rec={edit()} onClose={() => setEdit(null)} />
  </>
}

/** One thing on the day's line. Only what needs action now glows. */
function Moment(props: { when: string; title: string; note?: string; glow?: boolean; late?: boolean; onOpen: () => void; onDone?: () => void; children?: JSX.Element }) {
  return <li class="group flex">
    <span class={cx('w-[4.2rem] shrink-0 whitespace-nowrap text-right text-[0.8rem] tabular-nums', props.glow ? 'pt-[1.05rem] text-glow' : 'pt-[0.7rem]', !props.glow && (props.late ? 'text-kiln' : 'text-neutral-400'))}>{props.when}</span>
    <span aria-hidden="true" class="flex w-10 shrink-0 flex-col items-center">
      <span class={cx('w-0.5 bg-neutral-800 group-first:bg-transparent', props.glow ? 'h-[1.1rem]' : 'h-[0.95rem]')} />
      <span class={props.glow ? 'kindle size-3.5 rounded-full bg-orange-400 shadow-[0_0_1.75rem_0.4rem_rgba(255,122,26,0.35)]' : cx('size-2.5 rounded-full border-2', props.late ? 'border-neutral-700 bg-neutral-700' : 'border-neutral-500')} />
      <span class="w-0.5 flex-1 bg-neutral-800 group-last:bg-transparent" />
    </span>
    <div class={cx('min-w-0 flex-1', props.glow ? 'pb-7 pt-1.5' : 'pb-3 pt-2')}>
      <div class="flex items-start gap-3">
        <button type="button" onClick={() => props.onOpen()} class="min-w-0 flex-1 text-left">
          <span class={props.glow ? cx('block break-words font-display font-bold leading-[1.14] text-neutral-50 lg:text-[2.2rem]', props.title.length > 28 ? 'text-[1.4rem]' : 'text-[1.75rem]') : cx('line-clamp-2', props.late ? 'text-neutral-300' : 'text-neutral-100')}>{props.title}</span>
          <Show when={props.note}><span class={cx('block text-sm', props.glow ? 'mt-1 text-glow' : 'text-kiln')}>{props.note}</span></Show>
        </button>
        <Show when={props.onDone}><button type="button" onClick={() => props.onDone!()} class="-m-2 grid size-11 shrink-0 place-items-center" aria-label={`Complete ${props.title}`}><span class="grid size-7 place-items-center rounded-full border-2 border-neutral-600 text-transparent transition-colors hover:border-sage hover:text-sage"><Check size={14} /></span></button></Show>
      </div>
      {props.children}
    </div>
  </li>
}

function TaskMoment(props: { task: Task; now: number; glow?: boolean; onOpen: () => void }) {
  const due = () => props.task.due!
  const today = () => sameDay(due(), props.now)
  const late = () => due() < props.now
  const note = () => props.glow ? (today() ? until(due() - props.now) : clock(due())) : late() ? (today() ? 'Not done yet' : 'Left from before') : undefined
  return <Moment when={today() ? clock(due()) : shortDay(due())} title={props.task.title} glow={props.glow} late={late()} note={note()} onOpen={props.onOpen} onDone={() => completeWithUndo(props.task)} />
}

/** A plain list under a thin line, for what only needs a glance. */
function Quiet(props: { title: string; children: JSX.Element }) {
  return <section class="mb-6 border-t border-neutral-800 pt-4"><h2 class="mb-1 text-[1.05rem] font-semibold text-neutral-200">{props.title}</h2>{props.children}</section>
}

function Line(props: { icon: JSX.Element; name: string; note: string; onOpen?: () => void }) {
  const inside = () => <><span class="shrink-0 text-neutral-500">{props.icon}</span><span class="min-w-0 flex-1 truncate">{props.name}</span><span class="shrink-0 text-sm tabular-nums text-neutral-400">{props.note}</span></>
  return <Show when={props.onOpen} fallback={<div class="flex min-h-11 items-center gap-3">{inside()}</div>}><button type="button" onClick={() => props.onOpen!()} class="flex min-h-11 w-full items-center gap-3 text-left">{inside()}</button></Show>
}

function BackupNudge(props: { count: number }) {
  const settings = useVault((s) => s.settings) // re-check when the export or snooze time changes
  const overdue = () => { settings(); return backupOverdue(props.count) }
  const last = () => Math.max(settings().lastExport ?? 0, settings().lastBackup ?? 0)
  return <Show when={overdue()}><Card class="mb-6 flex flex-wrap items-center gap-3 text-sm">
    <div class="min-w-0 basis-full sm:flex-1 sm:basis-0"><div class="font-medium text-neutral-100">Save a backup off this device</div>
      <div class="text-neutral-300">{last() ? `Last backup ${new Date(last()).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}.` : 'No backup yet.'} If this device is lost, the file and your Recovery Code bring everything back.</div></div>
    <div class="flex gap-2">
      <Btn variant="soft" class="px-3.5" onClick={() => downloadBackup().then(() => toast('Backup saved. Keep it on a laptop or USB drive.')).catch(toastErr)}>Export backup</Btn>
      <Btn variant="ghost" class="px-3" onClick={() => useVault.getState().updateSettings({ backupNudgeSnoozed: Date.now() })}>Later</Btn>
    </div>
  </Card></Show>
}
