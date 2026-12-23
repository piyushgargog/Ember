// The assistant: the app finds the right data first, the small on-device model
// only understands the request and phrases the answer. Everything stays on the phone.
import type { AnyRecord, Bill, Expense, ImpDate, Item, Med, Note, Task } from '../types'
import { planRepayment, type RepayPlan } from '../lib/udhaar'
import { explicitNote, parseQuick, fmtWhen, REMINDER_REQUEST, type Proposal } from '../lib/parse'
import { dateOccurrence, dayKey } from '../lib/actions'
import { llm } from './engine'
import { planTaskChange, type TaskPlan } from './taskCommands'
import { parseModelReply } from '../crypto/rust'
import { directRecordAction, explicitRecordChange, planRecordAction, recordName, type RecordActionPlan } from './recordActions'
import { spokenHinglish } from './voice'
import { AGENT_SCHEMA, AGENT_SYSTEM, asProposals, lookUp, namedIn, parseAgentTurn, planChanges, Refs, RUNS, sounds, type AgentPlan, type Run, type SettingKey, type Step } from './agent'
import { FIELDS, parseSetting, SETTING_LABEL } from './fields'

export interface AssistantReply { text: string; proposals: Proposal[]; usedModel: boolean; taskPlan?: TaskPlan; recordPlan?: RecordActionPlan; repayPlan?: RepayPlan; agentPlan?: AgentPlan; runs?: Run[]; settings?: { key: SettingKey; value: string }[]
  /** Nothing was understood well enough to do. */
  empty?: true }

const QUESTION_START = /^\s*(kya|kab|kaha|kahan|kitna|kitne|kitni|kaun|kaunsa|konsa|kaise|kyu|kyun|batao|bata|dikhao|show|list|what|when|where|how|which|who|summary)\b/i
// Greetings, thanks and chat fillers ("hi", "Hi lol", "ok thanks", "kaise ho") are not things to save.
const SMALL_TALK_WORDS = new Set(('hi hii hiii hiiii hello helo hello hey heyy heyyy hlo hola yo sup wassup namaste namaskar ' +
  'good morning afternoon evening night gm gn thanks thank you thx ty tysm shukriya dhanyawad dhanyavaad ok okay okk k kk ' +
  'hmm hm hmmm lol lmao haha hahaha hehe nice cool great awesome bye tata bro bhai dude yaar ji test testing ' +
  'there ember kaise kaisa kaisi ho hai haal kya chal raha rha sab badhiya mast how are u doing whats what up').split(' '))
const CORE_SMALL_TALK = /\b(?:hi+|hello|helo|hey+|hlo|hola|yo|sup|wassup|namaste|namaskar|gm|gn|good (?:morning|afternoon|evening|night)|thanks?|thank you|thx|tysm|ty|shukriya|dhanya?vaa?d|ok+|okay|k+|hm+|lol|lmao|(?:ha)+|(?:he)+|nice|cool|great|awesome|bye|tata|test(?:ing)?|kaise ho|kaisa hai|kya haal|how are (?:you|u))\b/i
export function isSmallTalk(input: string) {
  const plain = input.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').trim()
  if (!plain || plain.length > 40 || /\d/.test(plain)) return false
  const ws = plain.split(/\s+/)
  return ws.length <= 6 && ws.every((w) => SMALL_TALK_WORDS.has(w)) && CORE_SMALL_TALK.test(plain)
}
export const SMALL_TALK_REPLY = 'Hi! What should I remember? Try “bank tomorrow at 10 am”, “spent 250 on lunch” or “where is my passport?” Hindi and Hinglish work too.'

/** "passport kaha hai", "mummy ka birthday kab hai": asked without a question mark. "doctor se puchna kab aana hai" is a task. */
const QUESTION_END = /\b(?:kahaa?|kab|kya|kaunsa|konsa|kitn[aei])\s+(?:[a-z]+\s+){0,2}(?:hai|hain|hei|he|h|tha|thi|the|hua|hui|hue|hoga|hogi)\s*$/i
const TO_FIND_OUT = /\b(?:puch|pooch|dekh|pata|check)\w*/i
const isQuestion = (input: string) => QUESTION_START.test(input) || (QUESTION_END.test(input) && !TO_FIND_OUT.test(input) && !REMINDER_REQUEST.test(input)) || /^\s*(?:tell me|bata(?:o|na)?|mujhe bata\w*)\b/i.test(input) || ((input.includes('?') || /\b(?:kidhar|kidhr|kahan|kahaan|where)\b/i.test(input)) && !REMINDER_REQUEST.test(input))
const DURATION_HINT = /\b(?:\d{1,5}|one|two|three|four|five|six|seven|eight|nine|ten|half|ek|do|teen|chaar|paanch|das|aadha|aadhe|dedh)\b/i

// ---------- retrieval ----------
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2)
const STOP = new Set(['kya', 'hai', 'kab', 'kaha', 'kahan', 'mera', 'meri', 'mere', 'the', 'tha', 'thi', 'and', 'kitna', 'batao', 'what', 'where', 'when'])

function recordText(r: AnyRecord): string {
  switch (r.type) {
    case 'task': return `${r.title} ${r.notes ?? ''}`
    case 'note': return `${r.title} ${r.body} ${r.tags.join(' ')} ${r.checklist.map((c) => c.text).join(' ')}`
    case 'bill': return `${r.title} bill ${r.notes ?? ''}`
    case 'date': return `${r.title} ${r.kind} ${r.notes ?? ''}`
    case 'item': return `${r.title} ${r.place} ${r.notes ?? ''}`
    case 'expense': return `${r.title} ${r.category} ${r.person ?? ''} ${r.kind}`
    case 'med': return `${r.name} medicine dawai ${r.notes ?? ''}`
    case 'vault': return `${r.title} ${r.kind}` // never password/number
  }
}

export function describe(r: AnyRecord): string {
  switch (r.type) {
    case 'task': return `Task: ${r.title}${r.due ? `, due ${fmtWhen(r.due)}` : ''}${r.done ? ' (done)' : ''}${r.repeat !== 'none' ? `, repeats ${r.repeat}` : ''}`
    case 'note': return `Note: ${r.title} — ${r.body.slice(0, 200)}${r.checklist.length ? ` [checklist: ${r.checklist.map((c) => (c.done ? '✓' : '○') + c.text).join(', ')}]` : ''}`
    case 'bill': return `Bill: ${r.title}${r.amount ? ` ₹${r.amount}` : ''}, due ${fmtWhen(r.due)}, ${r.repeat}`
    case 'date': return `${r.kind}: ${r.title} on ${new Date(dateOccurrence(r)).toDateString()}`
    case 'item': return `Item "${r.title}" is kept at: ${r.place}${r.notes ? ` (${r.notes})` : ''}`
    case 'expense': return `${r.kind} ₹${r.amount} ${r.title} on ${new Date(r.at).toDateString()}${r.person ? ` (${r.person}${r.settled ? ', settled' : ''})` : ''}`
    case 'med': return `Medicine ${r.name}${r.dose ? ' ' + r.dose : ''} at ${r.times.join(', ')}${r.active ? '' : ' (stopped)'}`
    case 'vault': return `Vault entry "${r.title}" (${r.kind}) exists — open the Vault to see details`
  }
}

