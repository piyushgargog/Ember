// Parse Indian bank / UPI SMS into expense entries. Runs on-device only.
import { getTransactionInfo } from 'transaction-sms-parser'
import { guessCategory } from './parse'

export interface SmsMsg { id: string; address: string; body: string; date: number }
export interface SmsExpense { amount: number; kind: 'spent' | 'income'; title: string; category: string; at: number; hash: string }

const AMT = /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i
const DEBIT = /\b(debited|spent|paid|sent|withdrawn|purchase|dr\.?|debit)\b/i
const CREDIT = /\b(credited|received|deposited|cr\.?|credit|refund)\b/i
const SKIP = /\b(otp|one time password|will be debited|due|minimum amount|statement|offer|cashback upto|loan approved|pre-approved|declined|failed|request(ed)? .*collect)\b/i

export function parseSms(m: SmsMsg): SmsExpense | null {
  const b = m.body.replace(/\s+/g, ' ')
  if (SKIP.test(b)) return null
  // Open-source parser first (handles many bank formats); our regexes fill whatever it misses.
  let lib: ReturnType<typeof getTransactionInfo> | null = null
  try { lib = getTransactionInfo(b) } catch { lib = null }
  const libAmount = lib?.transaction?.amount ? parseFloat(String(lib.transaction.amount).replace(/,/g, '')) : 0
  const am = b.match(AMT)
  const amount = libAmount > 0 ? libAmount : am ? parseFloat(am[1].replace(/,/g, '')) : 0
  if (!amount || amount <= 0) return null
  const isDebit = DEBIT.test(b), isCredit = CREDIT.test(b)
  const libKind = lib?.transaction?.type === 'debit' ? 'spent' : lib?.transaction?.type === 'credit' ? 'income' : null
  if (!libKind && !isDebit && !isCredit) return null
  const kind = libKind ?? (isDebit && (!isCredit || b.search(DEBIT) < b.search(CREDIT)) ? 'spent' : 'income')
  const who =
    (lib?.transaction?.merchant || undefined) ??
    b.match(/\b(?:to|at|towards)\s+(?:vpa\s+)?([A-Za-z0-9 .&@_-]{3,40}?)(?:\s+on\b|\s+ref\b|\s+upi\b|\s*\(|\.|,|\s+avl|\s+-)/i)?.[1] ??
    b.match(/\bfrom\s+(?:vpa\s+)?([A-Za-z0-9 .&@_-]{3,40}?)(?:\s+on\b|\s+ref\b|\.|,)/i)?.[1] ??
    m.address.replace(/^[A-Z]{2}-/, '')
  const title = who.replace(/@.*/, '').trim()
  return { amount, kind, title, category: kind === 'income' ? 'Income' : guessCategory(title), at: m.date, hash: `${m.address}|${m.date}|${amount}` }
}

/** A bank-looking SMS with an amount that our parsers couldn't read (a candidate for "Ask Gemma"). */
export const looksLikeMoney = (body: string) => AMT.test(body) && !SKIP.test(body)
