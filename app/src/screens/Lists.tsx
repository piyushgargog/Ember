// List screens for every module. Each is small because the Editor does the heavy lifting.
import { useMemo, useState, type ReactNode } from 'react'
import { Plus, Check, RotateCcw, Trash2, Eye, EyeOff, Search, ShieldCheck, ChevronRight, Pin, Lock, Paperclip, ListChecks, MapPin, Cake, Heart, Hourglass, CalendarDays, Pill, Repeat, Bell, TriangleAlert } from 'lucide-react'
import { useVault, live } from '../store/vault'
import type { AnyRecord, Bill, Expense, ImpDate, Item, Med, Note, RecordType, Task, VaultItem } from '../types'
import { blank, Editor, CopyBtn } from '../components/Editor'
import { Btn, Card, Chips, Empty, Header, Input, Section, money, cx, toast, toastErr } from '../components/ui'
import { fmtWhen } from '../lib/parse'
import { completeWithUndo, payBillWithUndo, dateOccurrence, dayKey, takeMed } from '../lib/actions'
import { TYPE_LABEL } from '../types'
import { SecureSpace } from './SecureSpace'
import { passwordIssues, type PasswordIssue } from '../lib/passwordHealth'
import { everyLabel } from '../lib/every'
import { expiresIn } from '../lib/expiry'
import { applyRepayment, balances, remaining, type Balance } from '../lib/udhaar'

const DAY = 864e5
const startOfDay = (ms = Date.now()) => new Date(ms).setHours(0, 0, 0, 0)
const shortDate = (ms: number) => new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
/** Time alone for today, "Tomorrow, …" next, the full date further out. */
function dueLabel(ms: number) {
  const d = Math.round((startOfDay(ms) - startOfDay()) / DAY)
  return d === 0 ? clock(ms) : d === 1 ? `Tomorrow, ${clock(ms)}` : fmtWhen(ms)
}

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
  const open = tasks.filter((t) => !t.done)
  const byDue = (a: Task, b: Task) => (a.due ?? 0) - (b.due ?? 0) || Number(b.priority === 'high') - Number(a.priority === 'high')
  const today = startOfDay(), tomorrow = today + DAY
  const scheduled = open.filter((t) => t.due).sort(byDue)
  const groups: [string, Task[]][] = [
    ['Overdue', scheduled.filter((t) => t.due! < Date.now())],
    ['Today', scheduled.filter((t) => t.due! >= Date.now() && t.due! < tomorrow)],
    ['Tomorrow', scheduled.filter((t) => t.due! >= tomorrow && t.due! < tomorrow + DAY)],
    ['Later', scheduled.filter((t) => t.due! >= tomorrow + DAY)],
  ]
  const recurring = open.filter((t) => t.every)
  const anytime = open.filter((t) => !t.due && !t.every).sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high') || b.updatedAt - a.updatedAt)
  const done = tasks.filter((t) => t.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
  return <>
    <Header title="Tasks" sub={open.length ? `${open.length} open` : undefined} right={<AddBtn type="task" open={e.open} />} />
    <Chips value={tab} onChange={setTab} options={[{ v: 'open', l: 'Scheduled' }, { v: 'nodate', l: 'Anytime' }, { v: 'done', l: 'Done' }]} />
    {tab === 'open' && recurring.length > 0 && <Section title="Again and again">{recurring.map((t) => <TaskRow key={t.id} t={t} onOpen={() => e.open(t)} />)}</Section>}
    {tab === 'open' && (scheduled.length ? groups.filter(([, l]) => l.length).map(([title, list]) =>
      <Section key={title} title={title}>{list.map((t) => <TaskRow key={t.id} t={t} onOpen={() => e.open(t)} />)}</Section>)
      : !recurring.length && <Empty>Nothing scheduled. Add a task with a time, like “kal 10 baje bank jaana”.</Empty>)}
    {tab === 'nodate' && (anytime.length ? <Section title="Whenever you get to it">{anytime.map((t) => <TaskRow key={t.id} t={t} onOpen={() => e.open(t)} />)}</Section>
      : <Empty>No tasks without a date. Tasks you add without a time land here.</Empty>)}
    {tab === 'done' && (done.length ? <Section title="Completed">{done.slice(0, 100).map((t) => <TaskRow key={t.id} t={t} onOpen={() => e.open(t)} />)}</Section>
      : <Empty>Completed tasks show up here.</Empty>)}
    {e.view}
  </>
}
function TaskRow({ t, onOpen }: { t: Task; onOpen: () => void }) {
  const save = useVault((s) => s.save)
  const overdue = !t.done && !!t.due && t.due < Date.now()
  return <Card className="flex items-center gap-3">
    <button type="button" onClick={() => t.done ? save({ ...t, done: false }) : completeWithUndo(t)} aria-label="Toggle done"
      className={cx('grid size-7 shrink-0 place-items-center rounded-full border-2 transition-colors', t.done ? 'border-sage bg-sage text-neutral-950' : t.priority === 'high' ? 'border-orange-400 text-transparent hover:text-orange-400' : 'border-neutral-600 text-transparent hover:border-sage hover:text-sage')}><Check size={14} /></button>
    <button type="button" className="min-w-0 flex-1 text-left" onClick={onOpen}>
      <span className={cx('block truncate', t.done && 'text-neutral-500 line-through')}>{t.title}</span>
      {t.every && !t.done && <span className="flex items-center gap-1.5 text-sm text-neutral-400"><Repeat size={12} aria-hidden />{everyLabel(t.every)}{t.every.from ? '' : '. Open to choose the hours'}</span>}
      {(t.due || t.repeat !== 'none') && <span className={cx('flex items-center gap-1.5 text-sm', overdue ? 'text-kiln' : 'text-neutral-400')}>
        {t.due && dueLabel(t.due)}
        {t.repeat !== 'none' && <><Repeat size={12} aria-hidden />{t.repeat}</>}
        {t.remind && <Bell size={12} aria-label="Reminder on" />}
      </span>}
    </button>
  </Card>
}

