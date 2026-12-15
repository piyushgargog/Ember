import { useEffect, useRef, useState } from 'react'
import { Mic, Square, Send, Check, Sparkles, Cpu } from 'lucide-react'
import { useVault } from '../store/vault'
import { ask } from '../ai/assistant'
import { applyTaskChange, type TaskPlan } from '../ai/taskCommands'
import { applyRecordAction, currentActionRecord, recordName, type RecordActionPlan } from '../ai/recordActions'
import { listen } from '../ai/voice'
import { fmtWhen, type Proposal } from '../lib/parse'
import { ALL_DAY, DAY_WINDOW, everyLabel, type Every } from '../lib/every'
import { applyRepayment, type RepayPlan } from '../lib/udhaar'
import { applyPlan, type AgentPlan } from '../ai/agent'
import { blank, Editor } from '../components/Editor'
import { Btn, Card, cx, toast, toastErr } from '../components/ui'
import type { AnyRecord } from '../types'
import { TYPE_LABEL } from '../types'

interface Msg { role: 'user' | 'assistant'; text: string; proposals?: Proposal[]; taskPlan?: TaskPlan; recordPlan?: RecordActionPlan; repayPlan?: RepayPlan; agentPlan?: AgentPlan; usedModel?: boolean; savedIdx?: number[]; savedIds?: Record<number, string>; undone?: number[] }