export function search(records: AnyRecord[], q: string, limit = 12): AnyRecord[] {
  const qw = words(q).filter((w) => !STOP.has(w)).map(sounds)
  if (!qw.length) return []
  const scored = records.filter((r) => !r.deletedAt && !r.secret && r.type !== 'vault').map((r) => {
    const t = sounds(recordText(r))
    let s = 0
    for (const w of qw) if (t.includes(w)) s += w.length > 4 ? 2 : 1
    return { r, s }
  }).filter((x) => x.s > 0)
  return scored.sort((a, b) => b.s - a.s || b.r.updatedAt - a.r.updatedAt).slice(0, limit).map((x) => x.r)
}

// ---------- facts (deterministic, used for summaries and money questions) ----------
export function facts(records: AnyRecord[], now = Date.now()) {
  const live = records.filter((r) => !r.deletedAt && !r.secret)
  const sod = new Date(now); sod.setHours(0, 0, 0, 0)
  const eod = sod.getTime() + 864e5
  const tasks = live.filter((r): r is Task => r.type === 'task' && !r.done)
  const overdue = tasks.filter((t) => t.due && t.due < sod.getTime())
  const today = tasks.filter((t) => t.due && t.due >= sod.getTime() && t.due < eod)
  const tomorrow = tasks.filter((t) => t.due && t.due >= eod && t.due < eod + 864e5)
  const bills = live.filter((r): r is Bill => r.type === 'bill' && r.remindDaysBefore >= 0 && r.due < now + 7 * 864e5).sort((a, b) => a.due - b.due)
  const dates = live.filter((r): r is ImpDate => r.type === 'date').filter((d) => dateOccurrence(d) < now + 7 * 864e5)
  const meds = live.filter((r): r is Med => r.type === 'med' && r.active)
  const k = dayKey(new Date(now))
  const medsMissed = meds.flatMap((m) => m.times.filter((t) => `${k} ${t}` <= `${k} ${new Date(now).toTimeString().slice(0, 5)}` && !m.taken[`${k} ${t}`]).map((t) => `${m.name} ${t}`))
  const monthStart = new Date(sod.getFullYear(), sod.getMonth(), 1).getTime()
  const exps = live.filter((r): r is Expense => r.type === 'expense')
  const monthSpent = exps.filter((e) => e.kind === 'spent' && e.at >= monthStart).reduce((s, e) => s + e.amount, 0)
  const todaySpent = exps.filter((e) => e.kind === 'spent' && e.at >= sod.getTime()).reduce((s, e) => s + e.amount, 0)
  const byCat: Record<string, number> = {}
  for (const e of exps) if (e.kind === 'spent' && e.at >= monthStart) byCat[e.category] = (byCat[e.category] ?? 0) + e.amount
  const lentOpen = exps.filter((e) => e.kind === 'lent' && !e.settled)
  const borrowedOpen = exps.filter((e) => e.kind === 'borrowed' && !e.settled)
  return { overdue, today, tomorrow, bills, dates, meds, medsMissed, monthSpent, todaySpent, byCat, lentOpen, borrowedOpen }
}

export function factsText(f: ReturnType<typeof facts>) {
  const L: string[] = []
  if (f.overdue.length) L.push(`Overdue tasks: ${f.overdue.map((t) => t.title).join('; ')}`)
  L.push(f.today.length ? `Today's tasks: ${f.today.map((t) => `${t.title} (${new Date(t.due!).toTimeString().slice(0, 5)})`).join('; ')}` : 'No tasks today')
  if (f.tomorrow.length) L.push(`Tomorrow: ${f.tomorrow.map((t) => t.title).join('; ')}`)
  if (f.bills.length) L.push(`Bills due this week: ${f.bills.map((b) => `${b.title}${b.amount ? ' ₹' + b.amount : ''} on ${new Date(b.due).toDateString()}`).join('; ')}`)
  if (f.dates.length) L.push(`Coming up: ${f.dates.map((d) => `${d.title} (${d.kind}) ${new Date(dateOccurrence(d)).toDateString()}`).join('; ')}`)
  if (f.medsMissed.length) L.push(`Medicines not marked taken today: ${f.medsMissed.join('; ')}`)
  L.push(`Spent today ₹${f.todaySpent}, this month ₹${f.monthSpent}${Object.keys(f.byCat).length ? ' (' + Object.entries(f.byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => `${c} ₹${v}`).join(', ') + ')' : ''}`)
  if (f.lentOpen.length) L.push(`Money others owe the user (user lent it; say "X owes you"): ${f.lentOpen.map((e) => `${e.person} ₹${e.amount}`).join('; ')}`)
  if (f.borrowedOpen.length) L.push(`Money the user owes (user borrowed it; say "you owe X"): ${f.borrowedOpen.map((e) => `${e.person} ₹${e.amount}`).join('; ')}`)
  return L.join('\n')
}

// ---------- prompts ----------


const noAction = (usedModel: boolean): AssistantReply => ({
  text: 'Nothing was changed. Say which entry and what to change.', proposals: [], usedModel, empty: true,
})

function actionReply(recordPlan: RecordActionPlan, usedModel: boolean): AssistantReply {
  const text = !recordPlan.total ? 'No matching entry found.'
    : recordPlan.action.operation === 'find' ? `${recordPlan.total} found.`
    : recordPlan.matches.length > 1 ? 'More than one matches. Which one?'
    : recordPlan.action.operation === 'trash' ? 'Confirm before it moves to Trash.' : 'Done.'
  return { text, proposals: [], recordPlan, usedModel }
}

const TODO_WORDS = /\b(?:karna|karni|karne|krna|krni|lana|lani|lane|lena|leni|dena|deni|jana|jaana|jaani|bharna|bharni|kharidna|kharidni|book|call|buy|get|pay|meeting|renew|submit|check|pick up|drop|send|email|remind|yaad|todo|to do|wake me|wake up|utha(?:na|dena|do)?|alarm)\b/i

// Two or more things at once ("kal dentist, 300 chai, aur gym shift karo").
/** "…, fix it" is the end of one thing, not a second one. */
const CORRECT_TAIL = /\s*,\s*(?=(?:please\s+)?(?:theek|thik|sahi|fix|correct)\b)/i
const READ_OUT = /\b(?:read|show|padh\w*|dikha\w*|suna\w*)\b/i
/** What the user's own words change in the one record they named, however Gemma read them. */
function correction(input: string, record: AnyRecord, added: Proposal[]): Omit<Step, 'ref'> | undefined {
  // "rahul ko 500 nahi 700 diye the", "700 not 500": the amount that is not there yet is the right one.
  const two = input.replace(/(\d),(\d)/g, '$1$2').match(/(\d+(?:\.\d+)?)\s*(?:rs|rupees|rupaye)?\s+(?:nahi|nahin|not)\s+(?:₹\s*)?(\d+(?:\.\d+)?)/i)
  if (two && (record.type === 'expense' || record.type === 'bill')) {
    const [a, b] = [Number(two[1]), Number(two[2])]
    if (a !== b && (record.amount === a || record.amount === b)) return { do: 'set', field: 'amount', value: String(record.amount === a ? b : a) }
  }
  // "chai 60 ki thi, theek kar do": the only number is the right amount.
  const numbers = input.replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) ?? []
  if (record.type === 'expense' && numbers.length === 1 && Number(numbers[0]) > 0 && Number(numbers[0]) !== record.amount
    && /\b(?:(?:theek|thik|sahi)\s+kar\w*|fix(?:\s+(?:it|this|that))?|correct\s+(?:it|this|that))\b/i.test(input) && !/\b(?:baje|am|pm|din|days?|tarikh|date)\b|\d(?:am|pm|:)/i.test(input)) {
    return { do: 'set', field: 'amount', value: String(Number(numbers[0])) }
  }
  // "vitamin d ab raat 9 baje leni hai": the new time of a medicine taken once a day, not a new task.
  const at = added.length === 1 && added[0].type === 'task' ? added[0].fields.due : undefined
  if (record.type === 'med' && record.active && record.times.length === 1 && typeof at === 'number' && !REMINDER_REQUEST.test(input)) {
    const time = new Date(at)
    return { do: 'set', field: 'times', value: `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` }
  }
  return undefined
}
const DAY_AFTER = /\b(?:parso|parson|day after tomorrow)\b/i
const COMPOUND = /,|\b(?:aur|and|phir|then|also)\b/i
// Changing something that already exists.
const CHANGE_WORDS = /\b(?:done|complete|completed|ho gaya|ho gya|kar liya|kr liya|paid kar\w*|mark|bhar diya|bhar diye|bhar di|hata\w*|delete|remove|badal\w*|badl\w*|change|move|shift|reschedule|postpone|cancel|settle|(?:theek|thik|sahi) kar\w*|fix|update|rename)\b/i

