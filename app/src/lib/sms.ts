// Parse Indian bank / UPI SMS into expense entries. Runs on-device only.
import { getTransactionInfo } from 'transaction-sms-parser'
import { guessCategory } from './parse'
import { MAIL, refsIn } from './payments'

export interface SmsMsg { id: string; address: string; body: string; date: number }
export interface SmsExpense { amount: number; kind: 'spent' | 'income'; title: string; category: string; at: number; hash: string; refs?: string[] }

const AMT = /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i
const DEBIT = /\b(debited|spent|paid|sent|withdrawn|purchase|dr\.?|debit)\b/i
const CREDIT = /\b(credited|received|deposited|cr\.?|credit|refund)\b/i
// SBI and some others leave out the currency: "debited by 150.0", "credited by 2000".
const BARE_AMT = /\b(?:debited|credited)\s+(?:by|for|with)\s+(?:rs\.?|inr|₹)?\s*:?\s*([\d,]+(?:\.\d{1,2})?)/i
// Not money that moved: OTPs, bills due, offers, failed payments, and autopays that are only scheduled
// ("UPI Autopay Mandate … debit of Rs.600 is scheduled … To stop, PAUSE/REVOKE mandate").
const SKIP = /\b(otp|one time password|verification code|will be debited|due|minimum amount|statement|offer|cashback upto|loan approved|pre-approved|declined|failed|request(ed)? .*collect|is scheduled|scheduled on|ensure sufficient balance|pause\/revoke|credit limit|is loaded with|evaluation of your folio|unsuccessful|has been activated|recurring deposit|max limit|can initiate|successfully created|fund bal|expired on|expiring on|recharge now)\b/i
// "Payment of Rs 5,000 received on your credit card": the user paid their own card bill. That is no income.
const CARD_BILL = /\bpayment\b(?!.*\b(?:refund|revers|cashback)).{0,80}\b(?:on|towards|for|against|to)\s+(?:your\s+)?(?:[a-z]+\s+){0,6}card\b/i
export const notMoney = (text: string) => SKIP.test(text) || (CARD_BILL.test(text) && /\b(?:received|credited|thank you for (?:the |your )?payment)\b/i.test(text) && !/\b(?:spent|debited)\b/i.test(text))
/** TRAI marks promotional senders with "-P" ("JD-JIOPRM-P"): never a payment. */
export const isPromotional = (address: string) => /-P$/i.test(address.trim())

export function parseSms(m: SmsMsg): SmsExpense | null {
  const b = m.body.replace(/\s+/g, ' ')
  if (isPromotional(m.address) || notMoney(b)) return null
  // Open-source parser first (handles many bank formats); our regexes fill whatever it misses.
  let lib: ReturnType<typeof getTransactionInfo> | null = null
  try { lib = getTransactionInfo(b) } catch { lib = null }
  const libAmount = lib?.transaction?.amount ? parseFloat(String(lib.transaction.amount).replace(/,/g, '')) : 0
  const am = b.match(AMT) ?? b.match(BARE_AMT)
  const amount = libAmount > 0 ? libAmount : am ? parseFloat(am[1].replace(/,/g, '')) : 0
  if (!amount || amount <= 0) return null
  const isDebit = DEBIT.test(b), isCredit = CREDIT.test(b)
  const libKind = lib?.transaction?.type === 'debit' ? 'spent' : lib?.transaction?.type === 'credit' ? 'income' : null
  if (!libKind && !isDebit && !isCredit) return null
  // The SMS's own words decide first; the library only breaks a tie it can't ("credited ... transfer from" is income).
  const ours = isDebit && isCredit ? (b.search(DEBIT) < b.search(CREDIT) ? 'spent' : 'income') : isDebit ? 'spent' : isCredit ? 'income' : null
  const kind = (isDebit !== isCredit ? ours : libKind ?? ours)!
  const title = merchant(b, kind, lib?.transaction?.merchant) ?? senderName(m.address)
  return { amount, kind, title, category: kind === 'income' ? 'Income' : guessCategory(title), at: m.date, hash: `${m.address}|${m.date}|${amount}`, refs: refsIn(b) }
}

