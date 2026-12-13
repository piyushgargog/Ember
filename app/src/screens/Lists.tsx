// List screens for every module. Each is small because the Editor does the heavy lifting.
import { useMemo, useState, type ReactNode } from 'react'
import { Plus, Check, RotateCcw, Trash2, Eye, EyeOff } from 'lucide-react'
import { useVault, live } from '../store/vault'
import type { AnyRecord, Bill, Expense, ImpDate, Item, Med, Note, RecordType, Task, VaultItem } from '../types'
import { blank, Editor, CopyBtn } from '../components/Editor'
import { Btn, Card, Chips, Empty, Header, Section, money, cx, toast } from '../components/ui'
import { fmtWhen } from '../lib/parse'
import { completeTask, payBill, dateOccurrence, dayKey, takeMed } from '../lib/actions'
import { TYPE_LABEL } from '../types'
import { SecureSpace } from './SecureSpace'

function useEditor() {
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  return { edit, open: setEdit, view: <Editor rec={edit} onClose={() => setEdit(null)} /> }
}
const AddBtn = ({ type, open }: { type: RecordType; open: (r: AnyRecord) => void }) =>
  <Btn variant="soft" className="px-3 py-2" onClick={() => open(blank(type))} aria-label={`Add ${TYPE_LABEL[type]}`}><Plus size={18} /></Btn>

// ---------------- Tasks ----------------
export function Tasks() {
  const records = useVault((s) => s.records)
  const [tab, setTab] = useState<'open' | 'nodate' | 'done'>('open')
  const e = useEditor()
  const tasks = live(records, 'task')
  const list = tasks.filter((t) => tab === 'done' ? t.done : !t.done && (tab === 'nodate' ? !t.due : !!t.due))
    .sort((a, b) => tab === 'done' ? (b.doneAt ?? 0) - (a.doneAt ?? 0) : (a.due ?? 0) - (b.due ?? 0) || (a.priority === 'high' ? -1 : 1))
  return <>
    <Header title="Tasks" right={<AddBtn type="task" open={e.open} />} />
    <Chips value={tab} onChange={setTab} options={[{ v: 'open', l: 'Scheduled' }, { v: 'nodate', l: 'Anytime' }, { v: 'done', l: 'Done' }]} />
    <div className="space-y-2">{list.length ? list.map((t) => <TaskRow key={t.id} t={t} onOpen={() => e.open(t)} />) : <Empty>Nothing here 🎉</Empty>}</div>
    {e.view}
  </>
}
function TaskRow({ t, onOpen }: { t: Task; onOpen: () => void }) {
  const save = useVault((s) => s.save)
  const overdue = !t.done && t.due && t.due < Date.now()
  return <Card className="flex items-center gap-3">
    <button onClick={() => t.done ? save({ ...t, done: false }) : completeTask(t)} aria-label="Toggle done"
      className={cx('flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2', t.done ? 'border-orange-400 bg-orange-400 text-neutral-950' : t.priority === 'high' ? 'border-red-400' : 'border-neutral-600')}>{t.done && <Check size={14} />}</button>
    <div className="flex-1" onClick={onOpen}>
      <div className={cx(t.done && 'text-neutral-500 line-through')}>{t.title}</div>
      {t.due && <div className={cx('text-xs', overdue ? 'text-red-400' : 'text-neutral-500')}>{fmtWhen(t.due)}{t.repeat !== 'none' ? ` · ${t.repeat}` : ''}{t.remind ? ' · 🔔' : ''}</div>}
    </div>
  </Card>
}

