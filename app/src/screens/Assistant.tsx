import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js'
import { Mic, Square, Send, Check, Sparkles, Cpu, Plus } from 'lucide-solid'
import { useVault } from '../store/vault'
import { ask, preview, secondOpinion, type AssistantReply } from '../ai/assistant'
import { applyTaskChange, type TaskPlan } from '../ai/taskCommands'
import { applyRecordAction, currentActionRecord, recordName, type RecordActionPlan } from '../ai/recordActions'
import { listen } from '../ai/voice'
import { fmtWhen, type Proposal } from '../lib/parse'
import { ALL_DAY, DAY_WINDOW, everyLabel, type Every } from '../lib/every'
import { applyRepayment, type RepayPlan } from '../lib/udhaar'
import { applyPlan, type AgentPlan } from '../ai/agent'
import { blank, Editor } from '../components/Editor'
import { withUndo } from '../lib/undo'
import { changeSetting, runAppAction } from '../ai/appActions'
import { Btn, Card, cx, toast, toastErr } from '../components/ui'
import type { AnyRecord } from '../types'
import { TYPE_LABEL } from '../types'
import { searchRecords } from '../lib/search'
import { detail } from '../components/SearchAll'

interface Msg { role: 'user' | 'assistant'; text: string; proposals?: Proposal[]; taskPlan?: TaskPlan; recordPlan?: RecordActionPlan; repayPlan?: RepayPlan; agentPlan?: AgentPlan; usedModel?: boolean; savedIdx?: number[]; savedIds?: Record<number, string>; undone?: number[]
  /** Changes Ember made by itself for this reply, with one Undo for all of them. */
  done?: { labels: string[]; undo: () => Promise<void>; undone?: boolean }
  /** Gemma's second look at a request the rules answered: still reading, or what it understood instead. */
  second?: 'reading' | AssistantReply; chose?: 'gemma' | 'first' }