/** `initial` is sent at once (voice, notification reply); `draft` is only placed in the box for review (shared text). */
export default function Assistant({ initial, draft, onClose }: { initial?: string; draft?: string; onClose?: () => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState(draft ?? '')
  const [thinking, setThinking] = useState(false)
  const sending = useRef(false)
  const saves = useRef(new Set<string>())
  const [voiceStage, setVoiceStage] = useState<'starting' | 'recording' | 'transcribing' | null>(null)
  const voiceAbort = useRef<AbortController | null>(null)
  const stopRecording = useRef<(() => void) | null>(null)
  useEffect(() => () => voiceAbort.current?.abort(), [])
  const [edit, setEdit] = useState<AnyRecord | null>(null)
  const [editExisting, setEditExisting] = useState(false)
  const records = useVault((s) => s.records)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }) }, [msgs, thinking])
  const sent = useRef(false)
  useEffect(() => { if (initial && !sent.current) { sent.current = true; send(initial) } }, [initial]) // eslint-disable-line

  const send = async (t = text) => {
    if (!t.trim() || sending.current) return
    sending.current = true
    setText('')
    const history = msgs.map((m) => ({ role: m.role, text: m.text }))
    setMsgs((m) => [...m, { role: 'user', text: t }])
    setThinking(true)
    try {
      const r = await ask(t, Object.values(records), history)
      // New things are saved at once (Undo on the card and in the toast); only a series still missing its hours waits.
      const savedIds: Record<number, string> = {}
      for (const [pi, p] of r.proposals.entries()) {
        if (p.fields.every && !(p.fields.every as Every).from) continue
        const rec = blank(p.type, p.fields)
        await useVault.getState().save(rec)
        savedIds[pi] = rec.id
      }
      const ids = Object.values(savedIds)
      setMsgs((m) => [...m, { role: 'assistant', text: r.text, proposals: r.proposals, taskPlan: r.taskPlan, recordPlan: r.recordPlan, repayPlan: r.repayPlan, agentPlan: r.agentPlan, usedModel: r.usedModel, savedIdx: Object.keys(savedIds).map(Number), savedIds, undone: [] }])
      if (ids.length) toast(ids.length === 1 ? `${TYPE_LABEL[r.proposals[Number(Object.keys(savedIds)[0])].type]} saved` : `${ids.length} saved`, false, {
        label: 'Undo', run: () => { void Promise.all(ids.map((id) => useVault.getState().trash(id))).then(() => toast('Hata diya')) },
      })
    } catch (e) { toastErr(e) } finally { sending.current = false; setThinking(false) }
  }
  const setWindow = (mi: number, pi: number, window: { from: string; to: string }) => setMsgs((m) => m.map((x, i) => i !== mi ? x : {
    ...x, proposals: x.proposals?.map((p, j) => j !== pi ? p : { ...p, fields: { ...p.fields, every: { ...(p.fields.every as Every), ...window } } }),
  }))
  const confirm = async (mi: number, pi: number, p: Proposal) => {
    const key = `${mi}/${pi}`
    if (saves.current.has(key)) return
    saves.current.add(key)
    try {
      await useVault.getState().save(blank(p.type, p.fields))
      setMsgs((m) => m.map((x, i) => i === mi ? { ...x, savedIdx: [...(x.savedIdx ?? []), pi] } : x))
      toast(`${TYPE_LABEL[p.type]} saved`)
    } catch (e) { saves.current.delete(key); toastErr(e) }
  }
  const undo = async (mi: number, pi: number, id: string) => {
    try {
      await useVault.getState().trash(id)
      setMsgs((m) => m.map((x, i) => i === mi ? { ...x, undone: [...(x.undone ?? []), pi] } : x))
      toast('Hata diya')
    } catch (e) { toastErr(e) }
  }
  const voice = async () => {
    if (voiceAbort.current) { stopRecording.current?.(); return }
    const controller = new AbortController()
    voiceAbort.current = controller
    setVoiceStage('starting')
    try {
      const transcript = await listen({
        signal: controller.signal,
        onRecording: (stop) => { stopRecording.current = stop; setVoiceStage('recording') },
        onTranscribing: () => { stopRecording.current = null; setVoiceStage('transcribing') },
      })
      if (transcript && useVault.getState().status === 'unlocked') setText(transcript)
    } catch (error) {
      if (!controller.signal.aborted) toastErr(error)
    } finally {
      voiceAbort.current = null
      stopRecording.current = null
      if (!controller.signal.aborted) setVoiceStage(null)
    }
  }

  return <div className="flex h-full flex-col">
    <div className="flex-1 space-y-3 overflow-y-auto pb-3">
      {!msgs.length && <div className="mx-auto grid max-w-sm gap-3 py-8">
        <div><div className="font-display text-2xl font-bold">Aaj kya karna hai?</div><p className="mt-1 text-sm text-neutral-400">Task, kharcha, note ya sawaal, kuch bhi likho ya bolo. Naya cheez turant save hoti hai (Undo milta hai); kuch badalna ho to Ember pehle poochhega.</p></div>
        <div className="flex flex-wrap gap-2">
          {['Naya note', 'Notes dhoondo', 'Record edit karo', 'Task reschedule'].map((label, index) => <Btn key={label} variant="soft" onClick={() => setText(['Note: ', 'Find ', 'Edit ', 'Move '][index])}>{label}</Btn>)}
        </div>
      </div>}
      {msgs.map((m, mi) => <div key={mi} className={cx('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
        <div className={cx('max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm', m.role === 'user' ? 'bg-orange-400 text-neutral-950' : 'border border-neutral-800 bg-neutral-950')}>
          {m.text}
          {m.role === 'assistant' && <div className="mt-1 flex items-center gap-1 text-[10px] text-neutral-500">{m.usedModel ? <><Cpu size={10} />Gemma · offline</> : <><Sparkles size={10} />offline rules</>}</div>}
          {m.taskPlan && <TaskChangeCard plan={m.taskPlan} />}
          {m.repayPlan && <RepayCard plan={m.repayPlan} />}
          {m.agentPlan && <AgentPlanCard plan={m.agentPlan} />}
          {m.recordPlan && <RecordActionCard plan={m.recordPlan} onEdit={(record) => { setEditExisting(true); setEdit(record) }} />}
          {m.proposals?.map((p, pi) => <Card key={pi} className="mt-2 border-orange-400/30 bg-neutral-900">
            <div className="text-xs font-medium text-glow">{TYPE_LABEL[p.type]}</div>
            <div className="font-medium">{String(p.fields.title ?? p.fields.name ?? '')}</div>
            {p.type === 'task' && p.fields.every
              ? <EveryChoice every={p.fields.every as Every} onPick={(w) => setWindow(mi, pi, w)} />
              : p.type === 'task'
              ? typeof p.fields.due === 'number'
                ? <div className="mt-1 text-sm font-medium text-orange-300">
                  Reminder at <time dateTime={new Date(p.fields.due).toISOString()}>{fmtWhen(p.fields.due)}</time>
                  {p.fields.repeat !== 'none' && ` (${p.fields.repeat})`}
                </div>
                : <div className="text-xs text-red-400">No time found. No reminder will be set.</div>
              : <div className="mt-1 text-xs text-neutral-400">{proposalDetails(p)}</div>}
            {m.undone?.includes(pi) ? <div className="mt-2 text-sm text-neutral-500">Hata diya</div>
              : m.savedIdx?.includes(pi) ? <div className="mt-2 flex items-center gap-2"><span className="flex-1 text-sm font-medium text-sage">✓ Saved</span>
                {m.savedIds?.[pi] && <><Btn variant="ghost" className="px-2.5 py-1" onClick={() => undo(mi, pi, m.savedIds![pi])}>Undo</Btn>
                  <Btn variant="soft" className="px-2.5 py-1" onClick={() => { const rec = useVault.getState().records[m.savedIds![pi]]; if (rec) { setEditExisting(true); setEdit(rec) } }}>Edit</Btn></>}</div> :
              <div className="mt-2 flex gap-2"><Btn className="px-3 py-1.5" disabled={!!p.fields.every && !(p.fields.every as Every).from} onClick={() => confirm(mi, pi, p)}><Check size={14} className="mr-1 inline" />Save</Btn>
                <Btn variant="soft" className="px-3 py-1.5" onClick={() => { setEditExisting(false); setEdit(blank(p.type, p.fields)) }}>Edit</Btn></div>}
          </Card>)}
        </div></div>)}
      {thinking && <div className="text-sm text-neutral-400" role="status">Thinking…</div>}
      {voiceStage && <div className="text-sm text-neutral-300" role="status">
        {voiceStage === 'transcribing' ? 'Offline speech samajh raha hai…' : 'Hindi ya English mix mein bolo…'}
      </div>}
      <div ref={end} />
    </div>
    <div className="safe-b flex gap-2 border-t border-neutral-800 pt-3">
      <input aria-label="Message Ember" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()} placeholder="Type ya bolo…" className="min-w-0 flex-1 rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 outline-none placeholder:text-neutral-500 focus:border-orange-400" />
      <Btn variant="soft" disabled={thinking || voiceStage === 'starting' || voiceStage === 'transcribing'} onClick={voice} aria-label={voiceStage === 'recording' ? 'Stop recording' : 'Voice'}>{voiceStage === 'recording' ? <Square size={16} /> : <Mic size={18} />}</Btn>
      <Btn onClick={() => send()} disabled={thinking || !text.trim()} aria-label="Send"><Send size={18} /></Btn>
    </div>
    {onClose && null}
    <Editor rec={edit} expectedUpdatedAt={editExisting ? edit?.updatedAt : undefined} onClose={() => setEdit(null)} />
  </div>
}

