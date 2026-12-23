// List screens for every module. Each is small because the Editor does the heavy lifting.
import { For, Match, Show, Switch, createMemo, createSignal, type JSX } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Plus, Check, RotateCcw, Trash2, Eye, EyeOff, Search, ShieldCheck, ChevronRight, Pin, Lock, Paperclip, ListChecks, MapPin, Cake, Heart, Hourglass, CalendarDays, Pill, Repeat, Bell, TriangleAlert } from 'lucide-solid'
import { useVault, live } from '../store/vault'
import type { AnyRecord, Bill, Expense, ImpDate, Item, Med, Note, RecordType, Task, VaultItem } from '../types'
import { blank, Editor, CopyBtn } from '../components/Editor'
import { Btn, Card, Chips, Empty, Header, Input, Section, money, cx, toast, toastErr } from '../components/ui'
import { fmtWhen } from '../lib/parse'
import { completeWithUndo, payBillWithUndo, dateOccurrence, dayKey, takeMed } from '../lib/actions'
import { TYPE_LABEL } from '../types'
import { SecureSpace } from './SecureSpace'
import { passwordIssues, type PasswordIssue } from '../lib/passwordHealth'
import { everyLabel, withWindow } from '../lib/every'
import { expiresIn } from '../lib/expiry'
import { applyRepayment, balances, remaining, type Balance } from '../lib/udhaar'
import { categoryName } from '../lib/blank'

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
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  return { open: (r: AnyRecord) => setEdit(r), view: () => <Editor rec={edit()} onClose={() => setEdit(null)} /> }
}
const AddBtn = (props: { type: RecordType; open: (r: AnyRecord) => void }) =>
  <Btn variant="soft" class="px-3 py-2" onClick={() => props.open(blank(props.type))} aria-label={`Add ${TYPE_LABEL[props.type]}`}><Plus size={18} /></Btn>
const digitsOnly = (el: HTMLInputElement) => { const v = el.value.replace(/\D/g, ''); el.value = v; return v }
const focusSoon = (el: HTMLElement) => queueMicrotask(() => el.focus())