/** `initial` is sent at once (voice, notification reply); `draft` is only placed in the box for review (shared text). */
export default function Assistant(props: { initial?: string; draft?: string }) {
  const [msgs, setMsgs] = createSignal<Msg[]>([])
  const [text, setText] = createSignal(props.draft ?? '')
  const [thinking, setThinking] = createSignal(false)
  let sending = false
  const saves = new Set<string>()
  const [voiceStage, setVoiceStage] = createSignal<'starting' | 'recording' | 'transcribing' | null>(null)
  let voiceAbort: AbortController | null = null
  let stopRecording: (() => void) | null = null
  onCleanup(() => voiceAbort?.abort())
  const [edit, setEdit] = createSignal<AnyRecord | null>(null)
  const [editExisting, setEditExisting] = createSignal(false)
  let end: HTMLDivElement | undefined
  createEffect(on([msgs, thinking], () => { end?.scrollIntoView({ behavior: 'smooth' }) }, { defer: true }))
  onMount(() => { if (props.initial) void send(props.initial) })

  const send = async (t = text()) => {
    if (!t.trim() || sending) return
    sending = true
    setText('')
    const history = msgs().map((m) => ({ role: m.role, text: m.text }))
    setMsgs((m) => [...m, { role: 'user', text: t }])
    setThinking(true)
    try {
      // Gemma's second look reads the records as they were before this reply changed them.
      const records = Object.values(useVault.getState().records)
      const r = await ask(t, records, history)
      const said = await carryOut(r)
      setMsgs((m) => [...m, said])
      if (!r.usedModel) void lookAgain(msgs().length - 1, t, records, history, r)
    } catch (e) { toastErr(e) } finally { sending = false; setThinking(false) }
  }
  /** Gemma reads the same request in the background. Only when it understood something else does the user see a choice. */
  const lookAgain = async (mi: number, t: string, records: AnyRecord[], history: { role: string; text: string }[], quick: AssistantReply) => {
    const put = (second: Msg['second']) => setMsgs((m) => m.map((x, i) => i === mi ? { ...x, second } : x))
    put('reading')
    try { put(await secondOpinion(t, records, history, quick)) } catch { put(undefined) }
  }
  /** Takes back what the rules did, then does what Gemma understood. */
  const choose = async (mi: number, which: 'gemma' | 'first') => {
    const m = msgs()[mi], alt = m.second
    if (!alt || alt === 'reading' || m.chose || sending) return
    sending = true
    const mark = (chose: Msg['chose']) => setMsgs((all) => all.map((x, i) => i === mi ? { ...x, chose } : x))
    mark(which)
    try {
      if (which === 'first') return
      if (m.done && !m.done.undone) await undoDone(m.done)
      for (const [pi, id] of Object.entries(m.savedIds ?? {})) if (!msgs()[mi].undone?.includes(Number(pi))) await undo(mi, Number(pi), id)
      // Never both: if the first one could not be taken back, Gemma's is not done.
      if ((m.done && !m.done.undone) || Object.keys(m.savedIds ?? {}).some((pi) => !msgs()[mi].undone?.includes(Number(pi)))) { mark(undefined); return }
      // Undo saved the records again, so Gemma's plan is set on those same records as they are now.
      const now = useVault.getState().records
      const plan = alt.agentPlan && { ...alt.agentPlan, changes: alt.agentPlan.changes.map((c) => ({ ...c, record: (m.done ? now[c.record.id] ?? c.record : c.record) as typeof c.record })) }
      const said = await carryOut({ ...alt, agentPlan: plan })
      setMsgs((all) => [...all, said])
    } catch (e) { mark(undefined); toastErr(e) } finally { sending = false }
  }
  /** Does what a reply says (with Undo) and returns the message that shows it. */
  const carryOut = async (r: AssistantReply): Promise<Msg> => {
    // New things are saved at once (Undo on the card and in the toast); only a series still missing its hours waits.
    const savedIds: Record<number, string> = {}
    for (const [pi, p] of r.proposals.entries()) {
      if (p.fields.every && !(p.fields.every as Every).from) continue
      const rec = blank(p.type, p.fields)
      await useVault.getState().save(rec)
      savedIds[pi] = rec.id
    }
    const ids = Object.values(savedIds)
    // Changes to existing records are made at once, with Undo. Only moving things to Trash waits for a yes.
    const rest = { taskPlan: r.taskPlan, recordPlan: r.recordPlan, repayPlan: r.repayPlan, agentPlan: r.agentPlan }
    const acts: (() => Promise<unknown>)[] = [], labels: string[] = []
    if (r.taskPlan?.choices.length === 1) {
      const { choices: [task], change } = r.taskPlan
      acts.push(() => applyTaskChange(task, change)); rest.taskPlan = undefined
      labels.push(taskLabel(r.taskPlan))
    }
    if (r.recordPlan?.matches.length === 1 && (r.recordPlan.action.operation === 'rename' || r.recordPlan.action.operation === 'append_note')) {
      const { matches: [record], action } = r.recordPlan
      acts.push(() => applyRecordAction(record, action)); rest.recordPlan = undefined
      labels.push(recordLabel(r.recordPlan))
    }
    if (r.repayPlan) {
      const plan = r.repayPlan
      acts.push(() => saveRepay(plan)); rest.repayPlan = undefined
      labels.push(repayLabel(plan))
    }
    if (r.agentPlan) {
      const safe = r.agentPlan.changes.filter((c) => c.step.do !== 'trash')
      const trash = r.agentPlan.changes.filter((c) => c.step.do === 'trash')
      if (safe.length) { acts.push(() => applyPlan(safe)); labels.push(...safe.map((c) => c.label)) }
      rest.agentPlan = trash.length ? { ...r.agentPlan, changes: trash } : undefined
    }
    let done: Msg['done']
    const settingUndos: (() => Promise<void>)[] = [], notes: string[] = []
    for (const { key, value } of r.settings ?? []) {
      const out = await changeSetting(key, value)
      if (typeof out === 'string') notes.push(out)
      else { labels.push(out.label); settingUndos.push(out.undo) }
    }
    if (acts.length || settingUndos.length) {
      try {
        const undoRecords = await withUndo(async () => { for (const act of acts) await act() })
        done = { labels, undo: async () => { await undoRecords(); for (const u of settingUndos.reverse()) await u() } }
        toast(labels.length === 1 ? 'Ho gaya' : `${labels.length} badlaav ho gaye`, false, { label: 'Undo', run: () => { void undoDone(done!) } })
      } catch (e) { toastErr(e); Object.assign(rest, { taskPlan: r.taskPlan, recordPlan: r.recordPlan, repayPlan: r.repayPlan, agentPlan: r.agentPlan }) }
    }
    // App jobs Gemma asked for (scan SMS, backup, open a screen) run last; each says how it went.
    for (const run of r.runs ?? []) notes.push(await runAppAction(run))
    if (notes.length) r.text = `${r.text}\n${notes.map((n) => `• ${n}`).join('\n')}`
    if (ids.length) toast(ids.length === 1 ? `${TYPE_LABEL[r.proposals[Number(Object.keys(savedIds)[0])].type]} saved` : `${ids.length} saved`, false, {
      label: 'Undo', run: () => { void Promise.all(ids.map((id) => useVault.getState().trash(id))).then(() => toast('Hata diya')) },
    })
    return { role: 'assistant', text: r.text, proposals: r.proposals, ...rest, done, usedModel: r.usedModel, savedIdx: Object.keys(savedIds).map(Number), savedIds, undone: [] }
  }
  const setWindow = (mi: number, pi: number, window: { from: string; to: string }) => setMsgs((m) => m.map((x, i) => i !== mi ? x : {
    ...x, proposals: x.proposals?.map((p, j) => j !== pi ? p : { ...p, fields: { ...p.fields, every: { ...(p.fields.every as Every), ...window } } }),
  }))
  const confirm = async (mi: number, pi: number, p: Proposal) => {
    const key = `${mi}/${pi}`
    if (saves.has(key)) return
    saves.add(key)
    try {
      const rec = blank(p.type, p.fields)
      await useVault.getState().save(rec)
      setMsgs((m) => m.map((x, i) => i === mi ? { ...x, savedIdx: [...(x.savedIdx ?? []), pi], savedIds: { ...x.savedIds, [pi]: rec.id } } : x))
      toast(`${TYPE_LABEL[p.type]} saved`)
    } catch (e) { saves.delete(key); toastErr(e) }
  }
  const undo = async (mi: number, pi: number, id: string) => {
    try {
      await useVault.getState().trash(id)
      setMsgs((m) => m.map((x, i) => i === mi ? { ...x, undone: [...(x.undone ?? []), pi] } : x))
      toast('Hata diya')
    } catch (e) { toastErr(e) }
  }
  const voice = async () => {
    if (voiceAbort) { stopRecording?.(); return }
    const controller = new AbortController()
    voiceAbort = controller
    setVoiceStage('starting')
    try {
      const transcript = await listen({
        signal: controller.signal,
        onRecording: (stop) => { stopRecording = stop; setVoiceStage('recording') },
        onTranscribing: () => { stopRecording = null; setVoiceStage('transcribing') },
      })
      if (transcript && useVault.getState().status === 'unlocked') setText(transcript)
    } catch (error) {
      if (!controller.signal.aborted) toastErr(error)
    } finally {
      voiceAbort = null
      stopRecording = null
      if (!controller.signal.aborted) setVoiceStage(null)
    }
  }
  const undoDone = async (d: NonNullable<Msg['done']>) => {
    if (d.undone) return
    d.undone = true
    try {
      await d.undo()
      // A new object for the message, so the card redraws and shows it was undone.
      setMsgs((m) => m.map((x) => x.done === d ? { ...x, done: { ...d, undone: true } } : x))
      toast('Pehle jaisa kar diya')
    } catch (e) { d.undone = false; toastErr(e) }
  }
  // While typing: what sending would do, and what is already there.
  const [idea, setIdea] = createSignal<{ add: boolean; title: string; note: string } | null>(null)
  const found = createMemo(() => text().trim().length > 1 ? searchRecords(useVault.getState().records, text(), 3) : [])
  createEffect(on(text, (typed) => {
    // The rules read Roman letters; Hindi script is turned into them only when it is sent.
    if (!typed.trim() || /\p{Script=Devanagari}/u.test(typed)) { setIdea(null); return }
    let old = false
    const timer = setTimeout(() => {
      preview(typed, Object.values(useVault.getState().records)).then((r) => { if (!old) setIdea(ideaOf(r)) }).catch(() => { if (!old) setIdea(null) })
    }, 60)
    onCleanup(() => { old = true; clearTimeout(timer) })
  }))
  const openSaved = (id: string) => { const rec = useVault.getState().records[id]; if (rec) { setEditExisting(true); setEdit(rec) } }

  return <div class="flex h-full flex-col">
    <div class="flex-1 space-y-3 overflow-y-auto pb-3">
      <Show when={!msgs().length}><div class="mx-auto grid max-w-sm gap-3 py-8">
        <div><div class="font-display text-2xl font-bold">Aaj kya karna hai?</div><p class="mt-1 text-sm text-neutral-400">Task, kharcha, note ya sawaal, kuch bhi likho ya bolo. Ember khud kar deta hai: naya save, badlaav, done, sab turant (Undo milta hai). Sirf delete se pehle poochhta hai.</p></div>
        <div class="flex flex-wrap gap-2">
          <Index each={['Naya note', 'Notes dhoondo', 'Record edit karo', 'Task reschedule']}>{(label, index) => <Btn variant="soft" onClick={() => setText(['Note: ', 'Find ', 'Edit ', 'Move '][index])}>{label()}</Btn>}</Index>
        </div>
      </div></Show>
      <Index each={msgs()}>{(m, mi) => <div class={cx('flex', m().role === 'user' ? 'justify-end' : 'justify-start')}>
        <div class={cx('max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-sm', m().role === 'user' ? 'bg-orange-400 text-neutral-950' : 'border border-neutral-800 bg-neutral-950')}>
          {m().text}
          <Show when={m().role === 'assistant'}><div class="mt-1 flex items-center gap-1 text-xs text-neutral-400">{m().usedModel ? <><Cpu size={10} />Gemma, offline</> : <><Sparkles size={10} />offline rules</>}{m().second === 'reading' && ', Gemma bhi dekh raha hai…'}</div></Show>
          <Show when={m().done}>{(d) => <Card class="mt-2 border-orange-400/30 bg-neutral-900">
            <ul class="space-y-1 text-sm"><For each={d().labels}>{(label) => <li>{label}</li>}</For></ul>
            {d().undone ? <div class="mt-2 text-sm text-neutral-500">Pehle jaisa kar diya</div>
              : <div class="mt-2 flex items-center gap-2"><span class="flex-1 text-sm font-medium text-sage">✓ Ho gaya</span><Btn variant="ghost" class="px-2.5 py-1" onClick={() => undoDone(d())}>Undo</Btn></div>}
          </Card>}</Show>
          <Show when={m().taskPlan} keyed>{(plan) => <TaskChangeCard plan={plan} />}</Show>
          <Show when={m().repayPlan} keyed>{(plan) => <RepayCard plan={plan} />}</Show>
          <Show when={m().agentPlan} keyed>{(plan) => <AgentPlanCard plan={plan} />}</Show>
          <Show when={m().recordPlan} keyed>{(plan) => <RecordActionCard plan={plan} onEdit={(record) => { setEditExisting(true); setEdit(record) }} />}</Show>
          <Index each={m().proposals ?? []}>{(p, pi) => <Card class="mt-2 border-orange-400/30 bg-neutral-900">
            <div class="text-xs font-medium text-glow">{TYPE_LABEL[p().type]}</div>
            <div class="font-medium">{String(p().fields.title ?? p().fields.name ?? '')}</div>
            {p().type === 'task' && p().fields.every
              ? <EveryChoice every={p().fields.every as Every} onPick={(w) => setWindow(mi, pi, w)} />
              : p().type === 'task'
              ? typeof p().fields.due === 'number'
                ? <div class="mt-1 text-sm font-medium text-orange-300">
                  Reminder at <time datetime={new Date(p().fields.due as number).toISOString()}>{fmtWhen(p().fields.due as number)}</time>
                  {p().fields.repeat !== 'none' && ` (${p().fields.repeat})`}
                </div>
                : <div class="text-xs text-red-400">No time found. No reminder will be set.</div>
              : <div class="mt-1 text-xs text-neutral-400">{proposalDetails(p())}</div>}
            {m().undone?.includes(pi) ? <div class="mt-2 text-sm text-neutral-500">Hata diya</div>
              : m().savedIdx?.includes(pi) ? <div class="mt-2 flex items-center gap-2"><span class="flex-1 text-sm font-medium text-sage">✓ Saved</span>
                <Show when={m().savedIds?.[pi]}>{(id) => <><Btn variant="ghost" class="px-2.5 py-1" onClick={() => undo(mi, pi, id())}>Undo</Btn>
                  <Btn variant="soft" class="px-2.5 py-1" onClick={() => openSaved(id())}>Edit</Btn></>}</Show></div> :
              <div class="mt-2 flex gap-2"><Btn class="px-3 py-1.5" disabled={!!p().fields.every && !(p().fields.every as Every).from} onClick={() => confirm(mi, pi, p())}><Check size={14} class="mr-1 inline" />Save</Btn>
                <Btn variant="soft" class="px-3 py-1.5" onClick={() => { setEditExisting(false); setEdit(blank(p().type, p().fields)) }}>Edit</Btn></div>}
          </Card>}</Index>
          <Show when={m().second !== 'reading' && m().second as AssistantReply | undefined}>{(alt) => <SecondOpinionCard alt={alt()} chose={m().chose} onChoose={(which) => void choose(mi, which)} />}</Show>
        </div></div>}</Index>
      <Show when={thinking()}><div class="text-sm text-neutral-400" role="status">Thinking…</div></Show>
      <Show when={voiceStage()}><div class="text-sm text-neutral-300" role="status">
        {voiceStage() === 'transcribing' ? 'Offline speech samajh raha hai…' : 'Hindi ya English mix mein bolo…'}
      </div></Show>
      <div ref={end} />
    </div>
    <Show when={text().trim() && !thinking() && (idea() || found().length)}><div class="border-t border-neutral-800 py-1.5" aria-label="While you type">
      <Show when={idea()}>{(i) => <button type="button" onClick={() => send()} class="flex min-h-12 w-full items-center gap-3 px-1 text-left">
        <span class="shrink-0 text-orange-400">{i().add ? <Plus size={18} /> : <Sparkles size={18} />}</span>
        <span class="min-w-0 flex-1"><span class="line-clamp-3 whitespace-pre-line">{i().title}</span><Show when={i().note}><span class="block truncate text-sm text-glow">{i().note}</span></Show></span>
      </button>}</Show>
      <For each={found()}>{(r) => <button type="button" onClick={() => openSaved(r.id)} class="flex min-h-12 w-full items-center gap-3 border-t border-neutral-800 px-1 text-left">
        <span class="min-w-0 flex-1 truncate">{r.type === 'med' ? r.name : r.title}</span><span class="max-w-[45%] shrink-0 truncate text-sm text-neutral-400">{detail(r)}</span>
      </button>}</For>
    </div></Show>
    <div class="safe-b flex gap-2 border-t border-neutral-800 pt-3">
      <input aria-label="Message Ember" value={text()} onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.isComposing) void send() }} placeholder="Type ya bolo…" class="min-w-0 flex-1 rounded-xl border border-neutral-700 bg-neutral-950 px-3.5 outline-none placeholder:text-neutral-500 focus:border-orange-400" />
      <Btn variant="soft" disabled={thinking() || voiceStage() === 'starting' || voiceStage() === 'transcribing'} onClick={voice} aria-label={voiceStage() === 'recording' ? 'Stop recording' : 'Voice'}>{voiceStage() === 'recording' ? <Square size={16} /> : <Mic size={18} />}</Btn>
      <Btn onClick={() => send()} disabled={thinking() || !text().trim()} aria-label="Send"><Send size={18} /></Btn>
    </div>
    <Editor rec={edit()} expectedUpdatedAt={editExisting() ? edit()?.updatedAt : undefined} onClose={() => setEdit(null)} />
  </div>
}

