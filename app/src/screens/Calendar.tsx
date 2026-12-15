import { For, Index, Show, createMemo, createSignal } from 'solid-js'
import { ChevronLeft, ChevronRight, Pill } from 'lucide-solid'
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
  const [view, setView] = createSignal({ y: today.getFullYear(), m: today.getMonth() })
  const [day, setDay] = createSignal(today.getDate())
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  const agenda = createMemo(() => monthAgenda(Object.values(records()), view().y, view().m))
  const meds = createMemo(() => live(records(), 'med').filter((m) => m.active))
  const first = () => new Date(view().y, view().m, 1).getDay()
  const days = createMemo(() => Array.from({ length: new Date(view().y, view().m + 1, 0).getDate() }, (_, i) => i + 1))
  const isToday = (d: number) => view().y === today.getFullYear() && view().m === today.getMonth() && d === today.getDate()
  const move = (by: number) => { const d = new Date(view().y, view().m + by, 1); setView({ y: d.getFullYear(), m: d.getMonth() }); setDay(by === 0 ? today.getDate() : 1) }
  const items = () => agenda().get(day()) ?? []
  const label = () => new Date(view().y, view().m, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  return <>
    <Header title="Calendar" sub={label()} right={<>
      <Btn variant="soft" class="px-2.5" aria-label="Previous month" onClick={() => move(-1)}><ChevronLeft size={18} /></Btn>
      <Btn variant="soft" class="px-3" onClick={() => setView({ y: today.getFullYear(), m: today.getMonth() })}>Today</Btn>
      <Btn variant="soft" class="px-2.5" aria-label="Next month" onClick={() => move(1)}><ChevronRight size={18} /></Btn></>} />
    <div class="mb-6 rounded-2xl border border-neutral-800 bg-neutral-900 p-2.5 lg:max-w-2xl">
      <div class="grid grid-cols-7 text-center text-xs text-neutral-500"><Index each={WEEK}>{(w) => <div class="py-1.5">{w()}</div>}</Index></div>
      <div class="grid grid-cols-7 gap-1">
        <Index each={Array.from({ length: first() })}>{() => <div />}</Index>
        <For each={days()}>{(d) => {
          const list = () => agenda().get(d) ?? []
          const kinds = () => [...new Set(list().map((x) => x.kind))]
          return <button type="button" onClick={() => setDay(d)} aria-pressed={day() === d}
            aria-label={`${d} ${label()}${list().length ? `, ${list().length} item${list().length > 1 ? 's' : ''}` : ''}`}
            class={cx('flex aspect-square flex-col items-center justify-center gap-1 rounded-xl text-sm tabular-nums transition-colors',
              day() === d ? 'bg-neutral-100 font-semibold text-neutral-950' : 'hover:bg-neutral-800', isToday(d) && day() !== d && 'ring-1 ring-orange-400')}>
            {d}
            <span class="flex h-1.5 gap-0.5"><For each={kinds().slice(0, 4)}>{(k) => <span class={cx('size-1.5 rounded-full', DOT[k])} />}</For></span>
          </button>
        }}</For>
      </div>
    </div>
    <Section title={new Date(view().y, view().m, day()).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}>
      <Show when={items().length} fallback={<Empty>Nothing on this day.</Empty>}>
        <For each={items()}>{(x) => <Card onClick={() => setEdit(x.rec)} class="flex items-center gap-3">
          <span class={cx('size-2.5 shrink-0 rounded-full', DOT[x.kind])} aria-hidden="true" />
          <span class={cx('min-w-0 flex-1 truncate', x.done && 'text-neutral-500 line-through')}>{x.label}</span>
          <span class="shrink-0 text-sm text-neutral-400">{KIND[x.kind]}{x.kind === 'task' || x.kind === 'bill' ? `, ${new Date(x.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}` : ''}</span>
        </Card>}</For>
      </Show>
      <Show when={meds().length > 0}><Card class="flex items-center gap-3 text-sm text-neutral-400"><Pill size={15} class="shrink-0" />Daily medicines: {meds().map((m) => m.name).join(', ')}</Card></Show>
    </Section>
    <Editor rec={edit()} onClose={() => setEdit(null)} />
  </>
}
