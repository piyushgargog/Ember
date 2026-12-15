import { copySecret } from '../lib/clipboard'
import { For, Index, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from 'solid-js'
import { Copy, Eye, EyeOff, Paperclip, Mic, Square, Trash2, Wand2, Plus, X } from 'lucide-solid'
import type { AnyRecord, Attachment, CheckItem, RecordType } from '../types'
import { TYPE_LABEL } from '../types'
import { useVault, newId, saveFile, loadFile } from '../store/vault'
import { generatePassword } from '../crypto/core'
import { saveOrShare } from '../lib/files'
import { offerUndo } from '../lib/actions'
import { DAY_WINDOW, type Every } from '../lib/every'
import { Btn, Input, Label, Sheet, Toggle, toast, toastErr, toLocalDate, toLocalInput, cx } from './ui'

type Kind = 'text' | 'textarea' | 'number' | 'datetime' | 'date' | 'select' | 'toggle' | 'times' | 'password' | 'checklist' | 'tags' | 'attachments' | 'secretText' | 'every'
interface Field { k: string; l: string; kind: Kind; opts?: { v: string; l: string }[]; ph?: string }

const REPEAT = [{ v: 'none', l: 'Once' }, { v: 'daily', l: 'Daily' }, { v: 'weekly', l: 'Weekly' }, { v: 'monthly', l: 'Monthly' }, { v: 'yearly', l: 'Yearly' }]
export const CATEGORIES = ['Food', 'Groceries', 'Travel', 'Bills', 'Shopping', 'Health', 'Fun', 'Udhaar', 'Income', 'Other']

const FIELDS: Record<RecordType, Field[]> = {
  task: [
    { k: 'title', l: 'Title', kind: 'text', ph: 'What needs doing?' }, { k: 'due', l: 'When', kind: 'datetime' },
    { k: 'remind', l: 'Remind me', kind: 'toggle' }, { k: 'repeat', l: 'Repeat', kind: 'select', opts: REPEAT },
    { k: 'every', l: 'Remind again and again', kind: 'every' },
    { k: 'priority', l: 'Priority', kind: 'select', opts: [{ v: 'low', l: 'Low' }, { v: 'normal', l: 'Normal' }, { v: 'high', l: 'High' }] },
    { k: 'notes', l: 'Notes', kind: 'textarea' }, { k: 'shareWithCalendar', l: 'Share title and time with Google Calendar', kind: 'toggle' },
  ],
  note: [
    { k: 'title', l: 'Title', kind: 'text' }, { k: 'body', l: 'Note', kind: 'textarea' }, { k: 'checklist', l: 'Checklist', kind: 'checklist' },
    { k: 'tags', l: 'Tags', kind: 'tags', ph: 'comma separated' }, { k: 'attachments', l: 'Photos, files & voice', kind: 'attachments' },
    { k: 'pinned', l: 'Pin to Today', kind: 'toggle' }, { k: 'secret', l: 'Secret (never shown to AI)', kind: 'toggle' },
  ],
  bill: [
    { k: 'title', l: 'Bill', kind: 'text', ph: 'Bijli, Jio recharge, Rent…' }, { k: 'amount', l: 'Amount (₹)', kind: 'number' },
    { k: 'due', l: 'Next due', kind: 'datetime' }, { k: 'repeat', l: 'Repeat', kind: 'select', opts: REPEAT },
    { k: 'remindDaysBefore', l: 'Remind days before', kind: 'number' }, { k: 'notes', l: 'Notes (account no, how to pay)', kind: 'textarea' },
    { k: 'shareWithCalendar', l: 'Share title and time with Google Calendar', kind: 'toggle' },
  ],
  date: [
    { k: 'title', l: 'Title', kind: 'text', ph: "Maa's birthday, Bike insurance…" }, { k: 'date', l: 'Date', kind: 'date' },
    { k: 'kind', l: 'Type', kind: 'select', opts: [{ v: 'birthday', l: 'Birthday' }, { v: 'anniversary', l: 'Anniversary' }, { v: 'expiry', l: 'Expiry / renewal' }, { v: 'other', l: 'Other' }] },
    { k: 'yearly', l: 'Every year', kind: 'toggle' }, { k: 'remindDaysBefore', l: 'Remind days before', kind: 'number' },
    { k: 'notes', l: 'Notes / gift ideas', kind: 'textarea' }, { k: 'shareWithCalendar', l: 'Share title and time with Google Calendar', kind: 'toggle' },
  ],
  vault: [
    { k: 'title', l: 'Name', kind: 'text', ph: 'Gmail, SBI netbanking, Aadhaar…' },
    { k: 'kind', l: 'Type', kind: 'select', opts: [{ v: 'login', l: 'Login / password' }, { v: 'id', l: 'ID number' }, { v: 'document', l: 'Document' }, { v: 'other', l: 'Other' }] },
    { k: 'username', l: 'Username / email', kind: 'text' }, { k: 'password', l: 'Password', kind: 'password' },
    { k: 'url', l: 'Website / app', kind: 'text' }, { k: 'number', l: 'ID / account number', kind: 'secretText' },
    { k: 'expires', l: 'Expires on (passport, licence, insurance)', kind: 'date' }, { k: 'expiryNoticeDays', l: 'Remind this many days before (default 30)', kind: 'number' },
    { k: 'notes', l: 'Notes', kind: 'textarea' }, { k: 'attachments', l: 'Document photos / PDFs', kind: 'attachments' },
  ],
  item: [
    { k: 'title', l: 'What', kind: 'text', ph: 'Passport, spare keys…' }, { k: 'place', l: 'Where is it kept', kind: 'text', ph: 'Top drawer of the wardrobe' },
    { k: 'notes', l: 'Notes', kind: 'textarea' }, { k: 'attachments', l: 'Photo of the place', kind: 'attachments' },
  ],
  expense: [
    { k: 'title', l: 'What', kind: 'text' }, { k: 'amount', l: 'Amount (₹)', kind: 'number' },
    { k: 'kind', l: 'Type', kind: 'select', opts: [{ v: 'spent', l: 'Spent' }, { v: 'income', l: 'Income' }, { v: 'lent', l: 'Lent' }, { v: 'borrowed', l: 'Borrowed' }] },
    { k: 'category', l: 'Category', kind: 'select', opts: CATEGORIES.map((c) => ({ v: c, l: c })) }, { k: 'at', l: 'When', kind: 'datetime' },
    { k: 'person', l: 'Person (lent/borrowed)', kind: 'text' }, { k: 'dueBy', l: 'Return by', kind: 'datetime' }, { k: 'settled', l: 'Settled / returned', kind: 'toggle' },
  ],
  med: [
    { k: 'name', l: 'Medicine', kind: 'text' }, { k: 'dose', l: 'Dose', kind: 'text', ph: '1 tablet after food' },
    { k: 'times', l: 'Times (daily)', kind: 'times', ph: '09:00, 21:00' }, { k: 'active', l: 'Active', kind: 'toggle' }, { k: 'notes', l: 'Notes / doctor', kind: 'textarea' },
  ],
}

export function blank(type: RecordType, fields: Record<string, unknown> = {}): AnyRecord {
  const now = Date.now()
  const base = { id: newId(), createdAt: now, updatedAt: now }
  const d: Record<RecordType, object> = {
    task: { title: '', remind: true, repeat: 'none', priority: 'normal', done: false },
    note: { title: '', body: '', checklist: [], tags: [], attachments: [] },
    bill: { title: '', due: now + 864e5, repeat: 'monthly', remindDaysBefore: 1, history: [] },
    date: { title: '', date: now, kind: 'birthday', yearly: true, remindDaysBefore: 1 },
    vault: { title: '', kind: 'login', attachments: [], secret: true },
    item: { title: '', place: '', attachments: [] },
    expense: { title: '', amount: undefined, kind: 'spent', category: 'Other', at: now, source: 'manual' },
    med: { name: '', times: ['09:00'], active: true, taken: {} },
  }
  return { ...base, type, ...d[type], ...fields } as AnyRecord
}

/** Edit sheet for one record; nothing is shown while rec is null. A new rec starts a fresh draft. */
export function Editor(props: { rec: AnyRecord | null; onClose: () => void; expectedUpdatedAt?: number }) {
  return <Show when={props.rec} keyed>{(rec) => <EditorSheet rec={rec} onClose={() => props.onClose()} expectedUpdatedAt={props.expectedUpdatedAt} />}</Show>
}

function EditorSheet(props: { rec: AnyRecord; onClose: () => void; expectedUpdatedAt?: number }) {
  const [draft, setDraft] = createSignal<AnyRecord>(props.rec)
  const r = () => draft() as unknown as Record<string, unknown>
  const set = (k: string, v: unknown) => setDraft((d) => ({ ...d, [k]: v } as AnyRecord))
  const isNew = !useVault.getState().records[props.rec.id]
  const doSave = async () => {
    const d = draft(), fields = r()
    const name = (fields.title ?? fields.name) as string
    if (!name?.trim()) return toast('Add a name or title', true)
    if ((d.type === 'expense' || d.type === 'bill') && fields.amount !== undefined && !(Number(fields.amount) > 0)) return toast('Amount must be more than 0', true)
    if (d.type === 'expense' && !(Number(fields.amount) > 0)) return toast('Add an amount', true)
    try { await useVault.getState().save(d, { expectedUpdatedAt: props.expectedUpdatedAt }); toast('Saved'); props.onClose() } catch (e) { toastErr(e) }
  }
  return <Sheet open onClose={() => props.onClose()} title={`${isNew ? 'New' : 'Edit'} ${TYPE_LABEL[props.rec.type].toLowerCase()}`}>
    <For each={FIELDS[props.rec.type]}>{(f) => <FieldView f={f} value={r()[f.k]} set={(v) => set(f.k, v)} />}</For>
    <div class="mt-5 flex gap-2">
      <Btn class="flex-1" onClick={doSave}>Save</Btn>
      <Show when={!isNew}><Btn variant="danger" aria-label="Move to Trash" onClick={async () => {
        try {
          const d = draft()
          const before = useVault.getState().records[d.id]
          if (props.expectedUpdatedAt === undefined) await useVault.getState().trash(d.id)
          else await useVault.getState().save({ ...d, deletedAt: Date.now() }, { expectedUpdatedAt: props.expectedUpdatedAt })
          if (before) offerUndo('Moved to Trash', before); else toast('Moved to Trash')
          props.onClose()
        } catch (e) { toastErr(e) }
      }}><Trash2 size={16} /></Btn></Show>
    </div>
  </Sheet>
}

const textarea = 'w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none focus:border-orange-500'
const selectClass = 'w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5'

function FieldView(props: { f: Field; value: unknown; set: (v: unknown) => void }): JSX.Element {
  const [show, setShow] = createSignal(false)
  const f = props.f
  const text = () => (props.value as string) ?? ''
  const eye = () => show() ? <EyeOff size={16} /> : <Eye size={16} />
  switch (f.kind) {
    case 'text': return <><Label>{f.l}</Label><Input value={text()} placeholder={f.ph} onInput={(e) => props.set(e.currentTarget.value)} /></>
    case 'secretText': return <><Label>{f.l}</Label><div class="flex gap-2"><Input type={show() ? 'text' : 'password'} value={text()} onInput={(e) => props.set(e.currentTarget.value)} autocomplete="off" />
      <Btn variant="soft" onClick={() => setShow(!show())}>{eye()}</Btn><CopyBtn text={props.value as string} /></div></>
    case 'textarea': return <><Label>{f.l}</Label><textarea rows={3} value={text()} onInput={(e) => props.set(e.currentTarget.value)} class={textarea} /></>
    case 'every': return <EveryField label={f.l} value={props.value as Every | undefined} set={props.set} />
    case 'number': return <><Label>{f.l}</Label><NumberInput value={props.value as number | undefined} set={props.set} /></>
    case 'datetime': return <><Label>{f.l}</Label><Input type="datetime-local" value={toLocalInput(props.value as number)} onChange={(e) => props.set(e.currentTarget.value ? new Date(e.currentTarget.value).getTime() : undefined)} /></>
    case 'date': return <><Label>{f.l}</Label><Input type="date" value={toLocalDate(props.value as number)} onChange={(e) => props.set(e.currentTarget.value ? new Date(e.currentTarget.value + 'T00:00').getTime() : undefined)} /></>
    case 'select': return <><Label>{f.l}</Label><select value={text()} onChange={(e) => props.set(e.currentTarget.value)} class={selectClass}><For each={f.opts!}>{(o) => <option value={o.v} selected={o.v === text()}>{o.l}</option>}</For></select></>
    case 'toggle': return <div class="mt-2"><Toggle on={!!props.value} onChange={props.set} label={f.l} /></div>
    case 'times': return <><Label hint="24h, comma separated">{f.l}</Label><Input value={((props.value as string[]) ?? []).join(', ')} placeholder={f.ph}
      onBlur={(e) => props.set(e.currentTarget.value.split(/[,\s]+/).map((t) => t.trim()).filter((t) => /^\d{1,2}:\d{2}$/.test(t)).map((t) => t.padStart(5, '0')).sort())} /></>
    case 'password': return <><Label>{f.l}</Label><div class="flex gap-2"><Input type={show() ? 'text' : 'password'} value={text()} onInput={(e) => props.set(e.currentTarget.value)} autocomplete="new-password" />
      <Btn variant="soft" onClick={() => setShow(!show())} aria-label="Show">{eye()}</Btn>
      <Btn variant="soft" onClick={() => { props.set(generatePassword()); setShow(true) }} aria-label="Generate"><Wand2 size={16} /></Btn><CopyBtn text={props.value as string} /></div></>
    case 'tags': return <><Label>{f.l}</Label><Input value={((props.value as string[]) ?? []).join(', ')} placeholder={f.ph} onBlur={(e) => props.set(e.currentTarget.value.split(',').map((t) => t.trim()).filter(Boolean))} /></>
    case 'checklist': return <Checklist items={(props.value as CheckItem[]) ?? []} set={props.set} label={f.l} />
    case 'attachments': return <Attachments list={(props.value as Attachment[]) ?? []} set={props.set} label={f.l} />
  }
}

// Keeps what the user typed ("12.", "0.5") while storing a clean number; ignores letters.
function NumberInput(props: { value: number | undefined; set: (v: unknown) => void }) {
  const start = props.value
  const [txt, setTxt] = createSignal(start === undefined || start === null || Number.isNaN(start) ? '' : String(start))
  return <Input inputMode="decimal" value={txt()} onInput={(e) => {
    const t = e.currentTarget.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1')
    e.currentTarget.value = t
    setTxt(t); props.set(t === '' || t === '.' ? undefined : Number(t))
  }} />
}

export function CopyBtn(props: { text?: string }) {
  return <Btn variant="soft" aria-label="Copy" onClick={async () => {
    if (!props.text) return
    await copySecret(props.text); toast('Copied — clears in 30s')
  }}><Copy size={16} /></Btn>
}

function Checklist(props: { items: CheckItem[]; set: (v: unknown) => void; label: string }) {
  const [t, setT] = createSignal('')
  const add = () => { if (t().trim()) { props.set([...props.items, { id: newId(), text: t().trim(), done: false }]); setT('') } }
  return <><Label>{props.label}</Label>
    <div class="space-y-1"><For each={props.items}>{(c) => <div class="flex items-center gap-2">
      <input type="checkbox" checked={c.done} onChange={() => props.set(props.items.map((x) => x.id === c.id ? { ...x, done: !x.done } : x))} class="h-5 w-5 accent-orange-400" />
      <span class={cx('flex-1 text-sm', c.done && 'text-neutral-500 line-through')}>{c.text}</span>
      <button onClick={() => props.set(props.items.filter((x) => x.id !== c.id))} class="p-1 text-neutral-500"><X size={14} /></button></div>}</For></div>
    <div class="mt-1 flex gap-2"><Input value={t()} onInput={(e) => setT(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') add() }} placeholder="Add item" /><Btn variant="soft" onClick={add}><Plus size={16} /></Btn></div></>
}

function Attachments(props: { list: Attachment[]; set: (v: unknown) => void; label: string }) {
  let fileInput: HTMLInputElement | undefined
  const [rec, setRec] = createSignal<MediaRecorder | null>(null)
  const add = async (files: FileList | Blob[]) => {
    const out = [...props.list]
    for (const f of Array.from(files)) out.push(await saveFile(f))
    props.set(out)
  }
  const startVoice = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mr = new MediaRecorder(stream); const chunks: Blob[] = []
      mr.ondataavailable = (e) => chunks.push(e.data)
      mr.onstop = async () => { stream.getTracks().forEach((t) => t.stop()); const b = new File(chunks, `voice-${new Date().toISOString().slice(0, 16)}.webm`, { type: mr.mimeType || 'audio/webm' }); await add([b]); setRec(null) }
      mr.start(); setRec(mr)
    } catch (e) { toastErr(e) }
  }
  return <><Label>{props.label}</Label>
    <div class="space-y-2"><For each={props.list}>{(a) => <AttachmentView a={a} onRemove={() => props.set(props.list.filter((x) => x.id !== a.id))} />}</For></div>
    <div class="mt-2 flex gap-2">
      <Btn variant="soft" onClick={() => fileInput?.click()}><Paperclip size={16} class="mr-1 inline" />Add file / photo</Btn>
      <Show when={rec()} fallback={<Btn variant="soft" onClick={startVoice}><Mic size={16} class="mr-1 inline" />Voice note</Btn>}>{(r) => <Btn variant="danger" onClick={() => r().stop()}><Square size={16} class="mr-1 inline" />Stop</Btn>}</Show>
      <input ref={fileInput} type="file" multiple accept="image/*,application/pdf,audio/*" hidden onChange={(e) => { if (e.currentTarget.files) void add(e.currentTarget.files) }} />
    </div></>
}

function AttachmentView(props: { a: Attachment; onRemove: () => void }) {
  const [url, setUrl] = createSignal<string>()
  onMount(() => {
    let u: string | undefined, alive = true
    loadFile(props.a.id, props.a.mime).then((b) => { if (b && alive) { u = URL.createObjectURL(b); setUrl(u) } })
    onCleanup(() => { alive = false; if (u) URL.revokeObjectURL(u) })
  })
  const mime = props.a.mime
  return <div class="flex items-center gap-2 rounded-xl bg-neutral-900 p-2">
    <div class="flex-1 overflow-hidden">
      <Show when={url()}>{(src) => mime.startsWith('image/') ? <img src={src()} class="max-h-48 rounded-lg" alt={props.a.name} />
        : mime.startsWith('audio/') ? <audio src={src()} controls class="w-full" />
        : <button onClick={async () => { const b = await loadFile(props.a.id, mime); if (b) saveOrShare(b, props.a.name).catch(toastErr) }} class="text-left text-sm text-orange-400 underline">{props.a.name}</button>}</Show>
    </div>
    <button onClick={() => props.onRemove()} class="p-1 text-neutral-500"><X size={16} /></button>
  </div>
}

const EVERY_OPTIONS = [{ v: 0, l: 'Off' }, { v: 15, l: 'Every 15 min' }, { v: 30, l: 'Every 30 min' }, { v: 60, l: 'Every hour' }, { v: 120, l: 'Every 2 hours' }, { v: 180, l: 'Every 3 hours' }, { v: 240, l: 'Every 4 hours' }]
function EveryField(props: { label: string; value?: Every; set: (v: unknown) => void }) {
  // The time boxes show 8:00–22:00 when no hours were chosen; save exactly what is shown.
  createEffect(() => { const v = props.value; if (v && (!v.from || !v.to)) props.set({ ...v, ...DAY_WINDOW }) })
  const allDay = () => props.value?.from === '00:00' && props.value?.to === '24:00'
  const minutes = () => props.value?.minutes ?? 0
  const select = 'w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none focus:border-orange-500'
  return <><Label hint="Rings once each time, until you mark it done">{props.label}</Label>
    <select aria-label={props.label} value={minutes()} class={select}
      onChange={(e) => { const m = Number(e.currentTarget.value); props.set(m ? { ...DAY_WINDOW, ...props.value, minutes: m } : undefined) }}>
      <Show when={!EVERY_OPTIONS.some((o) => o.v === minutes())}><option value={minutes()} selected>Every {minutes()} min</option></Show>
      <Index each={EVERY_OPTIONS}>{(o) => <option value={o().v} selected={o().v === minutes()}>{o().l}</option>}</Index>
    </select>
    <Show when={props.value}>{(value) => <div class="mt-2 flex items-center gap-2 text-sm text-neutral-400">
      <Show when={!allDay()} fallback={<span class="flex-1">All day and night</span>}>
        <Input type="time" aria-label="From" value={value().from ?? DAY_WINDOW.from} onChange={(e) => props.set({ ...value(), from: e.currentTarget.value })} />
        <span>to</span>
        <Input type="time" aria-label="To" value={value().to === '24:00' ? '23:59' : value().to ?? DAY_WINDOW.to} onChange={(e) => props.set({ ...value(), to: e.currentTarget.value === '23:59' ? '24:00' : e.currentTarget.value })} />
      </Show>
      <Btn type="button" variant="ghost" class="shrink-0 px-2.5" onClick={() => props.set({ ...value(), ...(allDay() ? DAY_WINDOW : { from: '00:00', to: '24:00' }) })}>{allDay() ? 'Set hours' : '24 h'}</Btn>
    </div>}</Show>
  </>
}