// ---------------- Tasks ----------------
export function Tasks() {
  const records = useVault((s) => s.records)
  const [tab, setTab] = createSignal<'open' | 'nodate' | 'done'>('open')
  const e = useEditor()
  const tasks = createMemo(() => live(records(), 'task'))
  const open = createMemo(() => tasks().filter((t) => !t.done))
  const byDue = (a: Task, b: Task) => (a.due ?? 0) - (b.due ?? 0) || Number(b.priority === 'high') - Number(a.priority === 'high')
  const scheduled = createMemo(() => open().filter((t) => t.due).sort(byDue))
  const groups = createMemo((): [string, Task[]][] => {
    const tomorrow = startOfDay() + DAY, list = scheduled(), now = Date.now()
    return ([
      ['Overdue', list.filter((t) => t.due! < now)],
      ['Today', list.filter((t) => t.due! >= now && t.due! < tomorrow)],
      ['Tomorrow', list.filter((t) => t.due! >= tomorrow && t.due! < tomorrow + DAY)],
      ['Later', list.filter((t) => t.due! >= tomorrow + DAY)],
    ] as [string, Task[]][]).filter(([, l]) => l.length)
  })
  const recurring = createMemo(() => open().filter((t) => t.every))
  const anytime = createMemo(() => open().filter((t) => !t.due && !t.every).sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high') || b.updatedAt - a.updatedAt))
  const done = createMemo(() => tasks().filter((t) => t.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)))
  const rows = (list: Task[]) => <For each={list}>{(t) => <TaskRow t={t} onOpen={() => e.open(t)} />}</For>
  return <>
    <Header title="Tasks" sub={open().length ? `${open().length} open` : undefined} right={<AddBtn type="task" open={e.open} />} />
    <Chips value={tab()} onChange={setTab} options={[{ v: 'open', l: 'Scheduled' }, { v: 'nodate', l: 'Anytime' }, { v: 'done', l: 'Done' }]} />
    <Switch>
      <Match when={tab() === 'open'}>
        <Show when={recurring().length > 0}><Section title="Again and again">{rows(recurring())}</Section></Show>
        <Show when={scheduled().length} fallback={<Show when={!recurring().length}><Empty>Nothing scheduled. Add a task with a time, like “bank tomorrow at 10 am”.</Empty></Show>}>
          <For each={groups()}>{([title, list]) => <Section title={title}>{rows(list)}</Section>}</For>
        </Show>
      </Match>
      <Match when={tab() === 'nodate'}>
        <Show when={anytime().length} fallback={<Empty>No tasks without a date. Tasks you add without a time land here.</Empty>}><Section title="Whenever you get to it">{rows(anytime())}</Section></Show>
      </Match>
      <Match when={tab() === 'done'}>
        <Show when={done().length} fallback={<Empty>Completed tasks show up here.</Empty>}><Section title="Completed">{rows(done().slice(0, 100))}</Section></Show>
      </Match>
    </Switch>
    {e.view()}
  </>
}
function TaskRow(props: { t: Task; onOpen: () => void }) {
  const t = () => props.t
  const overdue = () => !t().done && !!t().due && t().due! < Date.now()
  return <Card class="flex items-center gap-3">
    <button type="button" onClick={() => t().done ? useVault.getState().save({ ...t(), done: false }) : completeWithUndo(t())} aria-label={t().done ? `Mark ${t().title} not done` : `Complete ${t().title}`} class="-m-2 grid size-11 shrink-0 place-items-center">
      <span class={cx('grid size-7 shrink-0 place-items-center rounded-full border-2 transition-colors', t().done ? 'border-sage bg-sage text-neutral-950' : t().priority === 'high' ? 'border-orange-400 text-transparent hover:text-orange-400' : 'border-neutral-600 text-transparent hover:border-sage hover:text-sage')}><Check size={14} /></span></button>
    <button type="button" class="min-w-0 flex-1 text-left" onClick={() => props.onOpen()}>
      <span class={cx('block truncate', t().done && 'text-neutral-500 line-through')}>{t().title}</span>
      <Show when={t().every && !t().done}><span class="flex items-center gap-1.5 text-sm text-neutral-400"><Repeat size={12} aria-hidden="true" />{everyLabel(withWindow(t().every!))}</span></Show>
      <Show when={t().due || t().repeat !== 'none'}><span class={cx('flex items-center gap-1.5 text-sm', overdue() ? 'text-kiln' : 'text-neutral-400')}>
        {t().due ? dueLabel(t().due!) : ''}
        <Show when={t().repeat !== 'none'}><Repeat size={12} aria-hidden="true" />{t().repeat}</Show>
        <Show when={t().remind}><Bell size={12} aria-label="Reminder on" /></Show>
      </span></Show>
    </button>
  </Card>
}

