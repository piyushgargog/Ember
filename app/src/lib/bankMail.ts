// Reads bank emails from the user's own Gmail (Android builds with the owner's Google project). Read-only: Ember
// asks Google only for messages of the senders below, on this phone, and keeps nothing but the expense.
import { getMeta, setMeta } from '../db/db'
import { useVault } from '../store/vault'
import { gfetch, TooFastError } from '../sync/google'
import { MAIL } from './payments'
import { notMoney, type SmsMsg } from './sms'
import { addPayments } from './smsImport'

const API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
const DAY = 864e5
/** A sender counts with everything below it: "hdfcbank.net" covers alerts.hdfcbank.net. All Indian banks own a .bank.in name. */
export const BANK_SENDERS = [
  'bank.in', 'hdfcbank.net', 'hdfcbank.com', 'icicibank.com', 'axisbank.com', 'sbi.co.in', 'sbicard.com', 'kotak.com', 'kotak.in',
  'idfcfirstbank.com', 'yesbank.in', 'indusind.com', 'canarabank.com', 'pnb.co.in', 'bankofbaroda.com', 'bankofbaroda.co.in', 'unionbankofindia.bank', 'federalbank.co.in',
  'rblbank.com', 'aubank.in', 'indianbank.in', 'bankofindia.co.in', 'idbibank.in', 'idbi.co.in', 'hsbc.co.in', 'sc.com', 'dbs.com', 'americanexpress.com', 'aexp.com',
  'paytm.com', 'paytmbank.com', 'phonepe.com', 'famapp.in', 'fampay.in', 'jupiter.money', 'getonecard.app', 'sliceit.com', 'amazonpay.in', 'mobikwik.com', 'cred.club',
]

export const cleanSenders = (text: string) => [...new Set(text.toLowerCase().split(/[\s,;]+/).map((s) => s.replace(/^.*@/, '').replace(/[^a-z0-9.-]/g, '')).filter((s) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(s)))].slice(0, 20)

interface Part { mimeType?: string; filename?: string; body?: { data?: string }; parts?: Part[] }
interface Mail { id: string; internalDate: string; payload: Part & { headers: { name: string; value: string }[] } }

const decode = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))

function bodyOf(part: Part, type: string): string {
  if (part.mimeType === type && part.body?.data && !part.filename) return decode(part.body.data)
  for (const p of part.parts ?? []) { const found = bodyOf(p, type); if (found.trim()) return found }
  return ''
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '', rsquo: "'", ndash: '-', mdash: '-' }
/** Words out of HTML. The result is only ever read as text, never put on a page. */
const words = (html: string) => html
  .replace(/<!--[\s\S]*?-->|<(style|script|title)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<\/?(?:b|i|u|strong|em|span|font|a)\b[^>]*>/gi, '').replace(/<\/(?:p|div|tr|td|th|li|h\d)\s*>/gi, '. ').replace(/<[^>]*>/g, ' ')
  .replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 0
    return code ? (code <= 0x10ffff ? String.fromCodePoint(code) : ' ') : ENTITIES[String(name).toLowerCase()] ?? all
  })

/** Plain words of an email. */
export function mailText(payload: Part): string {
  const html = bodyOf(payload, 'text/html')
  let text = bodyOf(payload, 'text/plain')
  // Some banks send an empty text part, or one that only says "open this in a browser".
  if (html && !paymentLine(text)) text = words(html)
  // The end of a table cell ends a name, but does not part "INR" or "Merchant:" from what follows.
  return text.replace(/[\s\u00a0\u200b-\u200d\ufeff]+/g, ' ').replace(/(?:\s*\.)+(?=\s)/g, '.').replace(/(₹|\brs|\binr|:|,)\.?\s*\.\s+/gi, '$1 ').trim()
}