function RecordActionCard({ plan, onEdit }: { plan: RecordActionPlan; onEdit: (record: AnyRecord) => void }) {
  const { matches, action, total } = plan
  const isEditor = action.operation === 'find' || action.operation === 'edit'
  const [chosen, setChosen] = useState(matches.length === 1 ? matches[0] : undefined)
  const [applied, setApplied] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  if (!matches.length) return null

  if (isEditor || !chosen) return <Card className="mt-2 space-y-2 bg-neutral-950">
    {matches.map((record) => <Btn key={record.id} variant="soft" className="block w-full text-left" onClick={() => {
      if (!isEditor) { setChosen(record); return }
      try { onEdit(currentActionRecord(record)) } catch (error) { toastErr(error) }
    }}>{recordName(record)} · {TYPE_LABEL[record.type]}</Btn>)}
    {total > matches.length && <p className="text-xs text-neutral-400">Pehle {matches.length} results. Baaki ke liye search thoda specific karo.</p>}
  </Card>

  return <Card className="mt-2 bg-neutral-950">
    <div className="font-medium">{recordName(chosen)} · {TYPE_LABEL[chosen.type]}</div>
    <div className="mt-1 whitespace-pre-wrap break-words text-sm text-neutral-400">{action.operation === 'trash' ? 'Trash mein move karo' : action.operation === 'rename' ? `Naya naam — ${action.value}` : `Note mein append — ${action.value}`}</div>
    {applied ? <div className="mt-2 text-xs text-orange-300" role="status">✓ Change saved</div> : <div className="mt-3 flex flex-wrap gap-2">
      <Btn disabled={busy} onClick={async () => {
        if (pending.current) return
        pending.current = true
        setBusy(true)
        try { await applyRecordAction(chosen, action); setApplied(true) }
        catch (error) { toastErr(error) }
        finally { pending.current = false; setBusy(false) }
      }}>{action.operation === 'trash' ? 'Move to Trash' : 'Confirm change'}</Btn>
      {matches.length > 1 && <Btn variant="ghost" disabled={busy} onClick={() => setChosen(undefined)}>Choose another</Btn>}
    </div>}
  </Card>
}

/** Changes Gemma planned on existing records: nothing is written until the user confirms. */
function AgentPlanCard({ plan }: { plan: AgentPlan }) {
  const [state, setState] = useState<'ask' | 'done' | 'cancelled'>('ask')
  const busy = useRef(false)
  const run = async () => {
    if (busy.current) return
    busy.current = true
    try {
      const n = await applyPlan(plan.changes)
      setState('done'); toast(n === 1 ? 'Change saved' : `${n} changes saved`)
    } catch (e) { toastErr(e) } finally { busy.current = false }
  }
  return <Card className="mt-2 border-orange-400/30 bg-neutral-900">
    <div className="text-xs font-medium text-glow">Plan</div>
    <ul className="mt-1 space-y-1 text-sm">{plan.changes.map((c, i) => <li key={i}>{c.label}</li>)}</ul>
    {state === 'done' ? <div className="mt-2 text-sm font-medium text-sage">✓ Ho gaya</div>
      : state === 'cancelled' ? <div className="mt-2 text-sm text-neutral-500">Kuch nahi badla</div>
      : <div className="mt-2 flex gap-2"><Btn className="px-3 py-1.5" onClick={run}><Check size={14} className="mr-1 inline" />Confirm{plan.changes.length > 1 ? ` all (${plan.changes.length})` : ''}</Btn>
        <Btn variant="soft" className="px-3 py-1.5" onClick={() => setState('cancelled')}>Cancel</Btn></div>}
  </Card>
}