// Who was paid (or who paid). Specific bank layouts first, then the general "to X" / "from X".
const PAYEE: RegExp[] = [
  /\bto\s+([A-Za-z][A-Za-z0-9 .&_-]{1,40}?)\s*;\s*UPI\b/i, // Canara: "Dr. INR 45.00 on 15/12/26 to RAMESH KUMAR; UPI: 6345…"
  /\bUPI\/(?:P2[MAP]|DR|CR)\/\d+\/([A-Za-z][A-Za-z0-9 .&_-]{1,30}?)(?:\/|\s{2,}|\n|\.\s|$|\s+Not\b)/i, // Axis, Canara
  /;\s*([A-Za-z][A-Za-z0-9 .&_-]{1,40}?)\s+credited\b/i, // ICICI: "...; BLINKIT credited"
  /\btrf to\s+([A-Za-z][A-Za-z .&_-]{1,40}?)\s+(?:ref|\d{6,})/i, // SBI: "trf to ZOMATO Refno …" or "trf to ZOMATO 634512345678"
  /\d\s+on\s+([A-Za-z][A-Za-z0-9 .&*_-]{1,30}?)\.(?:\s|$)/i, // ICICI card: "on 15-Dec-26 on NETFLIX."
  /\b(?:sent\s+)?to\s+(?:vpa\s+)?([A-Za-z][A-Za-z0-9 .&@_-]{1,40}?)(?:\s+on\b|\s+ref\b|\s+upi\b|\s+from\b|\s+with\b|\s*\(|\.(?:\s|$)|,|\s+avl|\s+-|\n|$)/i,
  /\bat\s+([A-Za-z][A-Za-z0-9 .&@*_-]{1,40}?)(?:\s+on\b|\s+ref\b|\.(?:\s|$)|,|\n|$)/i,
  /\btowards\s+([A-Za-z][A-Za-z0-9 .&_-]{1,30}?)(?:\s+on\b|\.(?:\s|$)|,|$)/i, // "towards EMI on ..."
]
const PAYER: RegExp[] = [
  /\bfrom\s+(?:vpa\s+)?([A-Za-z][A-Za-z0-9 .&@_-]{1,40}?)(?:\s*;|\s+on\b|\s+ref\b|\s*\(|\.(?:\s|$)|,|\s+upi\b|\s+with\b|\n|$)/i,
  /\btransfer from\s+([A-Za-z][A-Za-z0-9 .&_-]{1,40}?)\s+ref/i,
]
const NOT_A_NAME = /^(?:inform|your?|bank account)\b|^(?:no|ref|upi|a\/?c|ac|account|your|you|bank|card|mob bk|imps|neft|rtgs|vpa|stop|transaction|txn|unded|funded|merchant|beneficiary|mandate)$|^nav\b|block|call|not you|\bsms\b|\bavl\b|bal\b|^\d|\d{5,}/i

function clean(raw: string | undefined) {
  if (!raw) return
  const name = raw.replace(/@.*/, '').replace(/^vpa\s+/i, '').replace(/[\s.*-]+$/, '').trim()
  return name.length >= 2 && !NOT_A_NAME.test(name) && !/^[A-Z]{2}-[A-Z]{4,6}$/.test(name) ? name : undefined
}

function merchant(b: string, kind: 'spent' | 'income', fromLibrary?: string | null) {
  const own = kind === 'income' ? [...PAYER, ...PAYEE] : PAYEE
  for (const re of own) { const found = clean(b.match(re)?.[1]); if (found) return found }
  return clean(fromLibrary ?? undefined)
}

const BANKS: [RegExp, string][] = [[/HDFC/i, 'HDFC Bank'], [/SBI/i, 'SBI'], [/ICICI/i, 'ICICI Bank'], [/AXIS/i, 'Axis Bank'], [/KOTAK|KMB/i, 'Kotak Bank'], [/PNB/i, 'PNB'], [/BOB|BARODA/i, 'Bank of Baroda'], [/IDFC/i, 'IDFC First'], [/PAYTM|PYTM/i, 'Paytm'], [/PHONEPE/i, 'PhonePe'], [/AMAZONPAY/i, 'Amazon Pay'], [/ONECARD/i, 'OneCard'], [/YES/i, 'Yes Bank'], [/CANBNK|CANARA/i, 'Canara Bank'], [/UNION|UBOI/i, 'Union Bank'], [/SSFBNK|SURYODAY/i, 'Suryoday Bank'], [/JIOPAY/i, 'Jio'], [/TRIOTK|FAMPAY|FAMAPP/i, 'FamApp'], [/MF$|MUTUAL/i, 'Mutual fund']]
/** When the SMS names no payee: the bank, from the sender ("AX-HDFCBK" → "HDFC Bank"). */
export function senderName(address: string) {
  const code = address.replace(MAIL, '').replace(/^[A-Z]{2}-/, '').replace(/-[A-Z]$/, '')
  return BANKS.find(([re]) => re.test(code))?.[1] ?? code
}

/** A title that says how it was paid (the bank, or "Suryoday SFB CC 9512"), not who got the money. */
export const isBankName = (title: string) => BANKS.some(([, name]) => name === title) || /\b(?:cc|card)(?:\s+[x*]*\d{4})?$/i.test(title)

/** A bank-looking SMS with an amount that our parsers couldn't read (a candidate for "Ask Gemma"). */
export const looksLikeMoney = (body: string) => AMT.test(body) && !notMoney(body)