// ---------------- Money ----------------
export function Money() {
  const records = useVault((s) => s.records)
  const [tab, setTab] = createSignal<'month' | 'udhaar' | 'bills'>('month')
  const e = useEditor()
  const exps = createMemo(() => live(records(), 'expense'))
  const now = new Date(), ms = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime()
  const month = createMemo(() => exps().filter((x) => x.at >= ms && (x.kind === 'spent' || x.kind === 'income')).sort((a, b) => b.at - a.at))
  const spent = createMemo(() => month().filter((x) => x.kind === 'spent').reduce((s, x) => s + x.amount, 0))
  const income = createMemo(() => month().filter((x) => x.kind === 'income').reduce((s, x) => s + x.amount, 0))
  // Same number of days into last month, so the comparison is fair mid-month.
  const prevSameDay = Math.min(prevStart + (Date.now() - ms), ms)
  const prevSpent = createMemo(() => exps().filter((x) => x.kind === 'spent' && x.at >= prevStart && x.at < prevSameDay).reduce((s, x) => s + x.amount, 0))
  const cats = createMemo(() => { const c: Record<string, number> = {}; for (const x of month()) if (x.kind === 'spent') c[x.category] = (c[x.category] ?? 0) + x.amount; return Object.entries(c).sort((a, b) => b[1] - a[1]) })
  const udhaar = createMemo(() => exps().filter((x) => x.kind === 'lent' || x.kind === 'borrowed'))
  const lentOpen = createMemo(() => udhaar().filter((x) => x.kind === 'lent').reduce((s, x) => s + remaining(x), 0))
  const borrowedOpen = createMemo(() => udhaar().filter((x) => x.kind === 'borrowed').reduce((s, x) => s + remaining(x), 0))
  const people = createMemo(() => balances(udhaar()))
  const bills = createMemo(() => live(records(), 'bill').sort((a, b) => a.due - b.due))
  const diff = () => spent() - prevSpent()
  const budget = useVault((s) => s.settings.monthlyBudget)
  return <>
    <Header title="Money" right={<AddBtn type={tab() === 'bills' ? 'bill' : 'expense'} open={e.open} />} />
    <Chips value={tab()} onChange={setTab} options={[{ v: 'month', l: 'This month' }, { v: 'udhaar', l: 'Lent & borrowed' }, { v: 'bills', l: 'Bills' }]} />
    <Switch>
      <Match when={tab() === 'month'}>
        <div class="mb-7 mt-5 flex items-end justify-between gap-4 px-1">
          <div class="min-w-0"><p class="text-neutral-400">Spent this month</p><p class="font-display text-[2.6rem] font-bold leading-[1.1] tabular-nums text-neutral-50">{money(spent())}</p>
            <Show when={prevSpent() > 0}><p class={cx('mt-1.5 text-sm', diff() > 0 ? 'text-kiln' : 'text-sage')}>{money(Math.abs(diff()))} {diff() > 0 ? 'more' : 'less'} than last month so far</p></Show></div>
          <Show when={income() > 0}><div class="shrink-0 pb-1 text-right"><p class="text-sm text-neutral-400">Income</p><p class="text-lg font-medium tabular-nums text-sage">{money(income())}</p></div></Show>
        </div>
        <BudgetBar spent={spent()} budget={budget()} />
        <Show when={cats().length > 0}><Section title="By category"><Card class="space-y-3.5"><For each={cats()}>{([c, v]) => <div>
          <div class="flex justify-between text-sm"><span>{categoryName(c)}</span><span class="tabular-nums text-neutral-400">{money(v)}</span></div>
          <div class="mt-1.5 h-1.5 rounded-full bg-neutral-800"><div class="h-1.5 rounded-full bg-neutral-400" style={{ width: `${(v / spent()) * 100}%` }} /></div></div>}</For></Card></Section></Show>
        <Section title="Entries"><Show when={month().length} fallback={<Empty>No entries this month. Type “250 chai” in Add or ask, or turn on bank SMS in Settings.</Empty>}><For each={month()}>{(x) => <ExpRow x={x} onOpen={() => e.open(x)} />}</For></Show></Section>
      </Match>
      <Match when={tab() === 'udhaar'}>
        <Show when={lentOpen() > 0 || borrowedOpen() > 0}><div class="mb-7 mt-5 grid grid-cols-2 gap-4 px-1">
          <div><p class="text-sm text-neutral-400">Others owe you</p><p class="font-display text-[1.75rem] font-bold tabular-nums text-neutral-50">{money(lentOpen())}</p></div>
          <div><p class="text-sm text-neutral-400">You owe</p><p class="font-display text-[1.75rem] font-bold tabular-nums text-neutral-50">{money(borrowedOpen())}</p></div>
        </div></Show>
        <Show when={people().length > 0}><Section title="Who owes whom"><For each={people()}>{(b) => <BalanceRow b={b} />}</For></Section></Show>
        <Section title="All entries"><Show when={udhaar().length} fallback={<Empty>Nothing lent or borrowed. Try “lent Rahul 500”.</Empty>}><For each={[...udhaar()].sort((a, b) => Number(a.settled) - Number(b.settled))}>{(x) => <ExpRow x={x} onOpen={() => e.open(x)} />}</For></Show></Section>
      </Match>
      <Match when={tab() === 'bills'}>
        <Section title="Bills & renewals"><Show when={bills().length} fallback={<Empty>No bills yet. Add rent, recharge or insurance and Ember reminds you before the due date.</Empty>}><For each={bills()}>{(b) => <BillRow b={b} onOpen={() => e.open(b)} />}</For></Show></Section>
      </Match>
    </Switch>
    {e.view()}
  </>
}
function ExpRow(props: { x: Expense; onOpen: () => void }) {
  const x = () => props.x
  const sign = () => x().kind === 'income' ? '+' : x().kind === 'lent' ? '→ ' : x().kind === 'borrowed' ? '← ' : '−'
  const meta = () => {
    const r = x()
    const part = (r.kind === 'lent' || r.kind === 'borrowed') && !r.settled && r.repaid?.length ? `${money(remaining(r))} left` : ''
    return [categoryName(r.category), shortDate(r.at), r.source === 'sms' ? 'from SMS' : r.source === 'mail' ? 'from email' : '', part, r.settled ? 'settled' : ''].filter(Boolean).join(', ')
  }
  return <Card onClick={() => props.onOpen()} class={cx('flex items-center justify-between gap-3', x().settled && 'opacity-50')}>
    <div class="min-w-0"><div class="truncate">{x().title}</div><div class="text-sm text-neutral-400">{meta()}</div></div>
    <div class={cx('shrink-0 font-medium tabular-nums', x().kind === 'income' && 'text-sage')}>{sign()}{money(x().amount)}</div>
  </Card>
}
function BalanceRow(props: { b: Balance }) {
  const [open, setOpen] = createSignal(false)
  const owed = () => props.b.owesYou >= props.b.youOwe
  const total = () => owed() ? props.b.owesYou : props.b.youOwe
  const [value, setValue] = createSignal(String(total()))
  const settle = async (amount: number) => {
    const b = props.b
    const entries = b.entries.filter((x) => x.kind === (owed() ? 'lent' : 'borrowed')).map((x) => useVault.getState().records[x.id] as typeof x)
    try {
      const t = total()
      for (const x of applyRepayment(entries, amount)) await useVault.getState().save(x)
      setOpen(false)
      toast(amount >= t ? `${b.person}: all settled` : `${b.person}: ${money(t - amount)} left`)
    } catch (e) { toastErr(e) }
  }
  return <Card>
    <div class="flex items-center gap-3">
      <div class="min-w-0 flex-1"><div class="truncate font-medium">{props.b.person}</div>
        <div class="text-sm text-neutral-400">{owed() ? `Owes you ${money(props.b.owesYou)}` : `You owe ${money(props.b.youOwe)}`}{props.b.owesYou && props.b.youOwe ? `, and you owe ${money(owed() ? props.b.youOwe : props.b.owesYou)}` : ''}</div></div>
      <Show when={!open()}><Btn variant="soft" class="shrink-0 px-3 py-1.5" onClick={() => { setValue(String(total())); setOpen(true) }}>{owed() ? 'Got money back' : 'Paid back'}</Btn></Show>
    </div>
    <Show when={open()}><form class="mt-3 flex gap-2" onSubmit={(ev) => { ev.preventDefault(); const n = Math.min(Number(value()), total()); if (n > 0) void settle(n) }}>
      <Input ref={focusSoon} aria-label={`Amount for ${props.b.person}`} inputMode="numeric" value={value()} onInput={(ev) => setValue(digitsOnly(ev.currentTarget))} />
      <Btn type="submit">Save</Btn><Btn type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Btn>
    </form></Show>
  </Card>
}
function BillRow(props: { b: Bill; onOpen: () => void }) {
  const b = () => props.b
  const soon = () => b().due - Date.now() < 3 * DAY
  const paid = () => b().remindDaysBefore < 0
  return <Card class="flex items-center gap-3">
    <button type="button" class="min-w-0 flex-1 text-left" onClick={() => props.onOpen()}><span class="block truncate">{b().title}<Show when={b().amount}><span class="text-neutral-400">, {money(b().amount!)}</span></Show></span>
      <span class={cx('block text-sm', !paid() && soon() ? 'text-glow' : 'text-neutral-400')}>{paid() ? 'Paid' : `Due ${fmtWhen(b().due)}`}{b().repeat !== 'none' ? `, ${b().repeat}` : ''}</span></button>
    <Show when={!paid()}><Btn variant="soft" class="px-3 py-1.5" onClick={() => payBillWithUndo(b())}>Paid</Btn></Show>
  </Card>
}