/** For the reminder to Gemma: what can be set on the records the user named ("r3 Wifi bill: title, amount, due, …"). */
function fieldsOf(given: AnyRecord[], refs: Refs, input: string): string {
  const named = given.filter((r): r is Exclude<AnyRecord, { type: 'vault' }> => r.type !== 'vault' && !r.secret && namedIn(r, input) && !!refs.refOf(r)).slice(0, 3)
  return named.length ? ` Fields you can set: ${named.map((r) => `${refs.refOf(r)} (${recordName(r)}): ${Object.keys(FIELDS[r.type]).join(', ')}`).join('; ')}.` : ''
}

/** For each add without a time, the part of the user's sentence about it ("call papa at 8pm") gives the time. */
function recoverTimes(proposals: Proposal[], input: string, now: Date) {
  const parts = input.split(/\s*(?:,|\band\b|\baur\b|\bphir\b)\s*/i).filter(Boolean)
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3))
  for (const p of proposals) {
    if (p.type !== 'task' || p.fields.due) continue
    const mine = words(String(p.fields.title ?? ''))
    // A time at the very start ("2:20 pe padhna aur walk") may be for every item: not guessed.
    const part = parts.slice(1).find((x) => [...words(x)].some((w) => mine.has(w)))
    const due = part ? parseQuick(part, now).fields.due : undefined
    if (typeof due === 'number') { p.fields.due = due; p.fields.remind = true; p.summary = `Task — remind ${fmtWhen(due)}` }
  }
}
const KIND_WORDS: [RegExp, 'note' | 'bill' | 'task' | 'expense' | 'date' | 'med' | 'item'][] = [
  [/\bnotes?\b/i, 'note'], [/\bbills?\b/i, 'bill'], [/\b(?:tasks?|todos?|kaam)\b/i, 'task'], [/\b(?:kharch\w*|expenses?)\b/i, 'expense'],
  [/\b(?:birthdays?|anniversar\w*|dates?|expiry)\b/i, 'date'], [/\b(?:dawai|dawa|dawaiyan|medicines?|meds?|goli)\b/i, 'med'], [/\b(?:items?|saman|samaan|cheezein)\b/i, 'item'],
]
const SPEND_Q = /\b(?:kitna|kitne|how much|total|tell|batao|bata|where|kahan|kaha|kis\w*)\b.*\b(?:kharch\w*|spent|spend\w*|expenses?)\b|\b(?:kharch\w*|spent|spend\w*|expenses?)\b.*\b(?:kitna|kitne|how much|kahan|kaha|where|batao|bata)\b/i
const UDHAAR_Q = /\b(?:udhaar|udhar|udhari|owe|owes|lena|dena|lene|dene)\b/i
function udhaarAnswer(f: ReturnType<typeof facts>) {
  const a = f.lentOpen.map((e) => `• ${e.person} owes you ₹${e.amount}`), b = f.borrowedOpen.map((e) => `• You owe ${e.person} ₹${e.amount}`)
  return [...a, ...b].join('\n') || 'Nobody owes anybody anything.'
}
// "passport wale note mein likh do …": text added to a note that exists.
const NOTE_APPEND = /\bnotes?\s+(?:mein|me|main|men|par|pe|mai)\s+(?:likh|jod|add|daal|dal)\w*/i
// A setting by name: Gemma must change it, never turn it into a task.
const SETTING_NAMED = /\b(?:night review|morning brief|monthly budget|budget|auto[- ]?read sms|phone backup)\b/i
// "rent ka amount 16000 kar do": a field of something that already exists, not a new bill.
const FIELD_WORDS = /\b(?:ka|ki|ke)\s+(?:amount|date|time|din|naam|name|title|category|repeat|priority|jagah|place|dose|due|reminder|person|kind|note|notes|body)\b|\b(?:set|change|update|make)\b.*\b(?:amount|date|time|name|title|category|repeat|priority|place|dose|due|reminder|notes?)\b.*\bto\b/i
// Jobs and settings of the app itself, never a capture.
const APP_WORDS = /\b(?:backup|sync|scan|sms\s+(?:check|padh\w*|dekh\w*)|budget|setting\w*|morning brief|night review|(?:money|tasks?|notes?|calendar|settings|today)\s+(?:dikha\w*|khol\w*|open))\b|\bopen\s+(?:money|tasks?|notes?|calendar|settings|today)\b/i
/** The user names an existing record and one of its fields. */
const EDIT_VERB = /\b(?:kar\s*do|kardo|kr\s*do|krdo|kar\s*de|repeat|pin|unpin)\b|\bab\b.*\b(?:mein|me|par|pe)\b/i
const editsExisting = (input: string, records: AnyRecord[]) => (FIELD_WORDS.test(input) && search(records, input, 3).some((r) => r.type !== 'vault' && !r.secret))
  || (EDIT_VERB.test(input) && records.some((r) => r.type !== 'vault' && !r.secret && !r.deletedAt && namedIn(r, input)))

/** Settings said plainly ("night review 10 baje", "budget 20k", "auto sms band"): read here, not guessed. */
function ruleSettings(input: string): { key: SettingKey; value: string }[] {
  const s = input.toLowerCase(), out: { key: SettingKey; value: string }[] = []
  const clock = (from: number, night: boolean) => {
    const m = s.slice(from).match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/)
    if (!m) return
    let h = Number(m[1])
    if (m[3] === 'pm' && h < 12) h += 12
    if (m[3] === 'am' && h === 12) h = 0
    if (night && !m[3] && h >= 1 && h <= 11) h += 12
    return `${String(h).padStart(2, '0')}:${m[2] ?? '00'}`
  }
  const night = s.search(/\bnight review\b|\braat ka review\b/), morning = s.search(/\bmorning brief\b|\bsubah ka brief\b/)
  if (night >= 0) { const v = clock(night, true); if (v) out.push({ key: 'nightTime', value: v }) }
  if (morning >= 0) { const v = clock(morning, false); if (v) out.push({ key: 'morningTime', value: v }) }
  const budget = s.match(/\bbudget\b\D{0,25}?(\d[\d,]*(?:\.\d+)?\s*(?:k|hazar|hazaar|lakh|lac)?)\b/)
  if (budget) out.push({ key: 'monthlyBudget', value: budget[1].trim() })
  const onOff = (at: RegExp, key: SettingKey) => {
    if (!at.test(s)) return
    if (/\b(?:band|bandh|off|stop|nahi|disable)\b/.test(s)) out.push({ key, value: 'false' })
    else if (/\b(?:chalu|on|shuru|start|enable)\b/.test(s)) out.push({ key, value: 'true' })
  }
  onOff(/\bauto[- ]?(?:read )?sms\b|\bsms auto\b/, 'smsAuto')
  onOff(/\bphone backup\b/, 'phoneBackup')
  return out
}

