// Reads bank SMS through the native SmsPlugin.kt (Android only) and adds expenses.
import { registerPlugin } from '@capacitor/core'
import { isBankName, isPromotional, looksLikeMoney, parseSms, senderName, type SmsExpense, type SmsMsg } from './sms'
import { llm, modelOnDevice } from '../ai/engine'
import { guessCategory } from './parse'
import { useVault, live } from '../store/vault'
import { blank } from './blank'
import { cameFrom, findSame, linked, refsIn, type PaymentFrom } from './payments'
import type { AnyRecord, Expense } from '../types'

interface SmsPlugin { checkPermissions(): Promise<{ sms: string }>; requestPermission(): Promise<{ granted: boolean }>; inbox(o: { since: number; limit: number }): Promise<{ messages: SmsMsg[] }> }
const Sms = registerPlugin<SmsPlugin>('Sms')

export async function importSms(): Promise<number> {
  const p = await Sms.requestPermission()
  if (!p.granted) throw new Error('SMS permission denied')
  const v = useVault.getState()
  // Always look back at least 3 days. A message with a wrong (future) date once pushed the
  // last-read time ahead and every SMS after it was skipped; the hash check stops duplicates.
  const since = Math.min(v.settings.smsLastRead ?? 0, Date.now() - 3 * 864e5) || Date.now() - 30 * 864e5
  const { messages } = await Sms.inbox({ since, limit: 500 })
  const newest = messages.reduce((last, m) => Number.isFinite(m.date) && m.date <= Date.now() + 60_000 ? Math.max(last, m.date) : last, since)
  // Looked for in 60 days of SMS the first time, then only in the new ones.
  const known = v.settings.ownNames, greeted = namesGreeted(known ? messages : (await Sms.inbox({ since: Date.now() - 60 * 864e5, limit: 3000 })).messages)
  if (!known || greeted.some((name) => !known.includes(name))) await v.updateSettings({ ownNames: [...new Set([...known ?? [], ...greeted])] })
  // Messages an older parser couldn't read wait in "unread": try them again with today's parser.
  const { added, skipped, unread } = await addPayments([...(v.settings.smsUnread ?? []), ...messages])
  // kept encrypted inside settings, only until the user asks Gemma about them or dismisses them
  await useVault.getState().updateSettings({ smsLastRead: newest, smsUnread: unread.slice(-50), smsScan: { at: Date.now(), read: messages.length, added, skipped } })
  return added
}

/** Turns bank SMS and emails into expenses. A payment Ember already has is joined to its entry instead of added again. */
export async function addPayments(messages: SmsMsg[]) {
  const seen = new Set<string>(), unread: SmsMsg[] = [], made = new Set<string>()
  let added = 0, matched = 0, skipped = 0
  for (const raw of messages) {
    // One odd message must never stop the rest, or the last-read time would never move on.
    try {
      const m = { ...raw, body: String(raw.body ?? ''), address: String(raw.address ?? '') }
      const e = parseSms(m)
      if (!e && !isPromotional(m.address) && looksLikeMoney(m.body) && !unread.some((u) => u.id === m.id)) unread.push(m)
      if (!e || seen.has(e.hash)) continue
      const done = await settle(e, cameFrom(m.address))
      seen.add(e.hash)
      if (done === 'joined') matched++
      else if (done !== 'known') { added++; made.add(done.id) }
    } catch { skipped++ }
  }
  // Only pairs with an entry made just now: what the user takes back out of the Trash stays.
  const own = made.size ? useVault.getState().settings.ownNames ?? [] : []
  const auto = own.length ? live(useVault.getState().records, 'expense').filter((r) => (r.source === 'sms' || r.source === 'mail') && r.updatedAt - (r.smsAt ?? r.createdAt) <= 5000) : []
  for (const pair of ownTransfers(auto, own)) if (pair.some((id) => made.has(id))) for (const id of pair) {
    await useVault.getState().trash(id)
    if (made.has(id)) added--
  }
  return { added, matched: matched + await joinTyped(), skipped, unread }
}

