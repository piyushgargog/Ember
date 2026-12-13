import { useEffect, useMemo, useState } from 'react'
import { Check, Clock, Sun, Moon, CalendarDays, Search, Sparkles } from 'lucide-react'
import { useVault } from '../store/vault'
import { dueNow, act, type Alert } from '../lib/reminders'
import { facts, smartSummary, describe, searchForUser } from '../ai/assistant'
import { NotifyWarning } from '../components/NotifyWarning'
import { fmtWhen } from '../lib/parse'
import { dateOccurrence, completeTask } from '../lib/actions'
import { todaysGoogleEvents } from '../sync/calendar'
import { signedIn } from '../sync/google'
import { Card, Header, Section, Empty, money, Btn, Input } from '../components/ui'
import { Editor } from '../components/Editor'
import type { AnyRecord, Note } from '../types'

export default function Today() {
  const records = useVault((s) => s.records)
  const all = useMemo(() => Object.values(records), [records])
  const f = useMemo(() => facts(all), [all])
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  const [summary, setSummary] = useState<string | null>(null)
  const [briefBusy, setBriefBusy] = useState(false)
  const brief = async (when: 'morning' | 'night') => { if (briefBusy) return; setBriefBusy(true); setSummary(null); try { setSummary(await smartSummary(all, when)) } finally { setBriefBusy(false) } }
  const [gEvents, setG] = useState<{ title: string; at: string }[]>([])
  const [q, setQ] = useState('')
  useEffect(() => { setAlerts(dueNow(all)); const id = setInterval(() => setAlerts(dueNow(Object.values(useVault.getState().records))), 30000); return () => clearInterval(id) }, [all])
  useEffect(() => { if (signedIn('calendar')) todaysGoogleEvents().then(setG).catch(() => null) }, [])
  const hour = new Date().getHours()
  const pinned = all.filter((r): r is Note => r.type === 'note' && !!r.pinned && !r.deletedAt)
  const results = q.trim() ? searchForUser(all, q) : []

  return <>
    <Header title={hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'} sub={new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })} />
    <div className="relative mb-5 lg:max-w-xl"><Search size={17} className="absolute left-3 top-3 text-neutral-500" /><Input aria-label="Search Ember" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tasks, notes and more…" className="pl-9" /></div>
    <NotifyWarning />
    {q.trim() ? <Section title={`Results (${results.length})`}>{results.length ? results.map((r) => <Card key={r.id} onClick={() => setEdit(r)}><div className="text-sm">{describe(r)}</div></Card>) : <Empty>No results</Empty>}</Section> : <div className="grid min-w-0 lg:grid-cols-[minmax(0,1.5fr)_minmax(16rem,1fr)] lg:gap-6">
      <div className="min-w-0">

    {alerts.length > 0 && <Section title="🔔 Due now">{alerts.map((a) => <Card key={a.key} className="border-amber-500/40 bg-amber-500/5">
      <div className="font-medium">{a.title}</div><div className="text-xs text-neutral-400">{a.body} · {fmtWhen(a.at)}</div>
      <div className="mt-2 flex gap-2"><Btn className="px-3 py-1.5" onClick={() => act(a, 'done')}><Check size={14} className="mr-1 inline" />Done</Btn>
        <Btn variant="soft" className="px-3 py-1.5" onClick={() => act(a, 'snooze15')}><Clock size={14} className="mr-1 inline" />15m</Btn>
        <Btn variant="soft" className="px-3 py-1.5" onClick={() => act(a, 'snooze60')}>1h</Btn></div></Card>)}</Section>}

    {(f.overdue.length > 0 || f.today.length > 0) && <Section title="Tasks">
      {[...f.overdue, ...f.today].map((t) => <Card key={t.id} className="flex items-center gap-3">
        <button onClick={() => completeTask(t)} className="h-6 w-6 shrink-0 rounded-full border-2 border-neutral-600 hover:border-orange-400" aria-label="Complete" />
        <div className="flex-1" onClick={() => setEdit(t)}><div>{t.title}</div><div className={`text-xs ${t.due! < Date.now() ? 'text-red-400' : 'text-neutral-500'}`}>{fmtWhen(t.due!)}</div></div></Card>)}
    </Section>}

    {gEvents.length > 0 && <Section title="Google Calendar">{gEvents.map((e, i) => <Card key={i} className="flex items-center gap-2 text-sm"><CalendarDays size={14} className="text-sky-400" /><span className="flex-1">{e.title}</span><span className="text-xs text-neutral-500">{e.at.length > 10 ? new Date(e.at).toLocaleString('en-IN', { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'All day'}</span></Card>)}</Section>}

    {f.bills.length > 0 && <Section title="Bills this week">{f.bills.map((b) => <Card key={b.id} onClick={() => setEdit(b)} className="flex justify-between text-sm"><span>{b.title}</span><span className="text-neutral-400">{b.amount ? money(b.amount) + ' · ' : ''}{new Date(b.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span></Card>)}</Section>}
    {f.dates.length > 0 && <Section title="Coming up">{f.dates.map((d) => <Card key={d.id} onClick={() => setEdit(d)} className="flex justify-between text-sm"><span>{d.kind === 'birthday' ? '🎂' : d.kind === 'anniversary' ? '💍' : '⏳'} {d.title}</span><span className="text-neutral-400">{new Date(dateOccurrence(d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span></Card>)}</Section>}
    {f.meds.length > 0 && <Section title="Medicines today">{f.meds.map((m) => <Card key={m.id} onClick={() => setEdit(m)} className="text-sm">💊 {m.name} <span className="text-neutral-500">— {m.times.join(', ')}</span></Card>)}</Section>}
    {all.length === 0 && <Card className="p-5"><div className="font-medium">Your day is clear</div><p className="mt-1 text-sm text-neutral-400">Use Add or ask to capture a task, note or expense.</p></Card>}
      </div>
      <aside aria-label="Daily overview" className="mt-4 min-w-0 lg:mt-0">
        <Card className="mb-5 border-orange-500/25 bg-[#1b140e] p-4">
          <h2 className="flex items-center gap-2 font-semibold"><Sparkles size={17} className="text-orange-400" />Daily brief</h2>
          <div className="mt-3 flex flex-wrap gap-2">
            <Btn variant="soft" className="px-3 py-1.5" disabled={briefBusy} onClick={() => brief('morning')}><Sun size={14} className="mr-1 inline" />Morning</Btn>
            <Btn variant="soft" className="px-3 py-1.5" disabled={briefBusy} onClick={() => brief('night')}><Moon size={14} className="mr-1 inline" />Night</Btn>
          </div>
          {briefBusy ? <p role="status" className="mt-3 text-sm text-neutral-400">Writing your brief…</p> : summary && <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed">{summary}</p>}
        </Card>
        {pinned.length > 0 && <Section title="Pinned notes">{pinned.map((n) => <Card key={n.id} onClick={() => setEdit(n)}><div className="font-medium">{n.title}</div><div className="line-clamp-2 text-sm text-neutral-400">{n.body}</div></Card>)}</Section>}
        <Section title="Spending"><Card className="grid grid-cols-2 gap-3"><div><p className="text-xs text-neutral-400">Today</p><p className="mt-1 break-words font-semibold tabular-nums">{money(f.todaySpent)}</p></div><div><p className="text-xs text-neutral-400">This month</p><p className="mt-1 break-words font-semibold tabular-nums">{money(f.monthSpent)}</p></div></Card></Section>
      </aside>
    </div>}
    <Editor rec={edit} onClose={() => setEdit(null)} />
  </>
}