function BudgetBar(props: { spent: number; budget?: number }) {
  const [editing, setEditing] = createSignal(false)
  const [value, setValue] = createSignal(props.budget ? String(props.budget) : '')
  const save = async () => {
    const n = Math.round(Number(value()))
    await useVault.getState().updateSettings({ monthlyBudget: n > 0 ? n : undefined })
    setEditing(false)
    toast(n > 0 ? `Monthly budget set to ${money(n)}` : 'Budget removed')
  }
  const day = new Date().getDate(), days = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate()
  const used = () => props.spent / (props.budget || 1)
  const left = () => (props.budget ?? 0) - props.spent
  return <Show when={!editing()} fallback={<form class="mb-7 flex gap-2" onSubmit={(ev) => { ev.preventDefault(); void save() }}>
    <Input ref={focusSoon} aria-label="Monthly budget in rupees" inputMode="numeric" value={value()} onInput={(ev) => setValue(digitsOnly(ev.currentTarget))} placeholder="Monthly budget, e.g. 20000" />
    <Btn type="submit">Save</Btn><Btn type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Btn>
  </form>}>
    <Show when={props.budget} fallback={<button type="button" onClick={() => setEditing(true)} class="-mt-3 mb-5 min-h-10 px-1 text-sm text-neutral-300 underline underline-offset-4 hover:text-neutral-200 hover:underline">Set a monthly budget</button>}>{(budget) => <div class="mb-7 px-1">
      <div class="flex items-baseline justify-between text-sm"><span class={cx(left() < 0 ? 'text-kiln' : 'text-neutral-300')}>{left() < 0 ? `${money(-left())} over budget` : `${money(left())} left of ${money(budget())}`}</span>
        <button type="button" onClick={() => { setValue(String(budget())); setEditing(true) }} class="text-neutral-500 hover:text-neutral-300">Edit</button></div>
      <div class="relative mt-1.5 h-2 rounded-full bg-neutral-800" role="meter" aria-label="Budget used" aria-valuemin={0} aria-valuemax={budget()} aria-valuenow={props.spent}>
        <div class={cx('h-2 rounded-full', used() > 1 ? 'bg-kiln' : used() > day / days ? 'bg-orange-400' : 'bg-sage')} style={{ width: `${Math.min(used(), 1) * 100}%` }} />
        <div class="absolute top-[-3px] h-3.5 w-0.5 rounded bg-neutral-400" style={{ left: `${(day / days) * 100}%` }} title="Where you'd be at an even pace" />
      </div>
      <Show when={left() > 0}><p class="mt-1.5 text-xs text-neutral-500">About {money(Math.floor(left() / (days - day + 1)))} a day for the rest of the month</p></Show>
    </div>}</Show>
  </Show>
}

