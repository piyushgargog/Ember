// One payment can reach Ember three times: a bank SMS, a bank email and what the user typed. This finds the
// entry that is already there, so that it is counted once.
import type { AnyRecord, Expense } from '../types'

export type PaymentFrom = 'sms' | 'mail'
export interface Payment { amount: number; kind: 'spent' | 'income'; title: string; at: number; hash: string; refs?: string[] }

/** Messages made from email carry this in front of the sender's domain. */
export const MAIL = 'mail:'
export const cameFrom = (address: string): PaymentFrom => address.startsWith(MAIL) ? 'mail' : 'sms'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
/** SMS and email about one payment normally arrive together; an email can be slow. */
const TOGETHER = 30 * MIN
/** What the user typed is around the time of the payment, not on the minute. */
const TYPED = 2 * HOUR

/** The payment's own number: 12 digits for UPI and IMPS, a longer UTR for NEFT and RTGS. Never a phone number. */
export function refsIn(body: string): string[] {
  const upi = (body.match(/(?<![\dXx*])\d{12}(?!\d)/g) ?? []).filter((n) => !/^91[6-9]/.test(n))
  const utr = body.match(/\b[A-Z]{4}[A-Z0-9]\d{11,17}\b/g) ?? []
  return [...new Set([...upi, ...utr])]
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !/^(?:bank|ltd|pvt|limited|private|india|the|upi|payment|card)$/.test(w))
const sameTitle = (a: string, b: string) => { const x = new Set(words(a)); return words(b).some((w) => x.has(w)) }
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
/** Money lent leaves the account like money spent; money borrowed arrives like income. */
const direction = (kind: Expense['kind']) => kind === 'spent' || kind === 'lent' ? 'spent' : 'income'

/** A hash is "sender|time|amount". The message is the same even when the amount was read differently or corrected. */
const message = (hash: string) => hash.slice(0, hash.lastIndexOf('|'))
const amountIn = (hash: string | undefined) => hash ? Number(hash.slice(hash.lastIndexOf('|') + 1)) : NaN
/** "AX-HDFCBK" and "VM-HDFCBK-S" are one sender. */
const sender = (hash: string) => hash.split('|')[0].replace(/^[A-Z]{2}-/, '').replace(/-[A-Z]$/, '')
const close = (a: number, b: number) => Math.abs(a - b) <= 0.005

/**
 * The entry this payment already has, in the Trash too: what the user deleted must not come back.
 * Without a payment number an entry takes one SMS and one email from a sender, so two equal payments stay two.
 */
export function findSame(p: Payment, from: PaymentFrom, records: Iterable<AnyRecord>): Expense | undefined {
  const entries = [...records].filter((r): r is Expense => r.type === 'expense')
  const known = p.hash && entries.find((r) => [r.smsHash, r.mailHash].some((h) => h && message(h) === message(p.hash)))
  if (known) return known
  const refs = p.refs ?? []
  let best: Expense | undefined, nearest = Infinity
  for (const r of entries) {
    // The user may have corrected the amount since: the one in the message still counts.
    if (![Number(r.amount), amountIn(r.smsHash), amountIn(r.mailHash)].some((a) => close(a, p.amount)) || direction(r.kind) !== p.kind) continue
    const apart = Math.abs(r.at - p.at), theirs = r.payRefs ?? []
    if (refs.some((ref) => theirs.includes(ref)) && apart <= 3 * DAY) return r
    // Both say which payment they are, and it is not the same one.
    if (refs.length && theirs.length) continue
    const typed = !r.smsHash && !r.mailHash
    if (typed && r.deletedAt) continue
    const named = sameTitle(r.title, p.title)
    const mine = from === 'sms' ? r.smsHash : r.mailHash
    const near = typed ? apart <= TYPED || (named && sameDay(r.at, p.at))
      : mine ? named && sender(mine) !== sender(p.hash) && apart <= TOGETHER // the bank and the UPI app both wrote
      : apart <= TOGETHER || (named && apart <= DAY / 2)
    if (near && apart < nearest) { best = r; nearest = apart }
  }
  return best
}

/** What the entry must remember of this payment, or undefined when it already does. */
export function linked(r: Expense, p: Payment, from: PaymentFrom): Partial<Expense> | undefined {
  const field = from === 'sms' ? 'smsHash' : 'mailHash'
  const payRefs = [...new Set([...(r.payRefs ?? []), ...(p.refs ?? [])])]
  if (r[field] && payRefs.length === (r.payRefs ?? []).length) return
  return { ...(r[field] ? {} : { [field]: p.hash }), ...(payRefs.length ? { payRefs } : {}) }
}