function RepayCard({ plan }: { plan: RepayPlan }) {
  const [saved, setSaved] = useState(false)
  const busy = useRef(false)
  const save = async () => {
    if (busy.current) return
    busy.current = true
    try {
      const current = plan.entries.map((x) => useVault.getState().records[x.id] as typeof x)
      for (const x of applyRepayment(current, plan.amount)) await useVault.getState().save(x)
      setSaved(true); toast('Hisaab update ho gaya')
    } catch (e) { toastErr(e) } finally { busy.current = false }
  }
  const left = plan.open - plan.amount
  return <Card className="mt-2 border-orange-400/30 bg-neutral-900">
    <div className="text-xs font-medium text-glow">Paise wapas</div>
    <div className="font-medium">{plan.kind === 'lent' ? `${plan.person} → tum` : `Tum → ${plan.person}`}: ₹{plan.amount}</div>
    <div className="mt-1 text-sm text-neutral-400">{left > 0 ? `Baaki ₹${left}` : 'Poora settle'}</div>
    {saved ? <div className="mt-2 text-sm font-medium text-sage">✓ Saved</div> : <Btn className="mt-2 px-3 py-1.5" onClick={save}><Check size={14} className="mr-1 inline" />Save</Btn>}
  </Card>
}

/** Interval reminder: shows when it rings, and asks for the hours when none were said. */
function EveryChoice({ every, onPick }: { every: Every; onPick: (w: { from: string; to: string }) => void }) {
  if (every.from) return <div className="mt-1 text-sm font-medium text-orange-300">{everyLabel(every)}</div>
  return <div className="mt-1">
    <div className="text-sm font-medium text-orange-300">{everyLabel(every)}. Kab se kab tak?</div>
    <div className="mt-2 flex flex-wrap gap-2">
      <Btn variant="soft" className="px-3 py-1.5" onClick={() => onPick(DAY_WINDOW)}>8 am–10 pm</Btn>
      <Btn variant="soft" className="px-3 py-1.5" onClick={() => onPick(ALL_DAY)}>24 ghante</Btn>
    </div>
  </div>
}

function proposalDetails(p: Proposal) {
  if (p.type === 'note') return String(p.fields.body ?? '')
  if (p.type === 'item') return String(p.fields.place || 'Add the place before saving')
  return p.summary
}

function TaskChangeCard({ plan }: { plan: TaskPlan }) {
  const [chosen, setChosen] = useState(plan.choices.length === 1 ? plan.choices[0] : undefined)
  const [applied, setApplied] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  if (!chosen) return <Card className="mt-2 space-y-2 bg-neutral-950">
    {plan.choices.map((task) => <Btn key={task.id} variant="soft" className="block w-full text-left" onClick={() => setChosen(task)}>
      {task.title} · {task.due ? fmtWhen(task.due) : 'No date'}
    </Btn>)}
  </Card>
  return <Card className="mt-2 bg-neutral-950">
    <div className="font-medium">{chosen.title}</div>
    <div className="mt-1 text-sm text-neutral-400">{plan.change.kind === 'reschedule'
      ? `${chosen.due ? fmtWhen(chosen.due) : 'No date'} → ${fmtWhen(plan.change.due)}`
      : chosen.repeat !== 'none' && chosen.due ? 'Complete this occurrence and keep the repeat' : 'Mark as done'}</div>
    {applied ? <div className="mt-2 text-xs text-orange-300" role="status">✓ Change saved</div> : <div className="mt-3 flex flex-wrap gap-2">
      <Btn disabled={busy} onClick={async () => {
        if (pending.current) return
        pending.current = true
        setBusy(true)
        try { await applyTaskChange(chosen, plan.change); setApplied(true) }
        catch (error) { toastErr(error) }
        finally { pending.current = false; setBusy(false) }
      }}>Confirm change</Btn>
      {plan.choices.length > 1 && <Btn variant="ghost" disabled={busy} onClick={() => setChosen(undefined)}>Choose another</Btn>}
    </div>}
  </Card>
}