const RULE_RUNS: [Run, RegExp][] = [
  ['drive_backup', /\bdrive\b.*\bbackup\b|\bbackup\b.*\bdrive\b/i],
  ['backup', /\bbackup\b.*\b(?:le|lo|lelo|kar|karo|bana|banao|now|abhi)\b|\btake a backup\b|\bbackup (?:now|karo|lo)\b/i],
  ['sms_scan', /\b(?:sms|messages?)\b.*\b(?:check|scan|padh\w*|dekh\w*|read)\b|\b(?:check|scan|read)\b.*\b(?:sms|messages?)\b/i],
  ['calendar_sync', /\bcalendar\b.*\bsync\b|\bsync\b.*\bcalendar\b/i],
  ['open_money', /\bmoney\b.*\b(?:dikha\w*|khol\w*|open)\b|\b(?:open|show)\b.*\bmoney\b/i],
  ['open_tasks', /\btasks?\b.*\b(?:khol\w*|open)\b|\bopen\b.*\btasks?\b/i],
  ['open_calendar', /\bcalendar\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bcalendar\b/i],
  ['open_settings', /\bsettings?\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bsettings?\b/i],
  ['open_notes', /\bnotes\b.*\b(?:khol\w*|open)\b|\bopen\b.*\bnotes\b/i],
  ['open_today', /\btoday\b.*\b(?:khol\w*|open)\b|\bopen\b.*\btoday\b/i],
]
function ruleRuns(input: string, settings: { key: SettingKey }[]): Run[] {
  let out = RULE_RUNS.filter(([run, re]) => RUNS.includes(run) && re.test(input)).map(([run]) => run)
  // "drive pe backup" is the Drive job; "phone backup off" is a setting, not a backup.
  if (out.includes('drive_backup') || settings.some((x) => x.key === 'phoneBackup')) out = out.filter((r) => r !== 'backup')
  return out
}

/** Settings are checked before they are shown as done; a bad one is said, never applied. */
function checkSettings(list: { key: SettingKey; value: string }[]) {
  const ok: { key: SettingKey; value: string }[] = [], bad: string[] = []
  for (const x of list) { const p = parseSetting(x.key, x.value); if (typeof p === 'string') bad.push(`${SETTING_LABEL[x.key]} needs ${p}`); else ok.push(x) }
  return { ok, bad }
}

/** `gemmaFirst`: Gemma reads the request before the rules may answer it (used for its second look, see secondOpinion).
 *  `model`: who is asked when the rules are not sure; see preview. */