// ---------------- Vault ----------------
export function Vault() {
  const records = useVault((s) => s.records)
  const [q, setQ] = createSignal('')
  const [secureSpace, setSecureSpace] = createSignal(false)
  const [attention, setAttention] = createSignal(false)
  const e = useEditor()
  const all = createMemo(() => live(records(), 'vault'))
  const issues = createMemo(() => passwordIssues(all()))
  const items = createMemo(() => all().filter((v) => !v.secureSpace && (!attention() || issues().has(v.id)) && (!q() || `${v.title} ${v.username ?? ''} ${v.url ?? ''}`.toLowerCase().includes(q().toLowerCase()))).sort((a, b) => a.title.localeCompare(b.title)))
  const reused = () => [...issues().values()].filter((i) => i.includes('reused')).length
  const weak = () => [...issues().values()].filter((i) => i.includes('weak')).length
  return <>
    <Header title="Vault" sub="Passwords, IDs and documents. Never given to the AI." right={<AddBtn type="vault" open={e.open} />} />
    <button type="button" aria-label="Secure Space" onClick={() => setSecureSpace(true)} class="mb-5 flex w-full items-center gap-3.5 px-1 py-2 text-left">
      <span class="grid size-10 shrink-0 place-items-center rounded-xl bg-sage/15 text-sage"><ShieldCheck size={20} /></span>
      <span class="min-w-0 flex-1"><span class="block font-medium">Secure Space</span><span class="block text-sm text-neutral-400">Keys and secrets behind a second passphrase</span></span>
      <ChevronRight size={17} class="text-neutral-600" />
    </button>
    <Show when={issues().size > 0}><div class="mb-6 flex items-center gap-3.5 rounded-2xl border border-orange-400/30 bg-orange-400/10 p-4">
      <TriangleAlert size={20} class="shrink-0 text-orange-300" />
      <p class="min-w-0 flex-1 text-sm"><span class="block font-medium text-neutral-100">{issues().size} password{issues().size > 1 ? 's' : ''} need{issues().size > 1 ? '' : 's'} changing</span>
        <span class="text-neutral-400">{[reused() && `${reused()} reused`, weak() && `${weak()} weak`].filter(Boolean).join(', ')}. Checked on this device only.</span></p>
      <Btn variant="soft" class="shrink-0 px-3 py-1.5" aria-pressed={attention()} onClick={() => setAttention(!attention())}>{attention() ? 'Show all' : 'Show them'}</Btn>
    </div></Show>
    <div class="relative mb-5"><Search size={17} class="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label="Search vault" value={q()} onInput={(ev) => setQ(ev.currentTarget.value)} placeholder="Search vault" class="pl-10" /></div>
    <Show when={items().length} fallback={<Empty>{q() ? `Nothing matches “${q()}”.` : 'Your vault is empty. Tap + to save a password, ID number or document.'}</Empty>}>
      <Section title={q() ? `${items().length} found` : 'Saved items'}><For each={items()}>{(v) => <VaultRow v={v} issues={issues().get(v.id)} onOpen={() => e.open(v)} />}</For></Section>
    </Show>
    {e.view()}
    <Show when={secureSpace()}><SecureSpace onClose={() => setSecureSpace(false)} /></Show>
  </>
}
function VaultRow(props: { v: VaultItem; onOpen: () => void; issues?: PasswordIssue[] }) {
  const [show, setShow] = createSignal(false)
  const v = () => props.v
  const secret = () => v().password || v().number
  return <Card>
    <div class="flex items-center gap-2">
      <button type="button" class="min-w-0 flex-1 text-left" onClick={() => props.onOpen()}><span class="block truncate">{v().title}</span>
        <span class="block text-sm text-neutral-400">{v().username || v().kind}{v().attachments.length ? `, ${v().attachments.length} file${v().attachments.length > 1 ? 's' : ''}` : ''}<Show when={props.issues}><span class="text-orange-300">{`, ${props.issues!.join(' and ')} password`}</span></Show><Show when={v().expires}><span class={v().expires! - Date.now() < (v().expiryNoticeDays ?? 30) * DAY ? 'text-orange-300' : ''}>{`, ${expiresIn(v().expires!)}`}</span></Show></span></button>
      <Show when={secret()}><Btn variant="ghost" class="px-2" aria-label={show() ? 'Hide' : 'Show'} onClick={() => setShow(!show())}>{show() ? <EyeOff size={16} /> : <Eye size={16} />}</Btn><CopyBtn text={secret()} /></Show>
    </div>
    <Show when={show()}><div class="mt-2 break-all rounded-lg bg-neutral-950 p-2.5 font-mono text-sm">{secret()}</div></Show>
  </Card>
}

