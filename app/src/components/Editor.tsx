import { copySecret } from '../lib/clipboard'
import { useEffect, useRef, useState } from 'react'
import { Copy, Eye, EyeOff, Paperclip, Mic, Square, Trash2, Wand2, Plus, X } from 'lucide-react'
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

export function Editor({ rec, onClose, expectedUpdatedAt }: { rec: AnyRecord | null; onClose: () => void; expectedUpdatedAt?: number }) {
  const [draft, setDraft] = useState<AnyRecord | null>(rec)
  useEffect(() => { setDraft(rec) }, [rec])
  const { save, trash } = useVault()
  if (!draft) return null
  const r = draft as unknown as Record<string, unknown>
  const set = (k: string, v: unknown) => setDraft({ ...draft, [k]: v } as AnyRecord)
  const isNew = !useVault.getState().records[draft.id]
  const doSave = async () => {
    const name = (r.title ?? r.name) as string
    if (!name?.trim()) return toast('Add a name or title', true)
    if ((draft.type === 'expense' || draft.type === 'bill') && r.amount !== undefined && !(Number(r.amount) > 0)) return toast('Amount must be more than 0', true)
    if (draft.type === 'expense' && !(Number(r.amount) > 0)) return toast('Add an amount', true)
    try { await save(draft, { expectedUpdatedAt }); toast('Saved'); onClose() } catch (e) { toastErr(e) }
  }
  return <Sheet open onClose={onClose} title={`${isNew ? 'New' : 'Edit'} ${TYPE_LABEL[draft.type].toLowerCase()}`}>
    {FIELDS[draft.type].map((f) => <FieldView key={f.k} f={f} value={r[f.k]} set={(v) => set(f.k, v)} />)}
    <div className="mt-5 flex gap-2">
      <Btn className="flex-1" onClick={doSave}>Save</Btn>
      {!isNew && <Btn variant="danger" aria-label="Move to Trash" onClick={async () => {
        try {
          const before = useVault.getState().records[draft.id]
          if (expectedUpdatedAt === undefined) await trash(draft.id)
          else await save({ ...draft, deletedAt: Date.now() }, { expectedUpdatedAt })
          if (before) offerUndo('Moved to Trash', before); else toast('Moved to Trash')
          onClose()
        } catch (e) { toastErr(e) }
      }}><Trash2 size={16} /></Btn>}
    </div>
  </Sheet>
}