export async function ask(input: string, records: AnyRecord[], history: { role: string; text: string }[] = [], gemmaFirst = false, model: typeof llm = llm): Promise<AssistantReply> {
  const now = new Date()
  let quick: AssistantReply | undefined
  /** Gemma first: what the rules would answer is kept for when Gemma is missing or unreadable. */
  const byRule = (r: AssistantReply) => { if (!gemmaFirst) return true; quick ??= r; return false }
  // Hindi script: Ember's rules and Gemma both work on the Roman form ("रेंट का अमाउंट" → "rent ka amount").
  if (/\p{Script=Devanagari}/u.test(input)) input = (await spokenHinglish(input)) || input
  // Answer at once: nothing to save, and no need to wait for the model.
  if (isSmallTalk(input)) { const r: AssistantReply = { text: SMALL_TALK_REPLY, proposals: [], usedModel: false }; if (byRule(r)) return r }
  const isQ = isQuestion(input)
  const repay = isQ ? undefined : planRepayment(input, records)
  if (repay) {
    const left = repay.open - repay.amount
    const said = repay.kind === 'lent' ? `${repay.person} paid back ₹${repay.amount}.` : `You paid ${repay.person} back ₹${repay.amount}.`
    { const r: AssistantReply = { text: `${said} ${left > 0 ? `₹${left} left.` : 'All settled.'}`, proposals: [], usedModel: false, repayPlan: repay }; if (byRule(r)) return r }
  }
  if (!isQ && !explicitNote(input)) {
    const parts = input.split(/\s*(?:\n|;|\b(?:and then|aur phir)\b)\s*/i).map((part) => part.trim()).filter(Boolean)
    if (parts.length > 1 && parts.length <= 8 && parts.every((part) => !isQuestion(part) && !planTaskChange(part, records, now))) {
      { const r: AssistantReply = { text: 'Check these, then save.', proposals: parts.map((part) => parseQuick(part, now)), usedModel: false }; if (byRule(r)) return r }
    }
  }
  const plan = isQ ? undefined : planTaskChange(input, records, now)
  // The parser couldn't place it ("gym wala task"): Gemma looks for itself; the parser's hint is the offline answer.
  const parserHint = typeof plan === 'string' ? plan : undefined
  if (plan && typeof plan !== 'string') { const r: AssistantReply = { text: plan.choices.length > 1 ? 'More than one task matches. Choose one.' : 'Done.', proposals: [], usedModel: false, taskPlan: plan }; if (byRule(r)) return r }
  const note = explicitNote(input)
  if (note) { const r: AssistantReply = { text: 'Here is the note. Save it if it looks right.', proposals: [note], usedModel: false }; if (byRule(r)) return r }
  // "open settings" is a screen; "notes dikhao" still lists notes here.
  const explicitAction = APP_WORDS.test(input) && !/\bdikha\w*/i.test(input) ? undefined : directRecordAction(input.trim())
  const direct = explicitAction && planRecordAction(explicitAction, records, input)
  if (direct) { const r: AssistantReply = actionReply(direct, false); if (byRule(r)) return r }
  // Preserve the user's amounts, dates and wording for structured non-task captures.
  const original = isQ ? undefined : parseQuick(input, now)
  // Several things in one sentence, or a change to something that exists: Gemma plans it (the parser card stays the fallback).
  const forGemma = isQ || COMPOUND.test(input) || CHANGE_WORDS.test(input) || APP_WORDS.test(input) || NOTE_APPEND.test(input) || editsExisting(input, records)
  if (original && original.type !== 'task' && !forGemma) { const r: AssistantReply = { text: 'Check the details, then save.', proposals: [original], usedModel: false }; if (byRule(r)) return r }
  // "har 1 ghante …" has no single time, so it never matched the check below and went to the model,
  // which answers in words: the user got no card and no reminder.
  if (original?.fields.every && !forGemma) {
    const chosen = !!(original.fields.every as { from?: string }).from
    { const r: AssistantReply = { text: chosen ? 'Check it, then press Save.' : 'From when to when should I remind you? Choose, then press Save.', proposals: [original], usedModel: false }; if (byRule(r)) return r }
  }
  // A to-do with a time ("20 min baad oven check karna", "every monday at 10am team meeting") is a card, not a chat.
  if (original && typeof original.fields.due === 'number' && (REMINDER_REQUEST.test(input) && !CHANGE_WORDS.test(input) || (TODO_WORDS.test(input) || original.fields.repeat !== 'none') && !forGemma)) {
    { const r: AssistantReply = { text: 'Check the time, then press Save.', proposals: [original], usedModel: false }; if (byRule(r)) return r }
  }
  const hits = search(records, input)
  const f = facts(records)
  // Who owes whom is exact data: answered from the records, never in the model's words.
  if (isQ && UDHAAR_Q.test(input) && !/\b(?:aur|and)\b/i.test(input)) { const r: AssistantReply = { text: udhaarAnswer(f), proposals: [], usedModel: false }; if (byRule(r)) return r }
  // "chabi kahan hai?": where a named thing is kept is in its own record; read it out exactly.
  if (isQ && /\b(?:kahan|kahaan|kaha|kidhar|kidhr|where)\b/i.test(input)) {
    const kept = hits.filter((r): r is Item | Note => (r.type === 'item' || r.type === 'note') && namedIn(r, input)).slice(0, 3)
    if (kept.length) { const r: AssistantReply = { text: kept.map((r) => r.type === 'item' ? `📍 ${r.title}: ${r.place}` : `📝 ${r.title}: ${r.body.slice(0, 300)}`).join('\n'), proposals: [], usedModel: false }; if (byRule(r)) return r }
  }
  // Spending totals are sums: counted here, never guessed by the model.
  if (isQ && SPEND_Q.test(input) && !/\b(?:aur|and)\b.*\b(?:kar|karo|add|daal|set|bana|delete|hata|likh)\w*/i.test(input)) { const r: AssistantReply = { text: ruleAnswer(input, [], f), proposals: [], usedModel: false }; if (byRule(r)) return r }
  // Only a setting or an app job, said plainly: done here at once, no model needed.
  const saidSettings = isQ ? [] : ruleSettings(input)
  const saidRuns = isQ ? [] : ruleRuns(input, saidSettings)
  if ((saidSettings.length || saidRuns.length) && !/\b(?:aur|and|then|phir)\b|,/i.test(input) && !records.some((r) => r.type !== 'vault' && !r.secret && !r.deletedAt && r.type !== 'task' && namedIn(r, input) && !/\b(?:backup|calendar|money|settings?|notes|tasks?|sms)\b/i.test(recordName(r)))) {
    const { ok, bad } = checkSettings(saidSettings)
    if (ok.length || saidRuns.length) { const r: AssistantReply = { text: 'Done.' + (bad.length ? `\n(Not done: ${bad.join('; ')})` : ''), proposals: [], usedModel: false, ...(ok.length ? { settings: ok } : {}), ...(saidRuns.length ? { runs: saidRuns } : {}) }; if (byRule(r)) return r }
    { const r: AssistantReply = { text: `This setting was not changed: ${bad.join('; ')}`, proposals: [], usedModel: false }; if (byRule(r)) return r }
  }
  const changeRequested = !isQ && (explicitRecordChange(input) || NOTE_APPEND.test(input) || editsExisting(input, records)) && !REMINDER_REQUEST.test(input)
  const refs = new Refs()
  // "mere notes padh ke batao": the kind is named but no record is, so search finds nothing. Show that kind up front.
  const kindRows = KIND_WORDS.filter(([re]) => re.test(input)).flatMap(([, kind]) => lookUp(records, { kind, when: kind === 'task' || kind === 'bill' ? 'open' : undefined }, now.getTime(), 12))
  const given = [...new Map([...hits, ...kindRows].map((r) => [r.id, r])).values()]
  const shown = refs.show(given.filter((r): r is Exclude<AnyRecord, { type: 'vault' }> => r.type !== 'vault' && !r.secret), changeRequested)
  // On its second look Gemma also gets the names of what is open, so "kiraya 17000 ho gaya" can find Rent.
  const others = gemmaFirst ? OPEN_KINDS.flatMap((kind) => lookUp(records, { kind, when: 'open' }, now.getTime(), 3)).filter((r) => !given.some((g) => g.id === r.id)) : []
  // For a question it needs what they say, not just their names: with names alone it made a birthday up.
  const listed = [given.length ? shown : '', others.length ? refs.show(others, changeRequested || !ASKS.test(input)) : ''].filter(Boolean).join('\n')
  const convo = history.slice(-6).map((m) => `${m.role === 'user' ? 'User' : 'Ember'}: ${m.text}`).join('\n')
  let prompt = `Today is ${now.toString().slice(0, 21)}.\nDATA:\n${factsText(f)}\n${listed ? 'Records for this request:\n' + listed : ''}\n\n${convo ? 'Recent chat:\n' + convo + '\n\n' : ''}User: ${input}`

  // Jobs run only when the user named them: Gemma never starts a scan or backup on its own here.
  const asked = (r: Run) => ({ sms_scan: /\b(?:sms|message|bank)\w*/i, backup: /\bbackup\b/i, drive_backup: /\bdrive\b/i, calendar_sync: /\bcalendar\b/i }[r as string] ?? new RegExp(`\\b${r.slice(5).replace(/s$/, '')}`, 'i')).test(input)

  try {
    let lastLook = '', retried = false, nudged = false
    // Gemma may look at records up to three times before it answers.
    for (let round = 0; round < 4; round++) {
      const out = await model(AGENT_SYSTEM, prompt, 512, false, AGENT_SCHEMA)
      if (!out) break
      const turn = parseAgentTurn(out)
      // A small model sometimes slips out of the format: tell it once and let it answer again.
      if (!turn && !retried) {
        retried = true; round--
        prompt += `\n${out.slice(0, 300)}\nThat answer could not be read. Answer again with ONE JSON object exactly in the format above, nothing else.`
        continue
      }
      // Unreadable twice: what the user's own words said plainly (a setting, a job) still happens.
      if (!turn && (saidSettings.length || saidRuns.length)) {
        const { ok, bad } = checkSettings(saidSettings)
        return { text: 'Done.' + (bad.length ? `\n(Not done: ${bad.join('; ')})` : ''), proposals: [], usedModel: true, ...(ok.length ? { settings: ok } : {}), ...(saidRuns.length ? { runs: saidRuns } : {}) }
      }
      if (!turn && quick) return quick
      if (!turn) return legacyReply(out, input, isQ, changeRequested, original, records, now)
      // Asked to change something, Gemma said "done" but changed nothing: remind it once.
      if (changeRequested && !nudged && !turn.look && !turn.change?.length && !turn.add?.length && !turn.setting?.length && !turn.run?.some(asked)) {
        nudged = true; round--
        prompt += `\n${out.slice(0, 300)}\nYou changed nothing, but the user asked to change a record listed above. Put that step in "change" (for a field use {"do":"set","ref":"r1","field":"…","value":"…"}).${fieldsOf(given, refs, input)} Answer again with ONE JSON object.`
        continue
      }
      if (turn.look) {
        if (round === 3) break
        lastLook = refs.show(lookUp(records, turn.look), changeRequested)
        prompt += `\n${JSON.stringify({ look: turn.look })}\nRESULT:\n${lastLook}`
        continue
      }
      // Gemma's short refs ("note r1") are shown to the user by the record's name.
      // Gemma's short refs ("note r1") and job names ("open_money") are shown to the user in plain words.
      const SCREEN: Record<string, string> = { open_today: 'Today', open_tasks: 'Tasks', open_money: 'Money', open_notes: 'Notes', open_calendar: 'Calendar', open_settings: 'Settings', sms_scan: 'SMS check', backup: 'backup', drive_backup: 'Drive backup', calendar_sync: 'Calendar sync' }
      const named = (t?: string) => (t ?? '').replace(/\b(?:note |task |bill )?r(\d{1,3})\b/gi, (m, n) => { const rec = refs.get(`r${n}`); return rec ? recordName(rec) : m })
        .replace(/\b(?:open|sms|drive|calendar)_[a-z]+\b/g, (m) => SCREEN[m] ? `${SCREEN[m]}${m.startsWith('open_') ? ' screen' : ''}` : m)
      let proposals = isQ ? [] : asProposals(turn.add ?? [], now)
      // "night review 10 baje kar do" is a setting; a new task in its place would be wrong.
      if (SETTING_NAMED.test(input) && !turn.setting?.length && proposals.length && !turn.change?.length) {
        return { text: 'I did not understand that setting. Try "set night review to 22:00", or change it in Settings.', proposals: [], usedModel: true }
      }
      // A single missing time can be recovered from the original request; with several adds we can't tell whose it is.
      // Several adds: a time Gemma dropped ("call papa at 8pm") is taken back from the user's own words for that item.
      if (proposals.length > 1) recoverTimes(proposals, input, now)
      const one = proposals.length === 1 ? proposals[0] : undefined
      if (one?.type === 'task' && !one.fields.due && original?.type === 'task' && typeof original.fields.due === 'number') {
        one.fields.due = original.fields.due; one.fields.remind = true
        one.summary = `Task — remind ${fmtWhen(original.fields.due)}`
      }
      let steps: Step[] = turn.change ?? []
      const mine = given.filter((r): r is Exclude<AnyRecord, { type: 'vault' }> => r.type !== 'vault' && !r.secret && namedIn(r, input))
      const own = isQ || COMPOUND.test(input.replace(CORRECT_TAIL, '')) || mine.length !== 1 ? undefined : correction(input, mine[0], proposals)
      if (own && refs.refOf(mine[0])) { steps = [{ ...own, ref: refs.refOf(mine[0])! }]; proposals = [] }
      if (!isQ && proposals.length && !steps.length) {
        const named1 = given.filter((r): r is Exclude<AnyRecord, { type: 'vault' }> => r.type !== 'vault' && !r.secret && namedIn(r, input))
        const notes = named1.filter((r) => r.type === 'note')
        const ref = (r: (typeof named1)[number]) => refs.refOf(r) ?? ''
        // "add milk to groceries note": Gemma made a new item; it belongs in that note.
        if (notes.length === 1 && /\bnotes?\b/i.test(input) && /\b(?:add|jod\w*|likh\w*|daal\w*|dal)\b/i.test(input) && ref(notes[0])) {
          const title = sounds(recordName(notes[0]))
          steps = (turn.add ?? []).map((a) => ({ do: 'append' as const, ref: ref(notes[0]), value: a.split(/\s+/).filter((w) => !['to', 'in', 'into', 'mein', 'me', sounds('my'), 'the', 'note', title].includes(sounds(w))).join(' ').replace(/\s+(?:likh|daal|dal|jod|add)o?(?:\s+(?:do|de|dena|lo))?$/i, '') || a }))
          proposals = []
        } else if (changeRequested) {
          // A change was asked, so a new card in its place would be wrong. A time for the one named task is a move.
          const timed = named1.filter((r) => r.type === 'task' || r.type === 'bill')
          if (timed.length === 1 && proposals.length === 1 && typeof proposals[0].fields.due === 'number' && ref(timed[0])) steps = [{ do: 'move', ref: ref(timed[0]), when: input }]
          proposals = []
        }
      }
      // "…aur uske notes mein likho ki pan card le jaana", written by Gemma as a new item "Bank KYC: pan card le jaana": it is text for that record.
      if (!isQ && steps.length && /\b(?:notes?|likh\w*|write)\b/i.test(input)) {
        for (const a of turn.add ?? []) {
          const m = a.match(/^([^:]{0,79}[^:\d]):\s*(\S[\s\S]*)$/)
          const step = m && steps.find((x) => { const r = refs.get(x.ref); return r && namedIn(r, m[1]) })
          if (m && step && !steps.some((x) => x.ref === step.ref && (x.do === 'append' || /^(?:notes?|body|text)$/i.test(x.field ?? '')))) steps = [...steps, { do: 'append', ref: step.ref, value: m[2] }]
        }
      }
      // "gym parso 7 baje kar do": a day the user said is never swapped for another one by Gemma.
      const otherDay = steps.length === 1 && steps[0].do === 'move' && !COMPOUND.test(input) && DAY_AFTER.test(input) && !DAY_AFTER.test(steps[0].when ?? '')
      if (otherDay) steps = [{ ...steps[0], when: input }]
      const plan = isQ ? undefined : planChanges(steps, refs, input, now)
      // "rahul ko 500 nahi 700 diye the": one plain sentence that changed something holds no new thing as well.
      if (plan?.changes.length && !COMPOUND.test(input) && plan.changes.every((c) => namedIn(c.record, input))) proposals = []
      // "chai wala 150 ka tha, theek kar do": a new card naming the very record being corrected is a duplicate of the change.
      if (changeRequested && plan?.changes.length && proposals.length) {
        const changed = plan.changes.map((c) => c.record)
        const extra = new Set((turn.add ?? []).filter((a) => changed.some((r) => namedIn(r, a))))
        proposals = proposals.filter((_, i) => !extra.has((turn.add ?? [])[i]))
      }
      const agentPlan = plan?.changes.length ? plan : undefined
      let skipped = plan?.skipped.length ? `\n(Not done: ${plan.skipped.join('; ')})` : ''
      const wanted = [...new Set([...(turn.run?.filter(asked) ?? []), ...saidRuns])]
      const runs = wanted.length ? wanted : undefined
      // Settings read from the user's own words win over Gemma's reading of them; every one is checked.
      const merged = [...saidSettings, ...(isQ ? [] : turn.setting ?? []).filter((x) => !saidSettings.some((y) => y.key === x.key))]
      const checked = checkSettings(merged)
      const settings = checked.ok.length ? checked.ok : undefined
      const badSettings = checked.bad.length ? `\n(Not done: ${checked.bad.join('; ')})` : ''
      skipped += badSettings
      // A setting by name that Gemma didn't set is never turned into a task card.
      if (SETTING_NAMED.test(input) && !settings && !agentPlan && !isQ) return { text: 'I did not understand that setting. Try "set night review to 22:00", or change it in Settings.', proposals: [], usedModel: true, runs }
      // Gemma only chatted: fall back to the parser's card for anything that clearly is a capture.
      if (!gemmaFirst && !proposals.length && !agentPlan && !runs && !settings && !isQ && original && !changeRequested && !CHANGE_WORDS.test(input)
        && (TODO_WORDS.test(input) || original.type !== 'task' || original.fields.due !== undefined || original.fields.every)) {
        return { text: 'Check it, then press Save.', proposals: [original], usedModel: true }
      }
      // "read my groceries note": "I read it" is no answer, the note itself is.
      const note = !agentPlan && !proposals.length && !settings && (runs ?? []).every((x) => x === 'open_notes') && READ_OUT.test(input) ? mine.filter((r) => r.type === 'note') : []
      if (note.length === 1 && note[0].type === 'note') {
        const inside = [note[0].body.trim(), ...note[0].checklist.map((c) => `${c.done ? '✓' : '○'} ${c.text}`)].filter(Boolean).join('\n')
        if (inside && !named(turn.reply).toLowerCase().includes(inside.slice(0, 20).toLowerCase())) return { text: `${recordName(note[0])}\n${inside}`, proposals: [], usedModel: true }
      }
      // Never let a "done!" stand when nothing was actually proposed.
      // Never let "done!" stand when nothing was changed.
      if (!agentPlan && !proposals.length && !settings && !runs && !isQ && (changeRequested || turn.change?.length)) return skipped ? { ...noAction(true), text: `Nothing was changed.${skipped}` } : noAction(true)
      return { text: (agentPlan?.changes.some((c) => c.step.do === 'trash') ? 'Delete this? Confirm below.' : (otherDay || own ? '' : named(turn.reply)) || 'Done.') + skipped, proposals, usedModel: true, agentPlan, runs, settings }
    }
    // Gemma only kept looking: a question is answered from the records, never with raw search lines.
    if (lastLook && isQ) return { text: lastLook === 'nothing found' ? ruleAnswer(input, given, f) : `Found:\n${lastLook.split('\n').map((l) => '• ' + l.replace(/^r\d+ /, '')).join('\n')}`, proposals: [], usedModel: true }
    if (lastLook) return { text: lastLook === 'nothing found' ? 'Nothing found.' : `Found:\n${lastLook.split('\n').map((l) => '• ' + l.replace(/^r\d+ /, '')).join('\n')}`, proposals: [], usedModel: true }
  } catch (e) { console.warn('LLM failed, using rules', e) }

  // ---- Offline rules fallback (web, or model not downloaded) ----
  if (quick) return quick
  if (parserHint) return { text: parserHint, proposals: [], usedModel: false }
  if (changeRequested) return noAction(false)
  if (!isQ) {
    const p = parseQuick(input, now)
    return { text: `${p.summary}. Save it?`, proposals: [p], usedModel: false }
  }
  return { text: ruleAnswer(input, hits, f), proposals: [], usedModel: false }
}