const taskLabel = ({ choices: [task], change }: TaskPlan) => change.kind === 'reschedule' ? `${task.title} → ${fmtWhen(change.due)}` : `${task.title}: done`
const recordLabel = ({ matches: [record], action }: RecordActionPlan) => action.operation === 'rename' ? `${recordName(record)} → ${action.value}` : `${recordName(record)}: note mein joda`
const repayLabel = (plan: RepayPlan) => `${plan.kind === 'lent' ? `${plan.person} → tum` : `Tum → ${plan.person}`}: ₹${plan.amount}`

/** A reply as one line, for the live answer over the box. */
function ideaOf(r: AssistantReply) {
  const [p, more] = r.proposals
  if (p && !more) return {
    add: true, title: `${TYPE_LABEL[p.type]}: ${String(p.fields.title ?? p.fields.name ?? '')}`,
    note: p.fields.every ? everyLabel(p.fields.every as Every) : typeof p.fields.due === 'number' ? fmtWhen(p.fields.due) : typeof p.fields.amount === 'number' ? `₹${p.fields.amount}` : p.type === 'item' ? String(p.fields.place ?? '') : '',
  }
  if (more) return { add: true, title: r.proposals.map((x) => String(x.fields.title ?? x.fields.name ?? '')).join('\n'), note: `${r.proposals.length} cheezein` }
  const did = r.taskPlan?.choices.length === 1 ? taskLabel(r.taskPlan) : r.repayPlan ? repayLabel(r.repayPlan)
    : r.recordPlan?.matches.length === 1 && (r.recordPlan.action.operation === 'rename' || r.recordPlan.action.operation === 'append_note') ? recordLabel(r.recordPlan)
    : r.settings?.length ? r.settings.map((x) => `${x.key}: ${x.value}`).join(', ') : r.text
  return { add: false, title: did, note: '' }
}