function FieldView({ f, value, set }: { f: Field; value: unknown; set: (v: unknown) => void }) {
  const [show, setShow] = useState(false)
  switch (f.kind) {
    case 'text': return <><Label>{f.l}</Label><Input value={(value as string) ?? ''} placeholder={f.ph} onChange={(e) => set(e.target.value)} /></>
    case 'secretText': return <><Label>{f.l}</Label><div className="flex gap-2"><Input type={show ? 'text' : 'password'} value={(value as string) ?? ''} onChange={(e) => set(e.target.value)} autoComplete="off" />
      <Btn variant="soft" onClick={() => setShow(!show)}>{show ? <EyeOff size={16} /> : <Eye size={16} />}</Btn><CopyBtn text={value as string} /></div></>
    case 'textarea': return <><Label>{f.l}</Label><textarea rows={3} value={(value as string) ?? ''} onChange={(e) => set(e.target.value)} className="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none focus:border-orange-500" /></>
    case 'every': return <EveryField label={f.l} value={value as Every | undefined} set={set} />
    case 'number': return <><Label>{f.l}</Label><NumberInput value={value as number | undefined} set={set} /></>
    case 'datetime': return <><Label>{f.l}</Label><Input type="datetime-local" value={toLocalInput(value as number)} onChange={(e) => set(e.target.value ? new Date(e.target.value).getTime() : undefined)} /></>
    case 'date': return <><Label>{f.l}</Label><Input type="date" value={toLocalDate(value as number)} onChange={(e) => set(e.target.value ? new Date(e.target.value + 'T00:00').getTime() : undefined)} /></>
    case 'select': return <><Label>{f.l}</Label><select value={(value as string) ?? ''} onChange={(e) => set(e.target.value)} className="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5">{f.opts!.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}</select></>
    case 'toggle': return <div className="mt-2"><Toggle on={!!value} onChange={set} label={f.l} /></div>
    case 'times': return <><Label hint="24h, comma separated">{f.l}</Label><Input defaultValue={((value as string[]) ?? []).join(', ')} placeholder={f.ph}
      onBlur={(e) => set(e.target.value.split(/[,\s]+/).map((t) => t.trim()).filter((t) => /^\d{1,2}:\d{2}$/.test(t)).map((t) => t.padStart(5, '0')).sort())} /></>
    case 'password': return <><Label>{f.l}</Label><div className="flex gap-2"><Input type={show ? 'text' : 'password'} value={(value as string) ?? ''} onChange={(e) => set(e.target.value)} autoComplete="new-password" />
      <Btn variant="soft" onClick={() => setShow(!show)} aria-label="Show">{show ? <EyeOff size={16} /> : <Eye size={16} />}</Btn>
      <Btn variant="soft" onClick={() => { set(generatePassword()); setShow(true) }} aria-label="Generate"><Wand2 size={16} /></Btn><CopyBtn text={value as string} /></div></>
    case 'tags': return <><Label>{f.l}</Label><Input defaultValue={((value as string[]) ?? []).join(', ')} placeholder={f.ph} onBlur={(e) => set(e.target.value.split(',').map((t) => t.trim()).filter(Boolean))} /></>
    case 'checklist': return <Checklist items={(value as CheckItem[]) ?? []} set={set} label={f.l} />
    case 'attachments': return <Attachments list={(value as Attachment[]) ?? []} set={set} label={f.l} />
  }
}

// Keeps what the user typed ("12.", "0.5") while storing a clean number; ignores letters.
function NumberInput({ value, set }: { value: number | undefined; set: (v: unknown) => void }) {
  const [txt, setTxt] = useState(value === undefined || value === null || Number.isNaN(value) ? '' : String(value))
  return <Input inputMode="decimal" value={txt} onChange={(e) => {
    const t = e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1')
    setTxt(t); set(t === '' || t === '.' ? undefined : Number(t))
  }} />
}

export function CopyBtn({ text }: { text?: string }) {
  return <Btn variant="soft" aria-label="Copy" onClick={async () => {
    if (!text) return
    await copySecret(text); toast('Copied — clears in 30s')
  }}><Copy size={16} /></Btn>
}