const OPEN_KINDS = ['bill', 'med', 'expense', 'item', 'date', 'task', 'note'] as const
const ASKS = /\?|\b(?:kya|kab|kaha\w*|kidhar|kidhr|kitn[aei]|kaun\w*|kons[aei]|kaise|kyu\w*|what|when|where|how|which|who|why)\b/i
const minute = (v: unknown) => typeof v === 'number' ? Math.round(v / 60e3) : undefined

/** The same new thing: kind of record, amount and time agree. A detail Gemma left out is not a disagreement. */
function sameCard(mine: Proposal, hers: Proposal) {
  if (mine.type !== hers.type) return false
  const a = mine.fields, b = hers.fields
  return (b.kind === undefined || a.kind === b.kind) && (b.amount === undefined || a.amount === b.amount) && (b.due === undefined || minute(a.due) === minute(b.due))
}

/** Whether Gemma's changes do what the rules already did. */
function sameChange(quick: AssistantReply, changes: AgentPlan['changes']) {
  const on = (ids: string[], ok: (c: AgentPlan['changes'][number]) => boolean) => changes.every((c) => ids.includes(c.record.id) && ok(c))
  const time = (c: AgentPlan['changes'][number]) => minute(c.due ?? (c.patch as { due?: number } | undefined)?.due)
  if (quick.repayPlan) return on(quick.repayPlan.entries.map((e) => e.id), () => true) // the exact sum is the rules' job
  if (quick.taskPlan) {
    const { change, choices } = quick.taskPlan
    return on(choices.map((t) => t.id), (c) => change.kind === 'complete' ? c.step.do === 'complete' : time(c) === minute(change.due))
  }
  if (quick.recordPlan) {
    const does = { rename: ['rename', 'set'], append_note: ['append', 'set'], trash: ['trash'] }[quick.recordPlan.action.operation as string] ?? []
    return on(quick.recordPlan.matches.map((r) => r.id), (c) => does.includes(c.step.do))
  }
  return false
}