// ---------------- Generic simple lists ----------------
function SimpleList<T extends AnyRecord>(props: { title: string; type: RecordType; sub?: string; items: T[]; row: (r: T) => JSX.Element; empty: string; searchText?: (r: T) => string }) {
  const e = useEditor()
  const [q, setQ] = createSignal('')
  const shown = createMemo(() => {
    const words = q().toLowerCase().split(/\s+/).filter(Boolean)
    const text = props.searchText
    return text && words.length ? props.items.filter((r) => { const t = text(r).toLowerCase(); return words.every((w) => t.includes(w)) }) : props.items
  })
  return <>
    <Header title={props.title} sub={props.sub} right={<AddBtn type={props.type} open={e.open} />} />
    <Show when={props.searchText && props.items.length > 3}><div class="relative mb-5"><Search size={17} class="pointer-events-none absolute left-3.5 top-3.5 text-neutral-500" /><Input aria-label={`Search ${props.title}`} value={q()} onInput={(ev) => setQ(ev.currentTarget.value)} placeholder={`Search ${props.title.toLowerCase()}`} class="pl-10" /></div></Show>
    <Show when={shown().length} fallback={<Empty>{props.items.length ? `Nothing matches “${q().trim()}”.` : props.empty}</Empty>}>
      <div class="list-group"><For each={shown()}>{(r) => <Card onClick={() => e.open(r)}>{props.row(r)}</Card>}</For></div>
    </Show>
    {e.view()}
  </>
}