/** Saves one payment, or joins it to the entry it already has. Returns the id of a new entry. */
async function settle(e: SmsExpense, from: PaymentFrom, smsAt?: number): Promise<'known' | 'joined' | { id: string }> {
  const v = useVault.getState()
  const same = findSame(e, from, Object.values(v.records))
  if (!same) {
    const rec = blank('expense', { title: e.title, amount: e.amount, kind: e.kind, category: e.category, at: e.at, source: from, [from === 'sms' ? 'smsHash' : 'mailHash']: e.hash, ...(e.refs?.length ? { payRefs: e.refs } : {}), ...(smsAt ? { smsAt } : {}) })
    await v.save(rec)
    return { id: rec.id }
  }
  const more = linked(same, e, from)
  if (same.deletedAt || !more) return 'known'
  const own = (same.source === 'sms' || same.source === 'mail') && !editedByUser(same)
  // The SMS named only the bank and the email names the shop, or the other way round.
  const better = own && isBankName(same.title) && !isBankName(e.title) ? { title: e.title, category: e.category } : {}
  const now = Date.now()
  await v.save({ ...same, ...more, ...better, ...(own ? { smsAt: now, updatedAt: now - 1 } : {}) })
  // Only its payment number was missing: the message itself was already here.
  return (from === 'sms' ? same.smsHash : same.mailHash) ? 'known' : 'joined'
}

/** The user typed an expense after its SMS or email had already made one: the user's words stay, the other goes to Trash. */
async function joinTyped(): Promise<number> {
  const all = () => live(useVault.getState().records, 'expense')
  let joined = 0
  for (const typed of all()) {
    if (typed.source === 'sms' || typed.source === 'mail' || typed.smsHash || typed.mailHash || Date.now() - typed.createdAt > 2 * 864e5) continue
    const made = all().filter((r): r is Expense => (r.source === 'sms' || r.source === 'mail') && r.createdAt <= typed.createdAt && !editedByUser(r))
    const kind = typed.kind === 'spent' || typed.kind === 'lent' ? 'spent' : 'income'
    const other = made.filter((r) => findSame({ amount: r.amount, kind, title: r.title, at: r.at, hash: '' }, 'sms', [typed]) && r.kind === kind).sort((a, b) => Math.abs(a.at - typed.at) - Math.abs(b.at - typed.at))[0]
    if (!other) continue
    const { smsHash, mailHash, payRefs } = other
    await useVault.getState().save({ ...typed, ...(smsHash ? { smsHash } : {}), ...(mailHash ? { mailHash } : {}), ...(payRefs ? { payRefs } : {}) })
    // Its messages belong to the typed entry now, so the one in the Trash claims nothing more.
    await useVault.getState().save({ ...other, smsHash: undefined, mailHash: undefined, payRefs: undefined, deletedAt: Date.now() })
    joined++
  }
  return joined
}

/** Notes a failed check, so Settings can say why nothing was added. */
export async function noteSmsError(err: unknown) {
  const v = useVault.getState()
  if (v.status !== 'unlocked') return
  await v.updateSettings({ smsScan: { at: Date.now(), error: err instanceof Error ? err.message : String(err) } }).catch(() => null)
}

/** True when the user already let Ember read SMS, without asking again. */
export async function smsAllowed() {
  try { return (await Sms.checkPermissions()).sms === 'granted' } catch { return false }
}

const REPAIR = 4
// The first correction (0.1.5.2, from 15 Dec 2026) saved entries without marking them as its own;
// those must not count as edited by the user.
const FIRST_REPAIR_FROM = Date.UTC(2026, 11, 15, 13, 0)
const editedByUser = (r: { createdAt: number; updatedAt: number; smsAt?: number }) =>
  r.updatedAt - (r.smsAt ?? r.createdAt) > 5000 && !(r.smsAt === undefined && r.updatedAt >= FIRST_REPAIR_FROM)