// ---------------- Money ----------------
export function Money() {
  const records = useVault((s) => s.records)
  const [tab, setTab] = useState<'month' | 'udhaar' | 'bills'>('month')
  const e = useEditor()
  const exps = live(records, 'expense')
  const now = new Date(), ms = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime()
  const month = exps.filter((x) => x.at >= ms && (x.kind === 'spent' || x.kind === 'income')).sort((a, b) => b.at - a.at)
  const spent = month.filter((x) => x.kind === 'spent').reduce((s, x) => s + x.amount, 0)
  const income = month.filter((x) => x.kind === 'income').reduce((s, x) => s + x.amount, 0)
  // Same number of days into last month, so the comparison is fair mid-month.
  const prevSameDay = Math.min(prevStart + (Date.now() - ms), ms)
  const prevSpent = exps.filter((x) => x.kind === 'spent' && x.at >= prevStart && x.at < prevSameDay).reduce((s, x) => s + x.amount, 0)
  const cats = useMemo(() => { const c: Record<string, number> = {}; for (const x of month) if (x.kind === 'spent') c[x.category] = (c[x.category] ?? 0) + x.amount; return Object.entries(c).sort((a, b) => b[1] - a[1]) }, [month])
  const udhaar = exps.filter((x) => x.kind === 'lent' || x.kind === 'borrowed')
  const lentOpen = udhaar.filter((x) => x.kind === 'lent').reduce((s, x) => s + remaining(x), 0)
  const borrowedOpen = udhaar.filter((x) => x.kind === 'borrowed').reduce((s, x) => s + remaining(x), 0)
  const people = balances(udhaar)
  const bills = live(records, 'bill').sort((a, b) => a.due - b.due)
  const diff = spent - prevSpent
  const budget = useVault((s) => s.settings.monthlyBudget)
  return <>
    <Header title="Money" right={<AddBtn type={tab === 'bills' ? 'bill' : 'expense'} open={e.open} />} />
    <Chips value={tab} onChange={setTab} options={[{ v: 'month', l: 'This month' }, { v: 'udhaar', l: 'Lent & borrowed' }, { v: 'bills', l: 'Bills' }]} />
    {tab === 'month' && <>
      <div className="mb-7 grid grid-cols-2 divide-x divide-neutral-800 rounded-2xl border border-neutral-800 bg-neutral-900">
        <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">Spent</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(spent)}</p>
          {prevSpent > 0 && <p className={cx('mt-0.5 text-xs', diff > 0 ? 'text-kiln' : 'text-sage')}>{money(Math.abs(diff))} {diff > 0 ? 'more' : 'less'} than last month so far</p>}</div>
        <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">Income</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums text-sage">{money(income)}</p></div>
      </div>
      <BudgetBar spent={spent} budget={budget} />
      {cats.length > 0 && <Section title="By category"><Card className="space-y-3 p-4">{cats.map(([c, v]) => <div key={c}>
        <div className="flex justify-between text-sm"><span>{c}</span><span className="tabular-nums text-neutral-400">{money(v)}</span></div>
        <div className="mt-1.5 h-1.5 rounded-full bg-neutral-800"><div className="h-1.5 rounded-full bg-orange-400" style={{ width: `${(v / spent) * 100}%` }} /></div></div>)}</Card></Section>}
      <Section title="Entries">{month.length ? month.map((x) => <ExpRow key={x.id} x={x} onOpen={() => e.open(x)} />) : <Empty>No entries this month. Type “250 chai” in Add or ask, or turn on bank SMS in Settings.</Empty>}</Section>
    </>}
    {tab === 'udhaar' && <>
      {(lentOpen > 0 || borrowedOpen > 0) && <div className="mb-7 grid grid-cols-2 divide-x divide-neutral-800 rounded-2xl border border-neutral-800 bg-neutral-900">
        <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">Others owe you</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(lentOpen)}</p></div>
        <div className="px-4 py-3.5"><p className="text-sm text-neutral-400">You owe</p><p className="mt-0.5 font-display text-2xl font-semibold tabular-nums">{money(borrowedOpen)}</p></div>
      </div>}
      {people.length > 0 && <Section title="Who owes whom">{people.map((b) => <BalanceRow key={b.person} b={b} />)}</Section>}
      <Section title="All entries">{udhaar.length ? udhaar.sort((a, b) => Number(a.settled) - Number(b.settled)).map((x) => <ExpRow key={x.id} x={x} onOpen={() => e.open(x)} />) : <Empty>Nothing lent or borrowed. Try “Rahul ko 500 diye”.</Empty>}</Section>
    </>}
    {tab === 'bills' && <Section title="Bills & renewals">{bills.length ? bills.map((b) => <BillRow key={b.id} b={b} onOpen={() => e.open(b)} />) : <Empty>No bills yet. Add rent, recharge or insurance and Ember reminds you before the due date.</Empty>}</Section>}
    {e.view}
  </>
}
function ExpRow({ x, onOpen }: { x: Expense; onOpen: () => void }) {
  const sign = x.kind === 'income' ? '+' : x.kind === 'lent' ? '→ ' : x.kind === 'borrowed' ? '← ' : '−'
  const part = (x.kind === 'lent' || x.kind === 'borrowed') && !x.settled && x.repaid?.length ? `${money(remaining(x))} left` : ''
  const meta = [x.category, shortDate(x.at), x.source === 'sms' ? 'from SMS' : '', part, x.settled ? 'settled' : ''].filter(Boolean).join(', ')
  return <Card onClick={onOpen} className={cx('flex items-center justify-between gap-3', x.settled && 'opacity-50')}>
    <div className="min-w-0"><div className="truncate">{x.title}</div><div className="text-sm text-neutral-400">{meta}</div></div>
    <div className={cx('shrink-0 font-medium tabular-nums', x.kind === 'income' && 'text-sage')}>{sign}{money(x.amount)}</div>
  </Card>
}
function BalanceRow({ b }: { b: Balance }) {
  const [open, setOpen] = useState(false)
  const owed = b.owesYou >= b.youOwe
  const total = owed ? b.owesYou : b.youOwe
  const [value, setValue] = useState(String(total))
  const settle = async (amount: number) => {
    const entries = b.entries.filter((x) => x.kind === (owed ? 'lent' : 'borrowed')).map((x) => useVault.getState().records[x.id] as typeof x)
    try {
      for (const x of applyRepayment(entries, amount)) await useVault.getState().save(x)
      setOpen(false)
      toast(amount >= total ? `${b.person}: hisaab poora` : `${b.person}: ${money(total - amount)} baaki`)
    } catch (e) { toastErr(e) }
  }
  return <Card>
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1"><div className="truncate font-medium">{b.person}</div>
        <div className="text-sm text-neutral-400">{owed ? `Owes you ${money(b.owesYou)}` : `You owe ${money(b.youOwe)}`}{b.owesYou && b.youOwe ? `, and you owe ${money(owed ? b.youOwe : b.owesYou)}` : ''}</div></div>
      {!open && <Btn variant="soft" className="shrink-0 px-3 py-1.5" onClick={() => { setValue(String(total)); setOpen(true) }}>{owed ? 'Got money back' : 'Paid back'}</Btn>}
    </div>
    {open && <form className="mt-3 flex gap-2" onSubmit={(ev) => { ev.preventDefault(); const n = Math.min(Number(value), total); if (n > 0) void settle(n) }}>
      <Input aria-label={`Amount for ${b.person}`} inputMode="numeric" autoFocus value={value} onChange={(ev) => setValue(ev.target.value.replace(/\D/g, ''))} />
      <Btn type="submit">Save</Btn><Btn type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Btn>
    </form>}
  </Card>
}
function BillRow({ b, onOpen }: { b: Bill; onOpen: () => void }) {
  const soon = b.due - Date.now() < 3 * DAY
  const paid = b.remindDaysBefore < 0
  return <Card className="flex items-center gap-3">
    <button type="button" className="min-w-0 flex-1 text-left" onClick={onOpen}><span className="block truncate">{b.title}{b.amount ? <span className="text-neutral-400">, {money(b.amount)}</span> : null}</span>
      <span className={cx('block text-sm', !paid && soon ? 'text-glow' : 'text-neutral-400')}>{paid ? 'Paid' : `Due ${fmtWhen(b.due)}`}{b.repeat !== 'none' ? `, ${b.repeat}` : ''}</span></button>
    {!paid && <Btn variant="soft" className="px-3 py-1.5" onClick={() => payBillWithUndo(b)}>Paid</Btn>}
  </Card>
}