/**
 * The rules answered at once; Gemma now reads the same request on its own. Returns what it understood only when that is
 * something else, for the user to choose. Sums, settings and app jobs said plainly are exact and get no second look.
 * `records` are the ones from before the rules' change.
 */
export async function secondOpinion(input: string, records: AnyRecord[], history: { role: string; text: string }[], quick: AssistantReply): Promise<AssistantReply | undefined> {
  if (quick.usedModel || !(quick.proposals.length || quick.taskPlan || quick.repayPlan || (quick.recordPlan && quick.recordPlan.action.operation !== 'find'))) return
  let gemma = await ask(input, records, history, true)
  if (!gemma.usedModel || gemma.empty) return
  // Someone's udhaar, a birthday or a thing's place is that one only if its name was said: "papa ka birthday" is never Mom's.
  // A bill, task or medicine may be meant by other words ("kiraya" is Rent), but not to rename it or write in its notes.
  const writes = (s: Step) => s.do === 'rename' || s.do === 'append' || /^(?:title|name|notes?|body|text)$/i.test(s.field ?? '')
  // When both made the same new card, a change to some other unnamed record on top of it is a stray.
  const sameCards = quick.proposals.length > 0 && quick.proposals.length === gemma.proposals.length && quick.proposals.every((p, i) => sameCard(p, gemma.proposals[i]))
  const changes = (gemma.agentPlan?.changes ?? []).filter((c) => namedIn(c.record, input) || (!sameCards && !['expense', 'date', 'item'].includes(c.record.type) && !writes(c.step)))
  if (gemma.agentPlan && changes.length !== gemma.agentPlan.changes.length) gemma = { ...gemma, agentPlan: changes.length ? { ...gemma.agentPlan, changes } : undefined }
  if (changes.length) return !gemma.proposals.length && sameChange(quick, changes) ? undefined : gemma
  if (gemma.proposals.length) {
    return sameCards || !quick.proposals.length ? undefined : gemma
  }
  if (gemma.settings || gemma.runs) return gemma
  // Only words: worth showing when the user asked something and got a card instead of an answer.
  return quick.proposals.length && ASKS.test(input) && gemma.text.trim() ? gemma : undefined
}

/** What the rules make of the words so far, shown while typing. Nothing is saved and Gemma is not asked. */
export const preview = (input: string, records: AnyRecord[]) => ask(input, records, [], false, async () => null)