const MONEY = /(?:rs\.?|inr|₹)\s*[\d,]+(?:\.\d{1,2})?|\b(?:debited|credited)\s+(?:by|for|with)\s+[\d,]+/gi
const MOVED = /\b(?:debited|credited|spent|paid|sent|withdrawn|received|deposited|purchase|refund(?:ed)?|debit|credit|transaction)\b/i
const FOOTER = /\b(?:(?:the |your )?(?:available|avl\.?|total|remaining) (?:credit )?(?:limit|balance)|if (?:this|you|not)|not (?:you|done|initiated)|in case|please (?:call|do not|note|contact)|for (?:any|more|further)|to (?:block|report|dispute)|warm regards|regards|sincerely|never share|this is (?:a|an) (?:system|auto))\b/i

/** The one sentence about the payment. The rest of a bank email (offers, warnings, addresses) would only confuse. */
export function paymentLine(text: string): string | undefined {
  const card = /\bmerchant\b/i.test(text)
  // The banks' wordings, brought to the few that the SMS parser knows.
  const plain = text
    .replace(/\b(?:credit|debit) card\b/gi, 'card') // the word "credit" would look like money coming in
    .replace(/\bthank you for using\b/gi, 'spent on')
    .replace(/\b(?:has been |was )?used for (?:a |an )?(?:transaction|purchase|payment) (?:of|for)\b/gi, 'spent')
    .replace(/\btransaction amount[\s:.]*/gi, card ? 'spent ' : 'amount ')
    .replace(/\b(?:merchant(?: name)?|info)\s*[:.]+\s*/gi, 'at ')
    .replace(/\bsender\s*[:.]+\s*/gi, 'from ')
    .replace(/\bvpa\s+[\w.-]+@\w+\s*\(([^)@]{2,60})\)/gi, '$1')
    .replace(/\b(paid (?:successfully )?to\s+[^₹.]{2,50}?)\.?\s+(?=(?:₹|rs\.?|inr)\s*\d)/gi, '$1. ')
    .replace(/\s+(?:was|is) successful\b/gi, '.')
  for (const m of plain.matchAll(MONEY)) {
    const from = Math.max(0, m.index - 140)
    let before = plain.slice(from, m.index), after = plain.slice(m.index, m.index + 320)
    before = before.replace(/^.*\b(?:dear|hello|hi)\b[^,!]{0,50}[,!]\s*/i, '')
    const end = after.search(FOOTER)
    if (end > 0) after = after.slice(0, end)
    if (MOVED.test(before.slice(-120) + after.slice(0, 160))) return (before + after).trim()
  }
}

/** The sender's domain, when it is a wanted one and Gmail itself found the email to be genuine (DMARC). */
export function trustedSender(headers: { name: string; value: string }[], senders: string[]): string | undefined {
  const all = (name: string) => headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value)
  const from = all('from')
  const domain = from.length === 1 ? from[0].match(/@([a-z0-9.-]+)>?\s*$/i)?.[1].toLowerCase() : undefined
  if (!domain || !senders.some((s) => domain === s || domain.endsWith(`.${s}`))) return
  // Only the first one is Gmail's; a sender can write more of them below it.
  const check = all('authentication-results')[0] ?? ''
  return /^\s*mx\.google\.com\s*;/i.test(check) && /\bdmarc=pass\b/i.test(check) ? domain : undefined
}

/** An email as the message the SMS parser knows, or undefined when it is not about a payment. */
export function asMessage(mail: Mail, senders: string[]): SmsMsg | undefined {
  const domain = trustedSender(mail.payload.headers, senders)
  const subject = mail.payload.headers.find((h) => h.name.toLowerCase() === 'subject')?.value ?? ''
  if (!domain || notMoney(subject)) return
  const body = paymentLine(mailText(mail.payload))
  return body ? { id: MAIL + mail.id, address: MAIL + domain, body, date: Number(mail.internalDate) } : undefined
}

export const mailAuto = async () => (await getMeta<boolean>('mailAuto')) === true