function BudgetBar({ spent, budget }: { spent: number; budget?: number }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(budget ? String(budget) : '')
  const save = async () => {
    const n = Math.round(Number(value))
    await useVault.getState().updateSettings({ monthlyBudget: n > 0 ? n : undefined })
    setEditing(false)
    toast(n > 0 ? `Monthly budget set to ${money(n)}` : 'Budget removed')
  }
  if (editing) return <form className="mb-7 flex gap-2" onSubmit={(ev) => { ev.preventDefault(); void save() }}>
    <Input aria-label="Monthly budget in rupees" inputMode="numeric" autoFocus value={value} onChange={(ev) => setValue(ev.target.value.replace(/\D/g, ''))} placeholder="Monthly budget, e.g. 20000" />
    <Btn type="submit">Save</Btn><Btn type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Btn>
  </form>
  if (!budget) return <button type="button" onClick={() => setEditing(true)} className="-mt-4 mb-7 text-sm text-neutral-400 underline-offset-4 hover:text-neutral-200 hover:underline">Set a monthly budget</button>
  const used = spent / budget
  const day = new Date().getDate(), days = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate()
  const left = budget - spent
  return <div className="-mt-3 mb-7">
    <div className="flex items-baseline justify-between text-sm"><span className={cx(left < 0 ? 'text-kiln' : 'text-neutral-300')}>{left < 0 ? `${money(-left)} over budget` : `${money(left)} left of ${money(budget)}`}</span>
      <button type="button" onClick={() => setEditing(true)} className="text-neutral-500 hover:text-neutral-300">Edit</button></div>
    <div className="relative mt-1.5 h-2 rounded-full bg-neutral-800" role="meter" aria-label="Budget used" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={spent}>
      <div className={cx('h-2 rounded-full', used > 1 ? 'bg-kiln' : used > day / days ? 'bg-orange-400' : 'bg-sage')} style={{ width: `${Math.min(used, 1) * 100}%` }} />
      <div className="absolute top-[-3px] h-3.5 w-0.5 rounded bg-neutral-400" style={{ left: `${(day / days) * 100}%` }} title="Where you'd be at an even pace" />
    </div>
    {left > 0 && <p className="mt-1.5 text-xs text-neutral-500">About {money(Math.floor(left / (days - day + 1)))} a day for the rest of the month</p>}
  </div>
}