function RecordActionCard(props: { plan: RecordActionPlan; onEdit: (record: AnyRecord) => void }) {
  const { matches, action, total } = props.plan
  const isEditor = action.operation === 'find' || action.operation === 'edit'
  const [chosen, setChosen] = createSignal(matches.length === 1 ? matches[0] : undefined)
  const [applied, setApplied] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let pending = false
  return <Show when={matches.length}>
    <Show when={!isEditor && chosen()} fallback={<Card class="mt-2 space-y-2 bg-neutral-950">
      <For each={matches}>{(record) => <Btn variant="soft" class="block w-full text-left" onClick={() => {
        if (!isEditor) { setChosen(record); return }
        try { props.onEdit(currentActionRecord(record)) } catch (error) { toastErr(error) }
      }}>{recordName(record)} · {TYPE_LABEL[record.type]}</Btn>}</For>
      <Show when={total > matches.length}><p class="text-xs text-neutral-400">Pehle {matches.length} results. Baaki ke liye search thoda specific karo.</p></Show>
    </Card>}>{(c) => <Card class="mt-2 bg-neutral-950">
      <div class="font-medium">{recordName(c())} · {TYPE_LABEL[c().type]}</div>
      <div class="mt-1 whitespace-pre-wrap break-words text-sm text-neutral-400">{action.operation === 'trash' ? 'Trash mein move karo' : action.operation === 'rename' ? `Naya naam — ${action.value}` : `Note mein append — ${action.value}`}</div>
      <Show when={!applied()} fallback={<div class="mt-2 text-xs text-orange-300" role="status">✓ Change saved</div>}><div class="mt-3 flex flex-wrap gap-2">
        <Btn disabled={busy()} onClick={async () => {
          if (pending) return
          pending = true
          setBusy(true)
          try { await applyRecordAction(c(), action); setApplied(true) }
          catch (error) { toastErr(error) }
          finally { pending = false; setBusy(false) }
        }}>{action.operation === 'trash' ? 'Move to Trash' : 'Confirm change'}</Btn>
        <Show when={matches.length > 1}><Btn variant="ghost" disabled={busy()} onClick={() => setChosen(undefined)}>Choose another</Btn></Show>
      </div></Show>
    </Card>}</Show>
  </Show>
}

