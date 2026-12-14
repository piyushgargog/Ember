import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { Search } from 'lucide-react'
import type { AnyRecord } from '../types'
import { TYPE_LABEL } from '../types'
import { useVault } from '../store/vault'
import { Empty, Input, Sheet, money } from './ui'
import { Editor } from './Editor'
import { searchRecords } from '../lib/search'

function detail(r: AnyRecord): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  switch (r.type) {
    case 'task': return r.done ? 'Done' : r.due ? `Due ${day(r.due)}` : 'Task'
    case 'note': return r.tags.length ? r.tags.join(', ') : 'Note'
    case 'bill': return `${r.amount ? money(r.amount) + ', ' : ''}due ${day(r.due)}`
    case 'date': return `${r.kind[0].toUpperCase()}${r.kind.slice(1)}, ${day(r.date)}`
    case 'vault': return r.username || r.kind
    case 'item': return r.place
    case 'expense': return `${money(r.amount)}, ${r.category}, ${day(r.at)}`
    case 'med': return r.times.join(', ') || 'Medicine'
  }
}

const useSearch = create<{ open: boolean }>(() => ({ open: false }))
export const openSearch = () => useSearch.setState({ open: true })

/** One search sheet for the whole app; Ctrl+K or / opens it on a keyboard. */
export function SearchAll() {
  const open = useSearch((s) => s.open)
  const onClose = () => useSearch.setState({ open: false })
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))
      if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) { e.preventDefault(); openSearch() }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  const records = useVault((s) => s.records)
  const [q, setQ] = useState('')
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  const results = useMemo(() => searchRecords(records, q), [records, q])
  const close = () => { setQ(''); onClose() }
  return <>
    <Sheet open={open && !edit} onClose={close} title="Search">
      <div className="relative"><Search size={17} className="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" />
        <Input autoFocus aria-label="Search everything" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Tasks, notes, bills, places, people" className="pl-10" /></div>
      <div className="mt-4 min-h-[40vh]">
        {!q.trim() ? <p className="px-1 text-sm text-neutral-500">Searches everything except passwords, ID numbers, secret notes and Secure Space.</p>
          : results.length ? <ul className="grid gap-1">{results.map((r) => <li key={r.id}>
            <button type="button" onClick={() => setEdit(r)} className="flex w-full items-baseline gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-neutral-800">
              <span className="min-w-0 flex-1"><span className="block truncate">{r.type === 'med' ? r.name : r.title}</span><span className="block truncate text-sm text-neutral-400">{detail(r)}</span></span>
              <span className="shrink-0 text-xs text-neutral-500">{TYPE_LABEL[r.type]}</span>
            </button></li>)}</ul>
          : <Empty>Nothing matches “{q.trim()}”.</Empty>}
      </div>
    </Sheet>
    {edit && <Editor rec={edit} onClose={() => setEdit(null)} />}
  </>
}