function Checklist({ items, set, label }: { items: CheckItem[]; set: (v: unknown) => void; label: string }) {
  const [t, setT] = useState('')
  const add = () => { if (t.trim()) { set([...items, { id: newId(), text: t.trim(), done: false }]); setT('') } }
  return <><Label>{label}</Label>
    <div className="space-y-1">{items.map((c) => <div key={c.id} className="flex items-center gap-2">
      <input type="checkbox" checked={c.done} onChange={() => set(items.map((x) => x.id === c.id ? { ...x, done: !x.done } : x))} className="h-5 w-5 accent-orange-400" />
      <span className={cx('flex-1 text-sm', c.done && 'text-neutral-500 line-through')}>{c.text}</span>
      <button onClick={() => set(items.filter((x) => x.id !== c.id))} className="p-1 text-neutral-500"><X size={14} /></button></div>)}</div>
    <div className="mt-1 flex gap-2"><Input value={t} onChange={(e) => setT(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} placeholder="Add item" /><Btn variant="soft" onClick={add}><Plus size={16} /></Btn></div></>
}

function Attachments({ list, set, label }: { list: Attachment[]; set: (v: unknown) => void; label: string }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [rec, setRec] = useState<MediaRecorder | null>(null)
  const add = async (files: FileList | Blob[]) => {
    const out = [...list]
    for (const f of Array.from(files)) out.push(await saveFile(f))
    set(out)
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
  return <><Label>{label}</Label>
    <div className="space-y-2">{list.map((a) => <AttachmentView key={a.id} a={a} onRemove={() => set(list.filter((x) => x.id !== a.id))} />)}</div>
    <div className="mt-2 flex gap-2">
      <Btn variant="soft" onClick={() => fileRef.current?.click()}><Paperclip size={16} className="mr-1 inline" />Add file / photo</Btn>
      {rec ? <Btn variant="danger" onClick={() => rec.stop()}><Square size={16} className="mr-1 inline" />Stop</Btn> : <Btn variant="soft" onClick={startVoice}><Mic size={16} className="mr-1 inline" />Voice note</Btn>}
      <input ref={fileRef} type="file" multiple accept="image/*,application/pdf,audio/*" hidden onChange={(e) => e.target.files && add(e.target.files)} />
    </div></>
}

function AttachmentView({ a, onRemove }: { a: Attachment; onRemove: () => void }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let u: string | undefined
    loadFile(a.id, a.mime).then((b) => { if (b) { u = URL.createObjectURL(b); setUrl(u) } })
    return () => { if (u) URL.revokeObjectURL(u) }
  }, [a.id, a.mime])
  return <div className="flex items-center gap-2 rounded-xl bg-neutral-900 p-2">
    <div className="flex-1 overflow-hidden">
      {url && a.mime.startsWith('image/') && <img src={url} className="max-h-48 rounded-lg" alt={a.name} />}
      {url && a.mime.startsWith('audio/') && <audio src={url} controls className="w-full" />}
      {url && !a.mime.startsWith('image/') && !a.mime.startsWith('audio/') && <button onClick={async () => { const b = await loadFile(a.id, a.mime); if (b) saveOrShare(b, a.name).catch(toastErr) }} className="text-left text-sm text-orange-400 underline">{a.name}</button>}
    </div>
    <button onClick={onRemove} className="p-1 text-neutral-500"><X size={16} /></button>
  </div>
}

const EVERY_OPTIONS = [{ v: 0, l: 'Off' }, { v: 15, l: 'Every 15 min' }, { v: 30, l: 'Every 30 min' }, { v: 60, l: 'Every hour' }, { v: 120, l: 'Every 2 hours' }, { v: 180, l: 'Every 3 hours' }, { v: 240, l: 'Every 4 hours' }]
function EveryField({ label, value, set }: { label: string; value?: Every; set: (v: unknown) => void }) {
  // The time boxes show 8:00–22:00 when no hours were chosen; save exactly what is shown.
  useEffect(() => { if (value && (!value.from || !value.to)) set({ ...value, ...DAY_WINDOW }) }, [value, set])
  const allDay = value?.from === '00:00' && value?.to === '24:00'
  const select = 'w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none focus:border-orange-500'
  return <><Label hint="Rings once each time, until you mark it done">{label}</Label>
    <select aria-label={label} value={value?.minutes ?? 0} className={select}
      onChange={(e) => { const minutes = Number(e.target.value); set(minutes ? { ...DAY_WINDOW, ...value, minutes } : undefined) }}>
      {!EVERY_OPTIONS.some((o) => o.v === (value?.minutes ?? 0)) && <option value={value!.minutes}>Every {value!.minutes} min</option>}
      {EVERY_OPTIONS.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
    </select>
    {value && <div className="mt-2 flex items-center gap-2 text-sm text-neutral-400">
      {allDay ? <span className="flex-1">All day and night</span> : <>
        <Input type="time" aria-label="From" value={value.from ?? DAY_WINDOW.from} onChange={(e) => set({ ...value, from: e.target.value })} />
        <span>to</span>
        <Input type="time" aria-label="To" value={value.to === '24:00' ? '23:59' : value.to ?? DAY_WINDOW.to} onChange={(e) => set({ ...value, to: e.target.value === '23:59' ? '24:00' : e.target.value })} /></>}
      <Btn type="button" variant="ghost" className="shrink-0 px-2.5" onClick={() => set({ ...value, ...(allDay ? DAY_WINDOW : { from: '00:00', to: '24:00' }) })}>{allDay ? 'Set hours' : '24 h'}</Btn>
    </div>}
  </>
}