async function saveRepay(plan: RepayPlan) {
  const current = plan.entries.map((x) => useVault.getState().records[x.id] as typeof x)
  for (const x of applyRepayment(current, plan.amount)) await useVault.getState().save(x)
}

/** Gemma understood the request differently from the rules: both stand side by side, one tap picks. */
function SecondOpinionCard(props: { alt: AssistantReply; chose?: 'gemma' | 'first'; onChoose: (which: 'gemma' | 'first') => void }) {
  const steps = () => [
    ...(props.alt.agentPlan?.changes.map((c) => c.label) ?? []),
    ...props.alt.proposals.map((p) => `+ ${TYPE_LABEL[p.type]}: ${String(p.fields.title ?? p.fields.name ?? '')}${p.type === 'task' && typeof p.fields.due === 'number' ? `, ${fmtWhen(p.fields.due)}` : typeof p.fields.amount === 'number' ? `, ₹${p.fields.amount}` : ''}`),
    ...(props.alt.settings?.map((x) => `${x.key} → ${x.value}`) ?? []),
  ]
  const onlyWords = () => !steps().length && !props.alt.runs
  return <Card class="mt-2 border-neutral-700 bg-neutral-900">
    <div class="flex items-center gap-1 text-xs font-medium text-glow"><Cpu size={12} />Gemma ne alag samjha</div>
    <Show when={steps().length} fallback={<div class="mt-1 text-sm">{props.alt.text}</div>}>
      <ul class="mt-1 space-y-1 text-sm"><For each={steps()}>{(label) => <li>{label}</li>}</For></ul>
    </Show>
    <Show when={!props.chose} fallback={<div class="mt-2 text-sm text-neutral-500">{props.chose === 'gemma' ? '✓ Gemma wala chuna' : '✓ Pehla wala rakha'}</div>}>
      <div class="mt-2 flex flex-wrap gap-2"><Btn class="px-3 py-1.5" onClick={() => props.onChoose('gemma')}>{onlyWords() ? 'Sawaal tha, card hatao' : 'Gemma wala karo'}</Btn>
        <Btn variant="soft" class="px-3 py-1.5" onClick={() => props.onChoose('first')}>Pehla sahi hai</Btn></div>
    </Show>
  </Card>
}