// ---------------- Money ----------------
export function Money() {
  const records = useVault((s) => s.records)
  const [tab, setTab] = useState<'month' | 'udhaar' | 'bills'>('month')
  const e = useEditor()
  const exps = live(records, 'expense')
  const now = new Date(), ms = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  const month = exps.filter((x) => x.at >= ms && (x.kind === 'spent' || x.kind === 'income')).sort((a, b) => b.at - a.at)
  const spent = month.filter((x) => x.kind === 'spent').reduce((s, x) => s + x.amount, 0)
  const income = month.filter((x) => x.kind === 'income').reduce((s, x) => s + x.amount, 0)
  const cats = useMemo(() => { const c: Record<string, number> = {}; for (const x of month) if (x.kind === 'spent') c[x.category] = (c[x.category] ?? 0) + x.amount; return Object.entries(c).sort((a, b) => b[1] - a[1]) }, [month])
  const udhaar = exps.filter((x) => x.kind === 'lent' || x.kind === 'borrowed')
  const bills = live(records, 'bill').sort((a, b) => a.due - b.due)
  return <>
    <Header title="Money" right={<AddBtn type={tab === 'bills' ? 'bill' : 'expense'} open={e.open} />} />
    <Chips value={tab} onChange={setTab} options={[{ v: 'month', l: 'This month' }, { v: 'udhaar', l: 'Lent & borrowed' }, { v: 'bills', l: 'Bills' }]} />
    {tab === 'month' && <>
      <div className="mb-4 grid grid-cols-2 gap-2"><Card><div className="text-xs text-neutral-500">Spent</div><div className="text-xl font-semibold">{money(spent)}</div></Card><Card><div className="text-xs text-neutral-500">Income</div><div className="text-xl font-semibold text-orange-400">{money(income)}</div></Card></div>
      {cats.length > 0 && <Section title="By category"><Card>{cats.map(([c, v]) => <div key={c} className="mb-2 last:mb-0">
        <div className="flex justify-between text-sm"><span>{c}</span><span className="text-neutral-400">{money(v)}</span></div>
        <div className="mt-1 h-1.5 rounded bg-neutral-800"><div className="h-1.5 rounded bg-orange-400" style={{ width: `${(v / spent) * 100}%` }} /></div></div>)}</Card></Section>}
      <Section title="Entries">{month.length ? month.map((x) => <ExpRow key={x.id} x={x} onOpen={() => e.open(x)} />) : <Empty>No entries this month. Turn on SMS auto-read in Settings.</Empty>}</Section>
    </>}
    {tab === 'udhaar' && <Section title="Lent & borrowed">{udhaar.length ? udhaar.sort((a, b) => Number(a.settled) - Number(b.settled)).map((x) => <ExpRow key={x.id} x={x} onOpen={() => e.open(x)} />) : <Empty>Nothing lent or borrowed</Empty>}</Section>}
    {tab === 'bills' && <Section title="Bills & renewals">{bills.length ? bills.map((b) => <BillRow key={b.id} b={b} onOpen={() => e.open(b)} />) : <Empty>No bills</Empty>}</Section>}
    {e.view}
  </>
}
function ExpRow({ x, onOpen }: { x: Expense; onOpen: () => void }) {
  const sign = x.kind === 'income' ? '+' : x.kind === 'lent' ? '→' : x.kind === 'borrowed' ? '←' : '−'
  return <Card onClick={onOpen} className={cx('flex items-center justify-between', x.settled && 'opacity-50')}>
    <div><div className="text-sm">{x.title}</div><div className="text-xs text-neutral-500">{x.category} · {new Date(x.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}{x.source === 'sms' ? ' · SMS' : ''}{x.settled ? ' · settled' : ''}</div></div>
    <div className={cx('font-medium', x.kind === 'income' && 'text-orange-400')}>{sign}{money(x.amount)}</div>
  </Card>
}
function BillRow({ b, onOpen }: { b: Bill; onOpen: () => void }) {
  const soon = b.due - Date.now() < 3 * 864e5
  return <Card className="flex items-center gap-3">
    <div className="flex-1" onClick={onOpen}><div>{b.title}{b.amount ? <span className="text-neutral-400"> · {money(b.amount)}</span> : null}</div>
      <div className={cx('text-xs', soon ? 'text-amber-400' : 'text-neutral-500')}>{b.remindDaysBefore < 0 ? 'Paid' : `Due ${fmtWhen(b.due)}`} · {b.repeat}</div></div>
    {b.remindDaysBefore >= 0 && <Btn variant="soft" className="px-3 py-1.5" onClick={async () => { await payBill(b); toast('Paid ✓') }}>Paid</Btn>}
  </Card>
}

// ---------------- Vault ----------------
export function Vault() {
  const records = useVault((s) => s.records)
  const [q, setQ] = useState('')
  const [secureSpace, setSecureSpace] = useState(false)
  const e = useEditor()
  const items = live(records, 'vault').filter((v) => !v.secureSpace && (!q || `${v.title} ${v.username ?? ''} ${v.url ?? ''}`.toLowerCase().includes(q.toLowerCase()))).sort((a, b) => a.title.localeCompare(b.title))
  return <>
    <Header title="Vault" sub="Passwords, IDs, documents — never sent to AI" right={<AddBtn type="vault" open={e.open} />} />
    <Btn variant="soft" className="mb-3" onClick={() => setSecureSpace(true)}>Secure Space</Btn>
    <input value={q} onChange={(ev) => setQ(ev.target.value)} placeholder="Search vault" className="mb-3 w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none" />
    <div className="space-y-2">{items.length ? items.map((v) => <VaultRow key={v.id} v={v} onOpen={() => e.open(v)} />) : <Empty>Your vault is empty</Empty>}</div>
    {e.view}
    {secureSpace && <SecureSpace onClose={() => setSecureSpace(false)} />}
  </>
}
function VaultRow({ v, onOpen }: { v: VaultItem; onOpen: () => void }) {
  const [show, setShow] = useState(false)
  return <Card>
    <div className="flex items-center gap-2"><div className="flex-1" onClick={onOpen}><div>{v.title}</div><div className="text-xs text-neutral-500">{v.username || v.kind}{v.attachments.length ? ` · ${v.attachments.length} file(s)` : ''}</div></div>
      {(v.password || v.number) && <><Btn variant="ghost" className="px-2" onClick={() => setShow(!show)}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</Btn><CopyBtn text={v.password || v.number} /></>}</div>
    {show && <div className="mt-2 break-all rounded-lg bg-neutral-950 p-2 font-mono text-sm">{v.password || v.number}</div>}
  </Card>
}

// ---------------- Generic simple lists ----------------
function SimpleList<T extends AnyRecord>({ title, type, sub, items, row }: { title: string; type: RecordType; sub?: string; items: T[]; row: (r: T) => ReactNode }) {
  const e = useEditor()
  return <>
    <Header title={title} sub={sub} right={<AddBtn type={type} open={e.open} />} />
    <div className="space-y-2">{items.length ? items.map((r) => <Card key={r.id} onClick={() => e.open(r)}>{row(r)}</Card>) : <Empty>Nothing yet. Tap + to add.</Empty>}</div>
    {e.view}
  </>
}

export function Notes() {
  const records = useVault((s) => s.records)
  const notes = live(records, 'note').sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
  return <SimpleList<Note> title="Notes" type="note" items={notes} row={(n) => <>
    <div className="font-medium">{n.pinned ? '📌 ' : ''}{n.secret ? '🔒 ' : ''}{n.title}</div>
    {n.body && <div className="line-clamp-2 text-sm text-neutral-400">{n.body}</div>}
    <div className="mt-1 text-xs text-neutral-500">{n.checklist.length ? `☑ ${n.checklist.filter((c) => c.done).length}/${n.checklist.length} · ` : ''}{n.attachments.length ? `📎 ${n.attachments.length} · ` : ''}{n.tags.map((t) => '#' + t).join(' ')}</div></>} />
}
export function Dates() {
  const records = useVault((s) => s.records)
  const items = live(records, 'date').sort((a, b) => dateOccurrence(a) - dateOccurrence(b))
  return <SimpleList<ImpDate> title="Important dates" type="date" items={items} row={(d) => {
    const days = Math.round((dateOccurrence(d) - new Date().setHours(0, 0, 0, 0)) / 864e5)
    return <div className="flex justify-between"><span>{d.kind === 'birthday' ? '🎂' : d.kind === 'anniversary' ? '💍' : d.kind === 'expiry' ? '⏳' : '📅'} {d.title}</span>
      <span className="text-sm text-neutral-400">{days === 0 ? 'Today' : days < 0 ? 'Passed' : `${days}d`} · {new Date(dateOccurrence(d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span></div>
  }} />
}
export function Items() {
  const records = useVault((s) => s.records)
  const items = live(records, 'item').sort((a, b) => a.title.localeCompare(b.title))
  return <SimpleList<Item> title="Where is it?" type="item" sub="Where you kept things" items={items} row={(i) => <><div className="font-medium">{i.title}</div><div className="text-sm text-neutral-400">📍 {i.place || '—'}</div></>} />
}
export function Meds() {
  const records = useVault((s) => s.records)
  const meds = live(records, 'med').sort((a, b) => Number(b.active) - Number(a.active))
  const e = useEditor()
  const k = dayKey(new Date())
  return <>
    <Header title="Medicines" right={<AddBtn type="med" open={e.open} />} />
    <div className="space-y-2">{meds.length ? meds.map((m: Med) => <Card key={m.id} className={cx(!m.active && 'opacity-50')}>
      <div onClick={() => e.open(m)}><div className="font-medium">💊 {m.name}</div><div className="text-xs text-neutral-500">{m.dose}</div></div>
      <div className="mt-2 flex flex-wrap gap-2">{m.times.map((t) => { const slot = `${k} ${t}`, taken = !!m.taken[slot]
        return <button key={t} disabled={taken || !m.active} onClick={() => takeMed(m, slot)} className={cx('rounded-full px-3 py-1 text-sm', taken ? 'bg-orange-400/20 text-orange-300' : 'bg-neutral-800')}>{taken ? '✓ ' : ''}{t}</button> })}</div>
    </Card>) : <Empty>No medicines</Empty>}</div>
    {e.view}
  </>
}

export function Trash() {
  const records = useVault((s) => s.records)
  const { restore, purge } = useVault()
  const items = Object.values(records).filter((r) => r.deletedAt).sort((a, b) => b.deletedAt! - a.deletedAt!)
  return <>
    <Header title="Trash" sub="Items are deleted forever after 30 days" />
    <div className="space-y-2">{items.length ? items.map((r) => <Card key={r.id} className="flex items-center gap-2">
      <div className="flex-1"><div className="text-sm">{'title' in r ? r.title : r.name}</div><div className="text-xs text-neutral-500">{TYPE_LABEL[r.type]} · {Math.max(0, 30 - Math.floor((Date.now() - r.deletedAt!) / 864e5))} days left</div></div>
      <Btn variant="soft" className="px-2" onClick={() => restore(r.id)} aria-label="Restore"><RotateCcw size={16} /></Btn>
      <Btn variant="danger" className="px-2" onClick={() => confirm('Delete forever?') && purge(r.id)} aria-label="Delete forever"><Trash2 size={16} /></Btn>
    </Card>) : <Empty>Trash is empty</Empty>}</div>
  </>
}
