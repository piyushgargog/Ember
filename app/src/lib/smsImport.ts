// Reads bank SMS through the native SmsPlugin.kt (Android only) and adds expenses.
import { registerPlugin } from '@capacitor/core'
import { isPromotional, looksLikeMoney, parseSms, type SmsExpense, type SmsMsg } from './sms'
import { llm, modelOnDevice } from '../ai/engine'
import { guessCategory } from './parse'
import { useVault, live } from '../store/vault'
import { blank } from './blank'
import type { AnyRecord } from '../types'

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
  // Trashed entries count as seen, so an expense the user deleted does not come back.
  const seen = new Set(Object.values(v.records).filter((r) => r.type === 'expense').map((e) => (e as { smsHash?: string }).smsHash).filter(Boolean))
  let added = 0, skipped = 0, newest = since
  // Messages an older parser couldn't read wait in "unread": try them again with today's parser.
  const unread: SmsMsg[] = []
  for (const raw of [...(v.settings.smsUnread ?? []), ...messages]) {
    // One odd message must never stop the rest, or the last-read time would never move on.
    try {
      const m = { ...raw, body: String(raw.body ?? ''), address: String(raw.address ?? '') }
      if (Number.isFinite(m.date) && m.date <= Date.now() + 60_000) newest = Math.max(newest, m.date)
      const e = parseSms(m)
      if (!e && !isPromotional(m.address) && looksLikeMoney(m.body) && !unread.some((u) => u.id === m.id)) unread.push(m)
      if (!e || seen.has(e.hash)) continue
      await v.save(blank('expense', { title: e.title, amount: e.amount, kind: e.kind, category: e.category, at: e.at, source: 'sms', smsHash: e.hash }))
      seen.add(e.hash); added++
    } catch { skipped++ }
  }
  // kept encrypted inside settings, only until the user asks Gemma about them or dismisses them
  await useVault.getState().updateSettings({ smsLastRead: newest, smsUnread: unread.slice(-50), smsScan: { at: Date.now(), read: messages.length, added, skipped } })
  return added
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

const REPAIR = 3
// The first correction (0.1.5.2, from 15 Dec 2026) saved entries without marking them as its own;
// those must not count as edited by the user.
const FIRST_REPAIR_FROM = Date.UTC(2026, 11, 15, 13, 0)
const editedByUser = (r: { createdAt: number; updatedAt: number; smsAt?: number }) =>
  r.updatedAt - (r.smsAt ?? r.createdAt) > 5000 && !(r.smsAt === undefined && r.updatedAt >= FIRST_REPAIR_FROM)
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
    if (e.title === r.title && e.kind === r.kind && e.amount === r.amount) continue
    const now = Date.now()
    await useVault.getState().save({ ...r, title: e.title, kind: e.kind, amount: e.amount, category: e.category, smsHash: e.hash, smsAt: now, updatedAt: now - 1 })
    fixed++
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
        const title = String(j.merchant || msg.address.replace(/^[A-Z]{2}-/, '')).trim()
        const kind = j.kind === 'income' ? 'income' : 'spent'
        e = { amount, kind, title, category: kind === 'income' ? 'Income' : guessCategory(title), at: msg.date, hash: `${msg.address}|${msg.date}|${amount}` }
      }
    } catch { /* model gave no usable JSON */ }
    out.push({ msg, e })
  }
  return out
}

export async function saveSmsExpense(e: SmsExpense): Promise<string | undefined> {
  const v = useVault.getState()
  if (live(v.records, 'expense').some((x) => x.smsHash === e.hash)) return
  const rec = blank('expense', { title: e.title, amount: e.amount, kind: e.kind, category: e.category, at: e.at, source: 'sms', smsHash: e.hash, smsAt: Date.now() })
  await v.save(rec)
  return rec.id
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
      const title = d.merchant || m.address.replace(/^[A-Z]{2}-/, '').replace(/-[A-Z]$/, '')
      const id = await saveSmsExpense({ amount: d.amount, kind: d.kind, title, category: d.kind === 'income' ? 'Income' : guessCategory(title), at: m.date, hash: `${m.address}|${m.date}|${d.amount}` })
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
