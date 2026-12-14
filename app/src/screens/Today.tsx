import { useEffect, useMemo, useState } from 'react'
import { CalendarClock, Check, Clock, Sun, Moon, CalendarDays, CalendarRange, Search, Sparkles, Pill, Receipt, Cake } from 'lucide-react'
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
  const all = useMemo(() => Object.values(records), [records])
  const f = useMemo(() => facts(all), [all])
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  const [summary, setSummary] = useState<string | null>(null)
  const [briefBusy, setBriefBusy] = useState(false)
  const brief = async (when: 'morning' | 'night' | 'week') => { if (briefBusy) return; setBriefBusy(true); setSummary(null); try { setSummary(await smartSummary(all, when)) } finally { setBriefBusy(false) } }
  const [gEvents, setG] = useState<{ title: string; at: string }[]>([])
  const [q, setQ] = useState('')
  useEffect(() => { setAlerts(dueNow(all)); const id = setInterval(() => setAlerts(dueNow(Object.values(useVault.getState().records))), 30000); return () => clearInterval(id) }, [all])
  useEffect(() => { if (signedIn('calendar')) todaysGoogleEvents().then(setG).catch(() => null) }, [])
  const hour = new Date().getHours()
  const expiring = expiringSoon(all)
  const pinned = all.filter((r): r is Note => r.type === 'note' && !!r.pinned && !r.deletedAt)
  const results = useMemo(() => searchRecords(records, q, 30), [records, q])

  // The one thing most likely to be forgotten: something ringing now, else the next timed task.
  const timeline = [...f.overdue, ...f.today].sort((a, b) => a.due! - b.due!)
  const upcoming = all.filter((r): r is Task => r.type === 'task' && !r.done && !r.deletedAt && !r.secret && !!r.due && r.due >= Date.now())
    .sort((a, b) => a.due! - b.due!)[0]
  const ringing = alerts[0]
  const rest = alerts.slice(1)

  return <>
    <Header title={hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'} sub={new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })} />
    <div className="relative mb-6 lg:max-w-xl"><Search size={17} className="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label="Search Ember" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tasks, notes, places…" className="pl-10" /></div>
    <NotifyWarning />
    <BackupNudge count={all.filter((r) => !r.deletedAt).length} />
    {q.trim() ? <Section title={results.length ? `${results.length} found` : 'Search'}>{results.length ? results.map((r) => <Card key={r.id} onClick={() => setEdit(r)}><div className="text-sm">{describe(r)}</div></Card>) : <Empty>Nothing matches “{q.trim()}”. Try a shorter word.</Empty>}</Section> : <div className="grid min-w-0 lg:grid-cols-[minmax(0,1.6fr)_minmax(17rem,1fr)] lg:gap-10">
      <div className="min-w-0">
        <NextUp ringing={ringing} upcoming={upcoming} onOpen={setEdit} />

        {rest.length > 0 && <Section title="Also ringing">{rest.map((a) => <Card key={a.key} className="flex items-center gap-3">
          <div className="min-w-0 flex-1"><div className="font-medium">{a.title}</div><div className="text-xs text-neutral-400">{a.body}</div></div>
          <Btn variant="soft" className="px-3 py-1.5" onClick={() => act(a, 'done')} aria-label={`Mark ${a.title} done`}><Check size={15} /></Btn>
          <Btn variant="ghost" className="px-3 py-1.5" onClick={() => act(a, 'snooze15')}>15m</Btn></Card>)}</Section>}

        <Section title="Today">{timeline.length ? timeline.map((t) => <TimelineRow key={t.id} task={t} onOpen={() => setEdit(t)} />)
          : <Empty>{all.length ? 'Nothing timed for today. Add something with a time, like “dawai 9 baje”.' : 'Your vault is empty. Tap Add or ask and type “kal 10 baje bank jaana”.'}</Empty>}</Section>

        {gEvents.length > 0 && <Section title="Google Calendar">{gEvents.map((e, i) => <Card key={i} className="flex items-center gap-3 text-sm"><CalendarDays size={15} className="shrink-0 text-sky-300" /><span className="flex-1">{e.title}</span><span className="text-xs tabular-nums text-neutral-400">{e.at.length > 10 ? clock(new Date(e.at).getTime()) : 'All day'}</span></Card>)}</Section>}
      </div>

      <aside aria-label="This week" className="min-w-0">
        {f.bills.length > 0 && <Section title="Bills this week">{f.bills.map((b) => <Card key={b.id} onClick={() => setEdit(b)} className="flex items-center gap-3 text-sm"><Receipt size={15} className="shrink-0 text-neutral-500" /><span className="flex-1">{b.title}</span><span className="tabular-nums text-neutral-400">{b.amount ? money(b.amount) + ', ' : ''}{shortDay(b.due)}</span></Card>)}</Section>}
        {f.dates.length > 0 && <Section title="Coming up">{f.dates.map((d) => <Card key={d.id} onClick={() => setEdit(d)} className="flex items-center gap-3 text-sm"><Cake size={15} className="shrink-0 text-neutral-500" /><span className="flex-1">{d.title}</span><span className="tabular-nums text-neutral-400">{shortDay(dateOccurrence(d))}</span></Card>)}</Section>}
        {expiring.length > 0 && <Section title="Renew soon">{expiring.map((v) => <Card key={v.id} onClick={() => setEdit(v)} className="flex items-center gap-3 text-sm"><CalendarClock size={15} className="shrink-0 text-orange-300" /><span className="flex-1">{v.title}</span><span className="text-neutral-400">{expiresIn(v.expires)}</span></Card>)}</Section>}
        {f.meds.length > 0 && <Section title="Medicines">{f.meds.map((m) => <Card key={m.id} onClick={() => setEdit(m)} className="flex items-center gap-3 text-sm"><Pill size={15} className="shrink-0 text-neutral-500" /><span className="flex-1">{m.name}</span><span className="tabular-nums text-neutral-400">{m.times.join(', ')}</span></Card>)}</Section>}
        {pinned.length > 0 && <Section title="Pinned notes">{pinned.map((n) => <Card key={n.id} onClick={() => setEdit(n)}><div className="font-medium">{n.title}</div><div className="mt-0.5 line-clamp-2 text-sm text-neutral-400">{n.body}</div></Card>)}</Section>}
        <Section title="Spent">
          <div className="grid grid-cols-2 divide-x divide-neutral-800 rounded-2xl border border-neutral-800 bg-neutral-900">
            <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">Today</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(f.todaySpent)}</p></div>
            <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">This month</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(f.monthSpent)}</p></div>
          </div>
        </Section>
        <Section title="Daily brief">
          <Card className="p-4">
            <div className="flex flex-wrap gap-2">
              <Btn variant="soft" className="px-3 py-1.5" disabled={briefBusy} onClick={() => brief('morning')}><Sun size={14} className="mr-1.5 inline" />Plan my day</Btn>
              <Btn variant="soft" className="px-3 py-1.5" disabled={briefBusy} onClick={() => brief('night')}><Moon size={14} className="mr-1.5 inline" />Review today</Btn>
              <Btn variant="soft" className="px-3 py-1.5" disabled={briefBusy} onClick={() => brief('week')}><CalendarRange size={14} className="mr-1.5 inline" />Review my week</Btn>
            </div>
            {briefBusy ? <p role="status" className="mt-3 flex items-center gap-2 text-sm text-neutral-400"><Sparkles size={14} className="text-glow" />Writing your brief…</p>
              : summary && <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-neutral-200">{summary}</p>}
          </Card>
        </Section>
      </aside>
    </div>}
    <Editor rec={edit} onClose={() => setEdit(null)} />
  </>
}

function BackupNudge({ count }: { count: number }) {
  useVault((s) => s.settings) // re-render when the export or snooze time changes
  if (!backupOverdue(count)) return null
  const last = Math.max(useVault.getState().settings.lastExport ?? 0, useVault.getState().settings.lastBackup ?? 0)
  return <Card className="mb-6 flex flex-wrap items-center gap-3 text-sm">
    <div className="min-w-0 flex-1"><div className="font-medium text-neutral-100">Save a backup off this device</div>
      <div className="text-neutral-300">{last ? `Last backup ${new Date(last).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}.` : 'No backup yet.'} If this device is lost, the file and your Recovery Code bring everything back.</div></div>
    <div className="flex gap-2">
      <Btn className="px-3.5 py-2" onClick={() => downloadBackup().then(() => toast('Backup saved. Keep it on a laptop or USB drive.')).catch(toastErr)}>Export backup</Btn>
      <Btn variant="ghost" className="px-3 py-2" onClick={() => useVault.getState().updateSettings({ backupNudgeSnoozed: Date.now() })}>Later</Btn>
    </div>
  </Card>
}

function NextUp({ ringing, upcoming, onOpen }: { ringing?: Alert; upcoming?: Task; onOpen: (r: AnyRecord) => void }) {
  if (!ringing && !upcoming) return null
  const title = ringing ? ringing.title : upcoming!.title
  return <section aria-label="Next" className="kindle mb-8 rounded-3xl border border-orange-400/40 bg-[radial-gradient(120%_140%_at_0%_0%,rgba(255,122,26,0.16),transparent_60%)] p-5 lg:p-7">
    <p className="flex items-center gap-2 text-sm font-medium text-glow">
      <span className="size-2.5 rounded-full bg-orange-400" />
      {ringing ? 'Ringing now' : `Next, ${relativeWhen(upcoming!.due!)}`}
    </p>
    <h2 className="mt-2 text-[1.9rem] font-bold leading-[1.1] text-neutral-50 lg:text-[2.6rem]">
      {upcoming && !ringing ? <button type="button" onClick={() => onOpen(upcoming)} className="text-left hover:underline hover:decoration-orange-400/60 hover:underline-offset-4">{title}</button> : title}
    </h2>
    {ringing && <p className="mt-1 text-sm text-neutral-300">{ringing.body}</p>}
    <div className="mt-5 flex flex-wrap gap-2">
      {ringing ? <>
        <Btn onClick={() => act(ringing, 'done')}><Check size={15} className="mr-1.5 inline" />Done</Btn>
        <Btn variant="soft" onClick={() => act(ringing, 'snooze15')}><Clock size={15} className="mr-1.5 inline" />15 min</Btn>
        <Btn variant="soft" onClick={() => act(ringing, 'snooze60')}>1 hour</Btn>
      </> : <Btn variant="soft" onClick={() => completeWithUndo(upcoming!)}><Check size={15} className="mr-1.5 inline" />Mark done</Btn>}
    </div>
  </section>
}

function TimelineRow({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const late = task.due! < Date.now()
  const earlierDay = new Date(task.due!).toDateString() !== new Date().toDateString()
  return <Card className="flex items-center gap-4">
    <span className={cx('w-16 shrink-0 text-sm tabular-nums', late ? 'font-medium text-kiln' : 'text-neutral-400')}>{earlierDay ? shortDay(task.due!) : clock(task.due!)}</span>
    <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left"><span className="block truncate">{task.title}</span>{late && <span className="text-xs text-kiln">Overdue</span>}</button>
    <button type="button" onClick={() => completeWithUndo(task)} className="grid size-7 shrink-0 place-items-center rounded-full border-2 border-neutral-600 text-transparent transition-colors hover:border-sage hover:text-sage" aria-label={`Complete ${task.title}`}><Check size={14} /></button>
  </Card>
}