// ---------------- Vault ----------------
export function Vault() {
  const records = useVault((s) => s.records)
  const [q, setQ] = useState('')
  const [secureSpace, setSecureSpace] = useState(false)
  const [attention, setAttention] = useState(false)
  const e = useEditor()
  const all = live(records, 'vault')
  const issues = useMemo(() => passwordIssues(live(records, 'vault')), [records])
  const items = all.filter((v) => !v.secureSpace && (!attention || issues.has(v.id)) && (!q || `${v.title} ${v.username ?? ''} ${v.url ?? ''}`.toLowerCase().includes(q.toLowerCase()))).sort((a, b) => a.title.localeCompare(b.title))
  const reused = [...issues.values()].filter((i) => i.includes('reused')).length, weak = [...issues.values()].filter((i) => i.includes('weak')).length
  return <>
    <Header title="Vault" sub="Passwords, IDs and documents. Never given to the AI." right={<AddBtn type="vault" open={e.open} />} />
    <button type="button" aria-label="Secure Space" onClick={() => setSecureSpace(true)} className="mb-6 flex w-full items-center gap-3.5 rounded-2xl border border-neutral-800 bg-neutral-900 p-4 text-left transition-colors hover:bg-neutral-800/70">
      <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-sage/15 text-sage"><ShieldCheck size={20} /></span>
      <span className="min-w-0 flex-1"><span className="block font-medium">Secure Space</span><span className="block text-sm text-neutral-400">Keys and secrets behind a second passphrase</span></span>
      <ChevronRight size={17} className="text-neutral-600" />
    </button>
    {issues.size > 0 && <div className="mb-6 flex items-center gap-3.5 rounded-2xl border border-orange-400/30 bg-orange-400/10 p-4">
      <TriangleAlert size={20} className="shrink-0 text-orange-300" />
      <p className="min-w-0 flex-1 text-sm"><span className="block font-medium text-neutral-100">{issues.size} password{issues.size > 1 ? 's' : ''} need{issues.size > 1 ? '' : 's'} changing</span>
        <span className="text-neutral-400">{[reused && `${reused} reused`, weak && `${weak} weak`].filter(Boolean).join(', ')}. Checked on this device only.</span></p>
      <Btn variant="soft" className="shrink-0 px-3 py-1.5" aria-pressed={attention} onClick={() => setAttention(!attention)}>{attention ? 'Show all' : 'Show them'}</Btn>
    </div>}
    <div className="relative mb-5"><Search size={17} className="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label="Search vault" value={q} onChange={(ev) => setQ(ev.target.value)} placeholder="Search vault" className="pl-10" /></div>
    {items.length ? <Section title={q ? `${items.length} found` : 'Saved items'}>{items.map((v) => <VaultRow key={v.id} v={v} issues={issues.get(v.id)} onOpen={() => e.open(v)} />)}</Section>
      : <Empty>{q ? `Nothing matches “${q}”.` : 'Your vault is empty. Tap + to save a password, ID number or document.'}</Empty>}
    {e.view}
    {secureSpace && <SecureSpace onClose={() => setSecureSpace(false)} />}
  </>
}
function VaultRow({ v, onOpen, issues }: { v: VaultItem; onOpen: () => void; issues?: PasswordIssue[] }) {
  const [show, setShow] = useState(false)
  const secret = v.password || v.number
  return <Card>
    <div className="flex items-center gap-2">
      <button type="button" className="min-w-0 flex-1 text-left" onClick={onOpen}><span className="block truncate">{v.title}</span>
        <span className="block text-sm text-neutral-400">{v.username || v.kind}{v.attachments.length ? `, ${v.attachments.length} file${v.attachments.length > 1 ? 's' : ''}` : ''}{issues && <span className="text-orange-300">{`, ${issues.join(' and ')} password`}</span>}{v.expires && <span className={v.expires - Date.now() < (v.expiryNoticeDays ?? 30) * DAY ? 'text-orange-300' : ''}>{`, ${expiresIn(v.expires)}`}</span>}</span></button>
      {secret && <><Btn variant="ghost" className="px-2" aria-label={show ? 'Hide' : 'Show'} onClick={() => setShow(!show)}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</Btn><CopyBtn text={secret} /></>}
    </div>
    {show && <div className="mt-2 break-all rounded-lg bg-neutral-950 p-2.5 font-mono text-sm">{secret}</div>}
  </Card>
}