/** What is left of Gemma's plan after Ember made the rest: moving to Trash, which waits for a yes. */
function AgentPlanCard(props: { plan: AgentPlan }) {
  const [state, setState] = createSignal<'ask' | 'done' | 'cancelled'>('ask')
  let busy = false
  const run = async () => {
    if (busy) return
    busy = true
    try {
      const n = await applyPlan(props.plan.changes)
      setState('done'); toast(n === 1 ? 'Change saved' : `${n} changes saved`)
    } catch (e) { toastErr(e) } finally { busy = false }
  }
  return <Card class="mt-2 border-orange-400/30 bg-neutral-900">
    <div class="text-xs font-medium text-glow">Plan</div>
    <ul class="mt-1 space-y-1 text-sm"><For each={props.plan.changes}>{(c) => <li>{c.label}</li>}</For></ul>
    {state() === 'done' ? <div class="mt-2 text-sm font-medium text-sage">✓ Ho gaya</div>
      : state() === 'cancelled' ? <div class="mt-2 text-sm text-neutral-500">Kuch nahi badla</div>
      : <div class="mt-2 flex gap-2"><Btn class="px-3 py-1.5" onClick={run}><Check size={14} class="mr-1 inline" />Confirm{props.plan.changes.length > 1 ? ` all (${props.plan.changes.length})` : ''}</Btn>
        <Btn variant="soft" class="px-3 py-1.5" onClick={() => setState('cancelled')}>Cancel</Btn></div>}
  </Card>
}

