import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Pill } from 'lucide-react'
import { useVault, live } from '../store/vault'
import type { AnyRecord } from '../types'
import { Card, Header, Section, Empty, Btn, cx } from '../components/ui'
import { Editor } from '../components/Editor'
import { monthAgenda, type AgendaKind } from '../lib/agenda'

const DOT: Record<AgendaKind, string> = { task: 'bg-orange-400', bill: 'bg-sky-400', date: 'bg-pink-400', expiry: 'bg-amber-300', udhaar: 'bg-sage' }
const KIND: Record<AgendaKind, string> = { task: 'Task', bill: 'Bill', date: 'Date', expiry: 'Renewal', udhaar: 'Udhaar' }
const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S']

export function Calendar() {
  const records = useVault((s) => s.records)
  const today = new Date()
  const [view, setView] = useState({ y: today.getFullYear(), m: today.getMonth() })
  const [day, setDay] = useState(today.getDate())
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  const agenda = useMemo(() => monthAgenda(Object.values(records), view.y, view.m), [records, view])
  const meds = live(records, 'med').filter((m) => m.active)
  const first = new Date(view.y, view.m, 1).getDay(), count = new Date(view.y, view.m + 1, 0).getDate()
  const isToday = (d: number) => view.y === today.getFullYear() && view.m === today.getMonth() && d === today.getDate()
  const move = (by: number) => { const d = new Date(view.y, view.m + by, 1); setView({ y: d.getFullYear(), m: d.getMonth() }); setDay(by === 0 ? today.getDate() : 1) }
  const items = agenda.get(day) ?? []
  const label = new Date(view.y, view.m, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  return <>
    <Header title="Calendar" sub={label} right={<>
      <Btn variant="soft" className="px-2.5" aria-label="Previous month" onClick={() => move(-1)}><ChevronLeft size={18} /></Btn>
      <Btn variant="soft" className="px-3" onClick={() => setView({ y: today.getFullYear(), m: today.getMonth() })}>Today</Btn>
      <Btn variant="soft" className="px-2.5" aria-label="Next month" onClick={() => move(1)}><ChevronRight size={18} /></Btn></>} />
    <div className="mb-6 rounded-2xl border border-neutral-800 bg-neutral-900 p-2.5 lg:max-w-2xl">
      <div className="grid grid-cols-7 text-center text-xs text-neutral-500">{WEEK.map((w, i) => <div key={i} className="py-1.5">{w}</div>)}</div>
      <div className="grid grid-cols-7 gap-1">
        {Array.from({ length: first }, (_, i) => <div key={`pad${i}`} />)}
        {Array.from({ length: count }, (_, i) => i + 1).map((d) => {
          const list = agenda.get(d) ?? []
          const kinds = [...new Set(list.map((x) => x.kind))]
          return <button key={d} type="button" onClick={() => setDay(d)} aria-pressed={day === d}
            aria-label={`${d} ${label}${list.length ? `, ${list.length} item${list.length > 1 ? 's' : ''}` : ''}`}
            className={cx('flex aspect-square flex-col items-center justify-center gap-1 rounded-xl text-sm tabular-nums transition-colors',
              day === d ? 'bg-neutral-100 font-semibold text-neutral-950' : 'hover:bg-neutral-800', isToday(d) && day !== d && 'ring-1 ring-orange-400')}>
            {d}
            <span className="flex h-1.5 gap-0.5">{kinds.slice(0, 4).map((k) => <span key={k} className={cx('size-1.5 rounded-full', DOT[k])} />)}</span>
          </button>
        })}
      </div>
    </div>
    <Section title={new Date(view.y, view.m, day).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}>
      {items.length ? items.map((x, i) => <Card key={`${x.rec.id}${i}`} onClick={() => setEdit(x.rec)} className="flex items-center gap-3">
        <span className={cx('size-2.5 shrink-0 rounded-full', DOT[x.kind])} aria-hidden />
        <span className={cx('min-w-0 flex-1 truncate', x.done && 'text-neutral-500 line-through')}>{x.label}</span>
        <span className="shrink-0 text-sm text-neutral-400">{KIND[x.kind]}{x.kind === 'task' || x.kind === 'bill' ? `, ${new Date(x.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}` : ''}</span>
      </Card>) : <Empty>Nothing on this day.</Empty>}
      {meds.length > 0 && <Card className="flex items-center gap-3 text-sm text-neutral-400"><Pill size={15} className="shrink-0" />Daily medicines: {meds.map((m) => m.name).join(', ')}</Card>}
    </Section>
    <Editor rec={edit} onClose={() => setEdit(null)} />
  </>
}