// ---------------- Generic simple lists ----------------
function SimpleList<T extends AnyRecord>({ title, type, sub, items, row, empty, searchText }: { title: string; type: RecordType; sub?: string; items: T[]; row: (r: T) => ReactNode; empty: string; searchText?: (r: T) => string }) {
  const e = useEditor()
  const [q, setQ] = useState('')
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = searchText && words.length ? items.filter((r) => { const text = searchText(r).toLowerCase(); return words.every((w) => text.includes(w)) }) : items
  return <>
    <Header title={title} sub={sub} right={<AddBtn type={type} open={e.open} />} />
    {searchText && items.length > 3 && <div className="relative mb-5"><Search size={17} className="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label={`Search ${title}`} value={q} onChange={(ev) => setQ(ev.target.value)} placeholder={`Search ${title.toLowerCase()}`} className="pl-10" /></div>}
    {shown.length ? <div className="list-group">{shown.map((r) => <Card key={r.id} onClick={() => e.open(r)}>{row(r)}</Card>)}</div> : <Empty>{items.length ? `Nothing matches “${q.trim()}”.` : empty}</Empty>}
    {e.view}
  </>
}

export function Notes() {
  const records = useVault((s) => s.records)
  const notes = live(records, 'note').sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
  return <SimpleList<Note> title="Notes" type="note" items={notes} searchText={(n) => `${n.title} ${n.secret ? '' : n.body} ${n.tags.join(' ')} ${n.checklist.map((c) => c.text).join(' ')}`} empty="No notes yet. Type “Note: …” in Add or ask, or tap +." row={(n) => <>
    <div className="flex items-center gap-1.5 font-medium">{n.pinned && <Pin size={13} className="text-glow" aria-label="Pinned" />}{n.secret && <Lock size={13} className="text-neutral-400" aria-label="Private" />}<span className="truncate">{n.title}</span></div>
    {n.body && <div className="mt-0.5 line-clamp-2 text-sm text-neutral-400">{n.body}</div>}
    {(n.checklist.length > 0 || n.attachments.length > 0 || n.tags.length > 0) && <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-neutral-500">
      {n.checklist.length > 0 && <span className="flex items-center gap-1"><ListChecks size={12} />{n.checklist.filter((c) => c.done).length}/{n.checklist.length}</span>}
      {n.attachments.length > 0 && <span className="flex items-center gap-1"><Paperclip size={12} />{n.attachments.length}</span>}
      {n.tags.length > 0 && <span>{n.tags.map((t) => '#' + t).join(' ')}</span>}
    </div>}</>} />
}
const DATE_ICON = { birthday: Cake, anniversary: Heart, expiry: Hourglass } as Record<string, typeof Cake>
export function Dates() {
  const records = useVault((s) => s.records)
  const items = live(records, 'date').sort((a, b) => dateOccurrence(a) - dateOccurrence(b))
  return <SimpleList<ImpDate> title="Important dates" type="date" items={items} empty="Add birthdays, anniversaries and renewals. Ember reminds you before each one." row={(d) => {
    const days = Math.round((dateOccurrence(d) - startOfDay()) / DAY)
    const Icon = DATE_ICON[d.kind] ?? CalendarDays
    return <div className="flex items-center gap-3"><Icon size={16} className="shrink-0 text-neutral-400" /><span className="min-w-0 flex-1 truncate">{d.title}</span>
      <span className={cx('shrink-0 text-sm tabular-nums', days === 0 ? 'font-medium text-glow' : 'text-neutral-400')}>{days === 0 ? 'Today' : days < 0 ? 'Passed' : days === 1 ? 'Tomorrow' : `in ${days} days`}, {shortDate(dateOccurrence(d))}</span></div>
  }} />
}
export function Items() {
  const records = useVault((s) => s.records)
  const items = live(records, 'item').sort((a, b) => a.title.localeCompare(b.title))
  return <SimpleList<Item> title="Where is it?" type="item" sub="Where you kept things" items={items} searchText={(i) => `${i.title} ${i.place} ${i.notes ?? ''}`} empty="Tell Ember where you kept something, like “passport almari ke upar wale drawer mein”."
    row={(i) => <><div className="font-medium">{i.title}</div><div className="flex items-center gap-1.5 text-sm text-neutral-400"><MapPin size={13} className="shrink-0" />{i.place || 'No place saved'}</div></>} />
}
export function Meds() {
  const records = useVault((s) => s.records)
  const meds = live(records, 'med').sort((a, b) => Number(b.active) - Number(a.active))
  const e = useEditor()
  const k = dayKey(new Date())
  return <>
    <Header title="Medicines" sub={meds.some((m) => m.active) ? 'Tap a time when you take a dose' : undefined} right={<AddBtn type="med" open={e.open} />} />
    {meds.length ? <div className="list-group">{meds.map((m: Med) => <Card key={m.id} className={cx(!m.active && 'opacity-50')}>
      <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => e.open(m)}><Pill size={16} className="shrink-0 text-neutral-400" /><span className="font-medium">{m.name}</span>{m.dose && <span className="text-sm text-neutral-400">{m.dose}</span>}</button>
      <div className="mt-2.5 flex flex-wrap gap-2">{m.times.map((t) => { const slot = `${k} ${t}`, taken = !!m.taken[slot]
        return <button type="button" key={t} disabled={taken || !m.active} onClick={() => takeMed(m, slot)} aria-label={taken ? `${t} taken` : `Take ${t} dose`}
          className={cx('flex items-center gap-1 rounded-full border px-3 py-1 text-sm tabular-nums', taken ? 'border-sage/40 bg-sage/15 text-sage' : 'border-neutral-700 hover:border-neutral-500')}>{taken && <Check size={13} />}{t}</button> })}</div>
    </Card>)}</div> : <Empty>No medicines yet. Add one with its times and Ember reminds you for each dose.</Empty>}
    {e.view}
  </>
}

export function Trash() {
  const records = useVault((s) => s.records)
  const { restore, purge } = useVault()
  const items = Object.values(records).filter((r) => r.deletedAt).sort((a, b) => b.deletedAt! - a.deletedAt!)
  return <>
    <Header title="Trash" sub="Items are deleted forever after 30 days" />
    {items.length ? <div className="list-group">{items.map((r) => <Card key={r.id} className="flex items-center gap-2">
      <div className="min-w-0 flex-1"><div className="truncate">{'title' in r ? r.title : r.name}</div><div className="text-sm text-neutral-400">{TYPE_LABEL[r.type]}, {Math.max(0, 30 - Math.floor((Date.now() - r.deletedAt!) / DAY))} days left</div></div>
      <Btn variant="soft" className="px-2" onClick={() => restore(r.id)} aria-label="Restore"><RotateCcw size={16} /></Btn>
      <Btn variant="danger" className="px-2" onClick={() => confirm('Delete forever?') && purge(r.id)} aria-label="Delete forever"><Trash2 size={16} /></Btn>
    </Card>)}</div> : <Empty>Trash is empty.</Empty>}
  </>
}