/** Replies in the older format ({"add":…,"action":…,"reminder":…}) or plain text. */
function legacyReply(out: string, input: string, isQ: boolean, changeRequested: boolean, original: Proposal | undefined, records: AnyRecord[], now: Date): AssistantReply {
  const j = parseModelReply(out)
  // Unreadable JSON is never shown to the user as the answer.
  if (!j) return changeRequested || /[{}`]/.test(out) ? (changeRequested ? noAction(true) : { text: 'I did not understand that. Try other words.', proposals: [], usedModel: true }) : { text: out.trim(), proposals: isQ ? [] : [parseQuick(input, now)], usedModel: true }
  if (j.reminder && !isQ && DURATION_HINT.test(input)) {
    const due = Date.now() + j.reminder.afterSeconds * 1000
    return { text: 'Check the time, then press Save.', proposals: [{ type: 'task', fields: { title: j.reminder.title.trim(), due, remind: true, repeat: 'none' }, summary: `Task — remind ${fmtWhen(due)}` }], usedModel: true }
  }
  const recordPlan = j.action && (j.action.operation === 'find' || !isQ) && planRecordAction(j.action, records, input)
  if (recordPlan) return actionReply(recordPlan, true)
  if (changeRequested || (!isQ && REMINDER_REQUEST.test(input) && !j.proposals.length)) return noAction(true)
  const proposals = isQ ? [] : j.proposals.map((entry) => parseQuick(entry, now))
  if (!isQ && !proposals.length && original && TODO_WORDS.test(input)) return { text: 'Check it, then press Save.', proposals: [original], usedModel: true }
  return { text: j.reply, proposals, usedModel: true }
}

function ruleAnswer(q: string, hits: AnyRecord[], f: ReturnType<typeof facts>): string {
  const s = q.toLowerCase()
  if (/kaha|kahan|kidhar|where|rakha|rakhi/.test(s)) {
    const items = hits.filter((r): r is Item => r.type === 'item')
    if (items.length) return items.map((i) => `📍 ${i.title}: ${i.place}`).join('\n')
  }
  if (UDHAAR_Q.test(s)) return udhaarAnswer(f)
  if (/kharch|spent|spend|paisa|paise|money|kitna/.test(s)) {
    return `Spent today ₹${f.todaySpent}, this month ₹${f.monthSpent}.` + (Object.keys(f.byCat).length ? '\n' + Object.entries(f.byCat).sort((a, b) => b[1] - a[1]).map(([c, v]) => `• ${c}: ₹${v}`).join('\n') : '')
  }
  if (/bill|due|bharna/.test(s)) return f.bills.length ? f.bills.map((b) => `• ${b.title}${b.amount ? ' ₹' + b.amount : ''} — ${fmtWhen(b.due)}`).join('\n') : 'No bills due this week.'
  if (/aaj|today|summary|kya karna/.test(s)) return summaryText(f, 'morning')
  if (hits.length) return hits.slice(0, 6).map((r) => '• ' + describe(r)).join('\n')
  return 'Nothing found. Try other words, or use Search.'
}

export function summaryText(f: ReturnType<typeof facts>, when: 'morning' | 'night'): string {
  const L: string[] = [when === 'morning' ? '☀️ Good morning! Your plan for today:' : '🌙 Your day in review:']
  if (f.overdue.length) L.push(`⚠️ Pending: ${f.overdue.map((t) => t.title).join(', ')}`)
  if (when === 'morning') L.push(f.today.length ? `📝 Today: ${f.today.map((t) => t.title).join(', ')}` : '📝 No tasks today')
  else L.push(f.tomorrow.length ? `📅 Tomorrow: ${f.tomorrow.map((t) => t.title).join(', ')}` : '📅 Nothing for tomorrow')
  if (f.bills.length) L.push(`💸 Bills: ${f.bills.slice(0, 3).map((b) => `${b.title} (${new Date(b.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })})`).join(', ')}`)
  if (f.dates.length) L.push(`🎂 ${f.dates.map((d) => d.title).join(', ')}`)
  if (f.medsMissed.length) L.push(`💊 Medicines left: ${f.medsMissed.join(', ')}`)
  L.push(`💰 Today ₹${f.todaySpent}, this month ₹${f.monthSpent}`)
  return L.join('\n')
}

/** The last 7 days and the next 7: what got done, what slipped, what was spent, what is coming. */
export function weekFacts(records: AnyRecord[], now = Date.now()) {
  const live = records.filter((r) => !r.deletedAt && !r.secret)
  const since = now - 7 * 864e5, until = now + 7 * 864e5
  const tasks = live.filter((r): r is Task => r.type === 'task')
  const done = tasks.filter((t) => t.done && (t.doneAt ?? 0) >= since)
  const slipped = tasks.filter((t) => !t.done && t.due && t.due < now)
  const ahead = tasks.filter((t) => !t.done && t.due && t.due >= now && t.due < until).sort((a, b) => a.due! - b.due!)
  const spentRows = live.filter((r): r is Expense => r.type === 'expense' && r.kind === 'spent' && r.at >= since && r.at <= now)
  const byCat: Record<string, number> = {}
  for (const e of spentRows) byCat[e.category] = (byCat[e.category] ?? 0) + e.amount
  const bills = live.filter((r): r is Bill => r.type === 'bill' && r.remindDaysBefore >= 0 && r.due < until).sort((a, b) => a.due - b.due)
  const dates = live.filter((r): r is ImpDate => r.type === 'date' && dateOccurrence(r) < until)
  return { done, slipped, ahead, spent: spentRows.reduce((s, e) => s + e.amount, 0), byCat, bills, dates }
}

export function weekText(w: ReturnType<typeof weekFacts>) {
  const L: string[] = ['🗓️ Your week in review:']
  L.push(w.done.length ? `✅ ${w.done.length} done: ${w.done.slice(0, 6).map((t) => t.title).join(', ')}` : '✅ No tasks finished this week')
  if (w.slipped.length) L.push(`⚠️ Pending: ${w.slipped.slice(0, 6).map((t) => t.title).join(', ')}`)
  const top = Object.entries(w.byCat).sort((a, b) => b[1] - a[1]).slice(0, 3)
  L.push(w.spent ? `💸 Spent ₹${w.spent}${top.length ? ` (most on ${top.map(([c, v]) => `${c} ₹${v}`).join(', ')})` : ''}` : '💸 No spending recorded this week')
  if (w.ahead.length) L.push(`📝 Next week: ${w.ahead.slice(0, 6).map((t) => `${t.title} (${fmtWhen(t.due!)})`).join(', ')}`)
  if (w.bills.length) L.push(`🧾 Bills: ${w.bills.map((b) => `${b.title}${b.amount ? ' ₹' + b.amount : ''}`).join(', ')}`)
  if (w.dates.length) L.push(`🎂 ${w.dates.map((d) => d.title).join(', ')}`)
  return L.join('\n')
}

export async function smartSummary(records: AnyRecord[], when: 'morning' | 'night' | 'week'): Promise<string> {
  if (when === 'week') {
    const base = weekText(weekFacts(records))
    try {
      const out = await llm('You write a short, warm weekly review in simple English (max 8 lines, with emojis) from the DATA: wins, what slipped, spending, and one suggestion for next week. Do not invent anything.',
        `Weekly review.\nDATA:\n${base}`, 400)
      if (out) return out.trim()
    } catch { /* fall back */ }
    return base
  }
  const f = facts(records)
  const base = summaryText(f, when)
  try {
    const out = await llm(
      'You write a very short, warm daily brief in simple English (max 6 lines, with emojis) from the DATA. Do not invent anything.',
      `${when === 'morning' ? 'Morning plan' : 'Night review: what happened today, what is pending, what is tomorrow'}.\nDATA:\n${factsText(f)}`, 300)
    if (out) return out.trim()
  } catch { /* fall back */ }
  return base
}

export type { Note }
