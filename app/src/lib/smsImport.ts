// Reads bank SMS through the native SmsPlugin.kt (Android only) and adds expenses.
import { registerPlugin } from '@capacitor/core'
import { looksLikeMoney, parseSms, type SmsExpense, type SmsMsg } from './sms'
import { llm } from '../ai/engine'
import { guessCategory } from './parse'
import { useVault, live } from '../store/vault'
import { blank } from './blank'

interface SmsPlugin { requestPermission(): Promise<{ granted: boolean }>; inbox(o: { since: number; limit: number }): Promise<{ messages: SmsMsg[] }> }
const Sms = registerPlugin<SmsPlugin>('Sms')

export async function importSms(): Promise<number> {
  const p = await Sms.requestPermission()
  if (!p.granted) throw new Error('SMS permission denied')
  const v = useVault.getState()
  const since = v.settings.smsLastRead ?? Date.now() - 30 * 864e5
  const { messages } = await Sms.inbox({ since, limit: 500 })
  const seen = new Set(live(v.records, 'expense').map((e) => e.smsHash).filter(Boolean))
  let added = 0, newest = since
  // Messages an older parser couldn't read wait in "unread": try them again with today's parser.
  const unread: SmsMsg[] = []
  for (const m of [...(v.settings.smsUnread ?? []), ...messages]) {
    newest = Math.max(newest, m.date)
    const e = parseSms(m)
    if (!e && looksLikeMoney(m.body) && !unread.some((u) => u.id === m.id)) unread.push(m)
    if (!e || seen.has(e.hash)) continue
    await v.save(blank('expense', { title: e.title, amount: e.amount, kind: e.kind, category: e.category, at: e.at, source: 'sms', smsHash: e.hash }))
    seen.add(e.hash); added++
  }
  // kept encrypted inside settings, only until the user asks Gemma about them or dismisses them
  await useVault.getState().updateSettings({ smsLastRead: newest, smsUnread: unread.slice(-50) })
  return added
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

export async function saveSmsExpense(e: SmsExpense) {
  const v = useVault.getState()
  if (!live(v.records, 'expense').some((x) => x.smsHash === e.hash))
    await v.save(blank('expense', { title: e.title, amount: e.amount, kind: e.kind, category: e.category, at: e.at, source: 'sms', smsHash: e.hash }))
}
export async function dismissUnreadSms(ids: string[]) {
  const v = useVault.getState()
  await v.updateSettings({ smsUnread: (v.settings.smsUnread ?? []).filter((m) => !ids.includes(m.id)) })
}
