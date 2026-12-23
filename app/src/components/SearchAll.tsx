import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js'
import { Search } from 'lucide-solid'
import { create } from '../lib/store'
import type { AnyRecord } from '../types'
import { TYPE_LABEL } from '../types'
import { useVault } from '../store/vault'
import { Empty, Input, Sheet, money } from './ui'
import { Editor } from './Editor'
import { searchRecords } from '../lib/search'
import { categoryName } from '../lib/blank'

export function detail(r: AnyRecord): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  switch (r.type) {
    case 'task': return r.done ? 'Done' : r.due ? `Due ${day(r.due)}` : 'Task'
    case 'note': return r.tags.length ? r.tags.join(', ') : 'Note'
    case 'bill': return `${r.amount ? money(r.amount) + ', ' : ''}due ${day(r.due)}`
    case 'date': return `${r.kind[0].toUpperCase()}${r.kind.slice(1)}, ${day(r.date)}`
    case 'vault': return r.username || r.kind
    case 'item': return r.place
    case 'expense': return `${money(r.amount)}, ${categoryName(r.category)}, ${day(r.at)}`
    case 'med': return r.times.join(', ') || 'Medicine'
  }
}

const searchState = create<{ open: boolean }>(() => ({ open: false }))
export const openSearch = () => searchState.setState({ open: true })

/** One search sheet for the whole app; Ctrl+K or / opens it on a keyboard. */
export function SearchAll() {
  const open = searchState((s) => s.open)
  onMount(() => {
    const key = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))
      if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) { e.preventDefault(); openSearch() }
    }
    window.addEventListener('keydown', key)
    onCleanup(() => window.removeEventListener('keydown', key))
  })
  const records = useVault((s) => s.records)
  const [q, setQ] = createSignal('')
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  const results = createMemo(() => searchRecords(records(), q()))
  const close = () => { setQ(''); searchState.setState({ open: false }) }
  return <>
    <Sheet open={open() && !edit()} onClose={close} title="Search">
      <div class="relative"><Search size={17} class="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" />
        <Input ref={(el) => queueMicrotask(() => el.focus())} aria-label="Search everything" value={q()} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Tasks, notes, bills, places, people" class="pl-10" /></div>
      <div class="mt-4 min-h-[40vh]">
        <Show when={q().trim()} fallback={<p class="px-1 text-sm text-neutral-500">Searches everything except passwords, ID numbers, secret notes and Secure Space.</p>}>
          <Show when={results().length} fallback={<Empty>Nothing matches “{q().trim()}”.</Empty>}>
            <ul class="grid gap-1"><For each={results()}>{(r) => <li>
              <button type="button" onClick={() => setEdit(r)} class="flex w-full items-baseline gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-neutral-800">
                <span class="min-w-0 flex-1"><span class="block truncate">{r.type === 'med' ? r.name : r.title}</span><span class="block truncate text-sm text-neutral-400">{detail(r)}</span></span>
                <span class="shrink-0 text-xs text-neutral-500">{TYPE_LABEL[r.type]}</span>
              </button></li>}</For></ul>
          </Show>
        </Show>
      </div>
    </Sheet>
    <Editor rec={edit()} onClose={() => setEdit(null)} />
  </>
}
