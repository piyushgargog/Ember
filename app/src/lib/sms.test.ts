import { expect, it } from 'vitest'
import { parseSms } from './sms'

const m = (body: string) => ({ id: '1', address: 'VM-HDFCBK', body, date: 1 })

it('parses UPI debit', () => {
  const r = parseSms(m('Rs.250.00 debited from a/c XX1234 on 12-12-26 to VPA zomato@hdfc (UPI Ref 1234). Not you? Call 1800'))
  expect(r).toMatchObject({ amount: 250, kind: 'spent', title: 'zomato', category: 'Food' })
})
it('parses credit', () => {
  const r = parseSms(m('INR 45,000.00 credited to A/c XX1234 on 01-12-26 from ACME PVT LTD. Avl Bal INR 50,000'))
  expect(r).toMatchObject({ amount: 45000, kind: 'income' })
})
it('ignores OTP and reminders', () => {
  expect(parseSms(m('Your OTP for txn of Rs 500 is 123456'))).toBeNull()
  expect(parseSms(m('Rs 999 will be debited on 15-12 for Netflix'))).toBeNull()
})

it('library-backed formats', () => {
  const at = 1765600000000
  const a = parseSms({ id: '1', address: 'AX-HDFCBK', body: 'Rs.500.00 debited from A/c XX1234 on 13-12-26 to VPA zomato@paytm (UPI Ref No 334455). Not you? Call 18001234', date: at })
  expect(a?.kind).toBe('spent'); expect(a?.amount).toBe(500); expect(a?.title).toBe('zomato')
  const b = parseSms({ id: '2', address: 'VM-SBIINB', body: 'INR 45,000.00 credited to your A/c XX9876 on 01-12-26 by NEFT from ACME PVT LTD. Avl Bal INR 52,300.00', date: at })
  expect(b?.kind).toBe('income'); expect(b?.amount).toBe(45000)
  const c = parseSms({ id: '3', address: 'AD-HDFCBK', body: 'Sent Rs.250.00 From HDFC Bank A/C *1234 To SWIGGY On 13/12/26 Ref 123456789', date: at })
  expect(c?.kind).toBe('spent'); expect(c?.amount).toBe(250); expect(c?.title).toBe('SWIGGY')
  expect(parseSms({ id: '4', address: 'AD-HDFCBK', body: 'Your OTP for login is 123456. Do not share.', date: at })).toBeNull()
})