export function Notes() {
  const records = useVault((s) => s.records)
  const notes = createMemo(() => live(records(), 'note').sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt))
  return <SimpleList<Note> title="Notes" type="note" items={notes()} searchText={(n) => `${n.title} ${n.secret ? '' : n.body} ${n.tags.join(' ')} ${n.checklist.map((c) => c.text).join(' ')}`} empty="No notes yet. Type “Note: …” in Add or ask, or tap +." row={(n) => <>
    <div class="flex items-center gap-1.5 font-medium"><Show when={n.pinned}><Pin size={13} class="text-glow" aria-label="Pinned" /></Show><Show when={n.secret}><Lock size={13} class="text-neutral-400" aria-label="Private" /></Show><span class="truncate">{n.title}</span></div>
    <Show when={n.body}><div class="mt-0.5 line-clamp-2 text-sm text-neutral-400">{n.body}</div></Show>
    <Show when={n.checklist.length > 0 || n.attachments.length > 0 || n.tags.length > 0}><div class="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-neutral-500">
      <Show when={n.checklist.length > 0}><span class="flex items-center gap-1"><ListChecks size={12} />{n.checklist.filter((c) => c.done).length}/{n.checklist.length}</span></Show>
      <Show when={n.attachments.length > 0}><span class="flex items-center gap-1"><Paperclip size={12} />{n.attachments.length}</span></Show>
      <Show when={n.tags.length > 0}><span>{n.tags.map((t) => '#' + t).join(' ')}</span></Show>
    </div></Show></>} />
}
const DATE_ICON = { birthday: Cake, anniversary: Heart, expiry: Hourglass } as Record<string, typeof Cake>
export function Dates() {
  const records = useVault((s) => s.records)
  const items = createMemo(() => live(records(), 'date').sort((a, b) => dateOccurrence(a) - dateOccurrence(b)))
  return <SimpleList<ImpDate> title="Important dates" type="date" items={items()} empty="Add birthdays, anniversaries and renewals. Ember reminds you before each one." row={(d) => {
    const days = Math.round((dateOccurrence(d) - startOfDay()) / DAY)
    return <div class="flex items-center gap-3"><Dynamic component={DATE_ICON[d.kind] ?? CalendarDays} size={16} class="shrink-0 text-neutral-400" /><span class="min-w-0 flex-1 truncate">{d.title}</span>
      <span class={cx('shrink-0 text-sm tabular-nums', days === 0 ? 'font-medium text-glow' : 'text-neutral-400')}>{days === 0 ? 'Today' : days < 0 ? 'Passed' : days === 1 ? 'Tomorrow' : `in ${days} days`}, {shortDate(dateOccurrence(d))}</span></div>
  }} />
}
export function Items() {
  const records = useVault((s) => s.records)
  const items = createMemo(() => live(records(), 'item').sort((a, b) => a.title.localeCompare(b.title)))
  return <SimpleList<Item> title="Where is it?" type="item" sub="Where you kept things" items={items()} searchText={(i) => `${i.title} ${i.place} ${i.notes ?? ''}`} empty="Tell Ember where you kept something, like “passport is in the top drawer”."
    row={(i) => <><div class="font-medium">{i.title}</div><div class="flex items-center gap-1.5 text-sm text-neutral-400"><MapPin size={13} class="shrink-0" />{i.place || 'No place saved'}</div></>} />
}
export function Meds() {
  const records = useVault((s) => s.records)
  const meds = createMemo(() => live(records(), 'med').sort((a, b) => Number(b.active) - Number(a.active)))
  const e = useEditor()
  const k = dayKey(new Date())
  return <>
    <Header title="Medicines" sub={meds().some((m) => m.active) ? 'Tap a time when you take a dose' : undefined} right={<AddBtn type="med" open={e.open} />} />
    <Show when={meds().length} fallback={<Empty>No medicines yet. Add one with its times and Ember reminds you for each dose.</Empty>}>
      <div class="list-group"><For each={meds()}>{(m: Med) => <Card class={cx(!m.active && 'opacity-50')}>
        <button type="button" class="flex w-full items-center gap-2 text-left" onClick={() => e.open(m)}><Pill size={16} class="shrink-0 text-neutral-400" /><span class="font-medium">{m.name}</span><Show when={m.dose}><span class="text-sm text-neutral-400">{m.dose}</span></Show></button>
        <div class="mt-2.5 flex flex-wrap gap-2"><For each={m.times}>{(t) => { const slot = `${k} ${t}`, taken = !!m.taken[slot]
          return <button type="button" disabled={taken || !m.active} onClick={() => takeMed(m, slot)} aria-label={taken ? `${t} taken` : `Take ${t} dose`}
            class={cx('flex min-h-10 items-center gap-1 rounded-full border px-4 text-sm tabular-nums', taken ? 'border-sage/40 bg-sage/15 text-sage' : 'border-neutral-700 hover:border-neutral-500')}><Show when={taken}><Check size={13} /></Show>{t}</button> }}</For></div>
      </Card>}</For></div>
    </Show>
    {e.view()}
  </>
}

export function Trash() {
  const records = useVault((s) => s.records)
  const items = createMemo(() => Object.values(records()).filter((r) => r.deletedAt).sort((a, b) => b.deletedAt! - a.deletedAt!))
  return <>
    <Header title="Trash" sub="Items are deleted forever after 30 days" />
    <Show when={items().length} fallback={<Empty>Trash is empty.</Empty>}><div class="list-group"><For each={items()}>{(r) => <Card class="flex items-center gap-2">
      <div class="min-w-0 flex-1"><div class="truncate">{'title' in r ? r.title : r.name}</div><div class="text-sm text-neutral-400">{TYPE_LABEL[r.type]}, {Math.max(0, 30 - Math.floor((Date.now() - r.deletedAt!) / DAY))} days left</div></div>
      <Btn variant="soft" class="px-2" onClick={() => useVault.getState().restore(r.id)} aria-label="Restore"><RotateCcw size={16} /></Btn>
      <Btn variant="danger" class="px-2" onClick={() => { if (confirm('Delete forever?')) void useVault.getState().purge(r.id) }} aria-label="Delete forever"><Trash2 size={16} /></Btn>
    </Card>}</For></div></Show>
  </>
}