const words = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, ' ').trim()
/** "Dear Asha Rao," in a bank's or fund's SMS: the user's own name. */
export const namesGreeted = (messages: SmsMsg[]) => [...new Set(messages.filter((m) => !isPromotional(String(m.address ?? ''))).map((m) => words(String(m.body ?? '').match(/^\s*Dear\s+([A-Za-z]+(?: [A-Za-z]+){1,3}),/)?.[1] ?? '')).filter((x) => x.includes(' ') && !/customer|sir|user|member|card/.test(x)))]

/** Money the user moved between their own accounts, as pairs: it left to the name the bank greets the user by, and the same amount came in within five minutes. */
export function ownTransfers(entries: Expense[], names: string[]): [string, string][] {
  const own = new Set(names), gone = new Set<string>(), pairs: [string, string][] = []
  for (const out of entries) {
    if (out.kind !== 'spent' || !own.has(words(out.title))) continue
    const back = entries.filter((e) => e.kind === 'income' && !gone.has(e.id) && e.amount === out.amount && Math.abs(e.at - out.at) <= 5 * 60_000)
      .sort((a, b) => Math.abs(a.at - out.at) - Math.abs(b.at - out.at))[0]
    if (back) { gone.add(back.id); pairs.push([out.id, back.id]) }
  }
  return pairs
}

/**
 * Once: entries an older parser saved from SMS are read again from the phone's inbox (last 60 days)
 * and corrected: the real payee, spent or income, the amount. Scheduled autopays, offers and failed
 * payments it took for spending go to Trash (restorable for 30 days). Entries the user edited stay.
 */
export async function repairOldSmsEntries(): Promise<number> {
  const v = useVault.getState()
  if ((v.settings.smsRepaired ?? 0) >= REPAIR) return 0
  const { messages } = await Sms.inbox({ since: Date.now() - 60 * 864e5, limit: 3000 })
  const byKey = new Map(messages.map((m) => [`${m.address}|${m.date}`, m]))
  let fixed = 0
  for (const r of live(v.records, 'expense')) {
    if (r.source !== 'sms' || !r.smsHash || editedByUser(r)) continue
    const m = byKey.get(r.smsHash.slice(0, r.smsHash.lastIndexOf('|')))
    if (!m) continue
    let e: SmsExpense | null
    try { e = parseSms({ ...m, body: String(m.body ?? '') }) } catch { continue }
    if (!e) { await useVault.getState().trash(r.id); fixed++; continue }
    // The shop's name came from the email; the SMS knows only the card or the bank.
    if (isBankName(e.title) && !isBankName(r.title)) e = { ...e, title: r.title, category: r.category }
    if (e.title === r.title && e.kind === r.kind && e.amount === r.amount) continue
    const now = Date.now()
    await useVault.getState().save({ ...r, title: e.title, kind: e.kind, amount: e.amount, category: e.category, smsHash: e.hash, smsAt: now, updatedAt: now - 1 })
    fixed++
  }
  // Names the first email check cut badly.
  for (const r of live(useVault.getState().records, 'expense')) {
    if (r.source !== 'mail' || editedByUser(r)) continue
    const cut = r.title.replace(/\s+with$/i, ''), title = /^(?:famapp\.in|bank account)$/i.test(cut) ? 'FamApp' : cut
    if (!title || title === r.title) continue
    const now = Date.now()
    await useVault.getState().save({ ...r, title, smsAt: now, updatedAt: now - 1 })
    fixed++
  }
  for (const id of ownTransfers(live(useVault.getState().records, 'expense').filter((r) => (r.source === 'sms' || r.source === 'mail') && !editedByUser(r)), namesGreeted(messages)).flat()) {
    await useVault.getState().trash(id); fixed++
  }
  await useVault.getState().updateSettings({ smsRepaired: REPAIR })
  return fixed
}