function RepayCard(props: { plan: RepayPlan }) {
  const [saved, setSaved] = createSignal(false)
  let busy = false
  const plan = props.plan
  const save = async () => {
    if (busy) return
    busy = true
    try {
      await saveRepay(plan)
      setSaved(true); toast('Hisaab update ho gaya')
    } catch (e) { toastErr(e) } finally { busy = false }
  }
  const left = plan.open - plan.amount
  return <Card class="mt-2 border-orange-400/30 bg-neutral-900">
    <div class="text-xs font-medium text-glow">Paise wapas</div>
    <div class="font-medium">{plan.kind === 'lent' ? `${plan.person} → tum` : `Tum → ${plan.person}`}: ₹{plan.amount}</div>
    <div class="mt-1 text-sm text-neutral-400">{left > 0 ? `Baaki ₹${left}` : 'Poora settle'}</div>
    <Show when={!saved()} fallback={<div class="mt-2 text-sm font-medium text-sage">✓ Saved</div>}><Btn class="mt-2 px-3 py-1.5" onClick={save}><Check size={14} class="mr-1 inline" />Save</Btn></Show>
  </Card>
}

/** Interval reminder: shows when it rings, and asks for the hours when none were said. */
function EveryChoice(props: { every: Every; onPick: (w: { from: string; to: string }) => void }) {
  return <Show when={!props.every.from} fallback={<div class="mt-1 text-sm font-medium text-orange-300">{everyLabel(props.every)}</div>}><div class="mt-1">
    <div class="text-sm font-medium text-orange-300">{everyLabel(props.every)}. Kab se kab tak?</div>
    <div class="mt-2 flex flex-wrap gap-2">
      <Btn variant="soft" class="px-3 py-1.5" onClick={() => props.onPick(DAY_WINDOW)}>8 am–10 pm</Btn>
      <Btn variant="soft" class="px-3 py-1.5" onClick={() => props.onPick(ALL_DAY)}>24 ghante</Btn>
    </div>
  </div></Show>
}