/** Words of which every payment email has one, so that offers and newsletters are not even opened. */
const PAYMENT_WORDS = '{debited credited spent paid payment transaction withdrawn sent received refund}'
const AT_ONCE = 4, SAVE_EVERY = 20

/** One request to Gmail. When Google finds Ember too fast, it waits for the next minute, a few times. */
async function ask<T>(path: string, interactive: boolean): Promise<T> {
  for (let tries = 0; ; tries++) {
    try { return await (await gfetch(API + path, {}, interactive)).json() as T } catch (err) {
      if (!(err instanceof TooFastError) || tries >= 4) throw err
      await new Promise((go) => setTimeout(go, 20_000 + Math.random() * 5_000))
    }
  }
}

let running: Promise<number> | undefined
/** Reads new bank emails. `interactive` may show Google's sign-in; the check after an unlock never does. */
export function scanMail(interactive = false): Promise<number> {
  running ??= scan(interactive).finally(() => { running = undefined })
  return running
}

async function scan(interactive: boolean): Promise<number> {
  const v = useVault.getState()
  const sum = { read: 0, added: 0, matched: 0, skipped: 0 }
  try {
    const senders = [...BANK_SENDERS, ...(v.settings.mailSenders ?? [])]
    const since = Math.min(v.settings.mailLastRead ?? 0, Date.now() - 3 * DAY) || Date.now() - 30 * DAY
    let seen = await getMeta<string[]>('mailSeen') ?? []
    const ids: string[] = []
    let page = ''
    do {
      const query = new URLSearchParams({ q: `from:(${senders.join(' OR ')}) ${PAYMENT_WORDS} after:${Math.floor(since / 1000)}`, maxResults: '100', ...(page && { pageToken: page }) })
      const list = await ask<{ messages?: { id: string }[]; nextPageToken?: string }>(`?${query}`, interactive)
      ids.push(...(list.messages ?? []).map((m) => m.id))
      page = list.nextPageToken ?? ''
    } while (page && ids.length < 2000)
    const known = new Set(seen), fresh = ids.filter((id) => !known.has(id)).reverse()
    let newest = v.settings.mailLastRead ?? since
    // Saved in small steps: a long first check that is broken off goes on where it stopped.
    for (let done = 0; done === 0 || done < fresh.length; done += SAVE_EVERY) {
      const part = fresh.slice(done, done + SAVE_EVERY), messages: SmsMsg[] = []
      for (let i = 0; i < part.length; i += AT_ONCE) {
        const mails = await Promise.all(part.slice(i, i + AT_ONCE).map((id) => ask<Mail>(`/${encodeURIComponent(id)}?format=full`, interactive)))
        for (const mail of mails) {
          const date = Number(mail.internalDate)
          if (date <= Date.now() + 60_000) newest = Math.max(newest, date)
          try { const m = asMessage(mail, senders); if (m) messages.push(m) } catch { /* one odd email must not stop the rest */ }
        }
      }
      const r = await addPayments(messages)
      sum.read += messages.length; sum.added += r.added; sum.matched += r.matched; sum.skipped += r.skipped
      const left = Math.max(0, fresh.length - done - SAVE_EVERY), now = useVault.getState()
      // The last-read time moves only at the end. A locked vault throws here, before the emails count as seen.
      await now.updateSettings({ ...(left ? {} : { mailLastRead: newest }), smsUnread: [...(now.settings.smsUnread ?? []), ...r.unread].slice(-50), mailScan: { at: Date.now(), left, ...sum } })
      seen = [...seen, ...part].slice(-3000)
      await setMeta('mailSeen', seen)
    }
    return sum.added
  } catch (err) {
    const now = useVault.getState()
    if (now.status === 'unlocked') await now.updateSettings({ mailScan: { at: Date.now(), error: err instanceof Error ? err.message : String(err) } }).catch(() => null)
    throw err
  }
}