const SMS_SYSTEM = `You read Indian bank / UPI SMS. Reply with ONLY JSON: {"amount": number, "kind": "spent" | "income", "merchant": string}. If the SMS is not a completed payment or credit (OTP, offer, reminder, failed), reply {"amount": 0}.`

/** Only when the user asks: let the offline model read SMS our parsers couldn't. Returns proposals to confirm. */
export async function askGemmaAboutSms(): Promise<{ msg: SmsMsg; e: SmsExpense | null }[]> {
  const list = useVault.getState().settings.smsUnread ?? []
  const out: { msg: SmsMsg; e: SmsExpense | null }[] = []
  for (const msg of list) {
    const text = await llm(SMS_SYSTEM, msg.body, 128)
    if (text === null) throw new Error('Offline AI model is not ready. Download it in Settings first.')
    let e: SmsExpense | null = null
    try {
      const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
      const amount = Number(j.amount)
      if (amount > 0) {
        const title = String(j.merchant || senderName(msg.address)).trim()
        const kind = j.kind === 'income' ? 'income' : 'spent'
        e = { amount, kind, title, category: kind === 'income' ? 'Income' : guessCategory(title), at: msg.date, hash: `${msg.address}|${msg.date}|${amount}`, refs: refsIn(msg.body) }
      }
    } catch { /* model gave no usable JSON */ }
    out.push({ msg, e })
  }
  return out
}

export async function saveSmsExpense(e: SmsExpense): Promise<string | undefined> {
  const done = await settle(e, cameFrom(e.hash), Date.now())
  return typeof done === 'object' ? done.id : undefined
}
export async function dismissUnreadSms(ids: string[]) {
  const v = useVault.getState()
  await v.updateSettings({ smsUnread: (v.settings.smsUnread ?? []).filter((m) => !ids.includes(m.id)) })
}

/** One SMS check: fix old entries once, then add new payments. A failure is noted for Settings, then thrown. */
export async function scanSms(): Promise<{ added: number; fixed: number }> {
  try {
    const fixed = await repairOldSmsEntries()
    return { added: await importSms(), fixed }
  } catch (err) {
    await noteSmsError(err)
    throw err
  }
}

/** Auto-read is on unless the user turned it off; before they ever chose, it follows the SMS permission. */
export async function smsAutoOn(stored: boolean | undefined) {
  return stored ?? (await smsAllowed())
}

const DECIDE_SYSTEM = `You read one Indian bank or UPI SMS and decide what really happened to the user's money. Reply with ONLY JSON: {"payment": true or false, "amount": number, "kind": "spent" or "income", "merchant": string}.
"payment" is true only when money actually left or reached the user's account or card. It is false for OTPs, ads and offers, cashback promises, reminders, bills due, scheduled or failed payments, balance or limit messages, and cards being activated.
"merchant" is the shop or person paid (or who paid), never the bank, an account number or a phone number. Use "" when the SMS names nobody.`

interface Decision { payment: boolean; amount: number; kind: 'spent' | 'income'; merchant: string }

/** Gemma's answer, kept only if the amount really is written in the SMS: the model may decide, never invent money. */
export function readDecision(text: string | null, body: string): Decision | null {
  if (!text) return null
  try {
    const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    if (typeof j.payment !== 'boolean') return null
    if (!j.payment) return { payment: false, amount: 0, kind: 'spent', merchant: '' }
    const amount = Number(j.amount)
    const written = body.replace(/,/g, '').match(/\d+(?:\.\d+)?/g)?.map(Number) ?? []
    if (!(amount > 0) || !written.includes(amount)) return null
    const merchant = typeof j.merchant === 'string' ? j.merchant.trim().slice(0, 60) : ''
    return { payment: true, amount, kind: j.kind === 'income' ? 'income' : 'spent', merchant: /\d{5,}|bank\b/i.test(merchant) ? '' : merchant }
  } catch { return null }
}