function proposalDetails(p: Proposal) {
  if (p.type === 'note') return String(p.fields.body ?? '')
  if (p.type === 'item') return String(p.fields.place || 'Add the place before saving')
  return p.summary
}

function TaskChangeCard(props: { plan: TaskPlan }) {
  const plan = props.plan
  const [chosen, setChosen] = createSignal(plan.choices.length === 1 ? plan.choices[0] : undefined)
  const [applied, setApplied] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let pending = false
  return <Show when={chosen()} fallback={<Card class="mt-2 space-y-2 bg-neutral-950">
    <For each={plan.choices}>{(task) => <Btn variant="soft" class="block w-full text-left" onClick={() => setChosen(task)}>
      {task.title} · {task.due ? fmtWhen(task.due) : 'No date'}
    </Btn>}</For>
  </Card>}>{(c) => <Card class="mt-2 bg-neutral-950">
    <div class="font-medium">{c().title}</div>
    <div class="mt-1 text-sm text-neutral-400">{plan.change.kind === 'reschedule'
      ? `${c().due ? fmtWhen(c().due!) : 'No date'} → ${fmtWhen(plan.change.due)}`
      : c().repeat !== 'none' && c().due ? 'Complete this occurrence and keep the repeat' : 'Mark as done'}</div>
    <Show when={!applied()} fallback={<div class="mt-2 text-xs text-orange-300" role="status">✓ Change saved</div>}><div class="mt-3 flex flex-wrap gap-2">
      <Btn disabled={busy()} onClick={async () => {
        if (pending) return
        pending = true
        setBusy(true)
        try { await applyTaskChange(c(), plan.change); setApplied(true) }
        catch (error) { toastErr(error) }
        finally { pending = false; setBusy(false) }
      }}>Confirm change</Btn>
      <Show when={plan.choices.length > 1}><Btn variant="ghost" disabled={busy()} onClick={() => setChosen(undefined)}>Choose another</Btn></Show>
    </div></Show>
  </Card>}</Show>
}