class ModelNotReady extends Error {}
const decide = async (m: SmsMsg) => {
  const text = await llm(DECIDE_SYSTEM, `Sender: ${m.address}\nSMS: ${m.body}`, 128)
  if (text === null) throw new ModelNotReady()
  return readDecision(text, m.body)
}

/**
 * Gemma's own pass while Ember is open: it reads the bank SMS the parser could not (and saves the
 * payments itself), then checks entries made from SMS against their SMS and fixes or trashes wrong
 * ones. A few at a time, so the phone stays quick. Entries the user edited are never touched.
 */
export interface GemmaSmsResult { added: number; fixed: number; undo: () => Promise<void> }
export async function gemmaSmsPass(limit = 6): Promise<GemmaSmsResult> {
  // Only Gemma's own changes are undone, never something the user did meanwhile.
  const before = new Map<string, AnyRecord | undefined>()
  const result: GemmaSmsResult = { added: 0, fixed: 0, undo: async () => {
    const v = useVault.getState()
    for (const [id, old] of before) { if (old) await v.save(old); else if (v.records[id]) await v.trash(id) }
  } }
  if (!(await modelOnDevice())) return result
  try { await pass(limit, before, result) } catch (e) { if (!(e instanceof ModelNotReady)) throw e }
  return result
}

async function pass(limit: number, before: Map<string, AnyRecord | undefined>, result: GemmaSmsResult) {
  let left = limit
  const unread = [...(useVault.getState().settings.smsUnread ?? [])]
  for (const m of unread.slice(0, left)) {
    const d = await decide(m)
    left--
    if (d?.payment) {
      const title = d.merchant || senderName(m.address)
      const id = await saveSmsExpense({ amount: d.amount, kind: d.kind, title, category: d.kind === 'income' ? 'Income' : guessCategory(title), at: m.date, hash: `${m.address}|${m.date}|${d.amount}`, refs: refsIn(m.body) })
      if (id) { before.set(id, undefined); result.added++ }
    }
    // Decided either way (or unreadable even for Gemma): it leaves the waiting list.
    await dismissUnreadSms([m.id])
  }
  if (left <= 0) return
  const v = useVault.getState()
  const checked = new Set(v.settings.smsAiChecked ?? [])
  const todo = live(v.records, 'expense').filter((r) => r.source === 'sms' && r.smsHash && !checked.has(r.smsHash) && !editedByUser(r)).sort((a, b) => b.at - a.at)
  if (!todo.length) return
  const { messages } = await Sms.inbox({ since: Date.now() - 60 * 864e5, limit: 3000 })
  const byKey = new Map(messages.map((m) => [`${m.address}|${m.date}`, m]))
  for (const r of todo) {
    if (left <= 0) break
    const m = byKey.get(r.smsHash!.slice(0, r.smsHash!.lastIndexOf('|')))
    checked.add(r.smsHash!)
    if (!m) continue
    left--
    const d = await decide({ ...m, body: String(m.body ?? '') })
    if (!d) continue
    const current = useVault.getState().records[r.id] as typeof r | undefined
    if (!current || current.deletedAt || editedByUser(current)) continue
    if (!before.has(r.id)) before.set(r.id, current)
    if (!d.payment) { await useVault.getState().trash(r.id); result.fixed++; continue }
    const title = d.merchant || current.title
    if (d.amount === current.amount && d.kind === current.kind && title === current.title) continue
    const now = Date.now()
    await useVault.getState().save({ ...current, amount: d.amount, kind: d.kind, title, category: d.kind === 'income' ? 'Income' : guessCategory(title), smsHash: `${m.address}|${m.date}|${d.amount}`, smsAt: now, updatedAt: now - 1 })
    checked.add(`${m.address}|${m.date}|${d.amount}`)
    result.fixed++
  }
  await useVault.getState().updateSettings({ smsAiChecked: [...checked].slice(-1500) })
}
