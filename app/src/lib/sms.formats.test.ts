// Common Indian bank and UPI SMS layouts (made-up numbers and names). Each must give the right amount, side and payee.
import { expect, test } from 'vitest'
import { parseSms } from './sms'
const S = (body: string, address = 'AX-HDFCBK') => ({ id: '1', address, body, date: Date.now() })
const samples: [string, string, number, 'spent' | 'income' | null, string?][] = [
  ['HDFC upi', 'Sent Rs.250.00\nFrom HDFC Bank A/C *1234\nTo SWIGGY\nOn 15/12/26\nRef 634512345678\nNot You?\nCall 18002586161/SMS BLOCK UPI to 7308080808', 250, 'spent', 'SWIGGY'],
  ['HDFC card', 'Spent Rs.1,299 On HDFC Bank Card 1234 At AMAZON On 2026-12-15:10:22:11.Not You? To Block+Reissue Call 18002586161/SMS BLOCK CC 1234 to 7308080808', 1299, 'spent', 'AMAZON'],
  ['HDFC credit', 'Credit Alert!\nRs.5000.00 credited to HDFC Bank A/c XX1234 on 15-12-26 from VPA rahul@okaxis (UPI 634512345678)', 5000, 'income', 'rahul'],
  ['SBI upi', 'Dear UPI user A/C X1234 debited by 150.0 on date 15Dec26 trf to ZOMATO Refno 634512345678. If not u? call 1800111109. -SBI', 150, 'spent', 'ZOMATO'],
  ['SBI credit', 'Dear SBI User, your A/c X1234-credited by Rs.2000 on 15Dec26 transfer from AMIT KUMAR Ref No 634512345678 -SBI', 2000, 'income', 'AMIT KUMAR'],
  ['ICICI upi', 'ICICI Bank Acct XX234 debited for Rs 120.00 on 15-Dec-26; BLINKIT credited. UPI:634512345678. Call 18002662 for dispute. SMS BLOCK 234 to 9215676766.', 120, 'spent', 'BLINKIT'],
  ['ICICI card', 'INR 899.00 spent using ICICI Bank Card XX1234 on 15-Dec-26 on NETFLIX. Avl Limit: INR 1,20,000.00. If not you, call 1800 2662/SMS BLOCK 1234 to 9215676766', 899, 'spent', 'NETFLIX'],
  ['Axis upi', 'INR 60.00 debited\nA/c no. XX1234\n15-12-26, 10:22:11\nUPI/P2M/634512345678/CHAI POINT\nNot you? SMS BLOCKUPI Cust ID to 919951860002\nAxis Bank', 60, 'spent', 'CHAI POINT'],
  ['Kotak upi', 'Sent Rs.75.00 from Kotak Bank AC X1234 to paytmqr@paytm on 15-12-26.UPI Ref 634512345678. Not you, https://kotak.com/KBANKT/Fraud', 75, 'spent', 'paytmqr'],
  ['Kotak recv', 'Received Rs.300.00 in your Kotak Bank AC X1234 from rahul@okicici on 15-12-26.UPI Ref:634512345678.', 300, 'income', 'rahul'],
  ['PNB', 'A/c XX1234 debited INR 450.00 Dt 15-12-26 10:22 thru UPI:634512345678.Bal INR 12,000.00 Not u?Fwd this SMS to 9264092640 to block UPI.Download PNB ONE-PNB', 450, 'spent', 'HDFC Bank'],
  ['BoB', 'Rs.200.00 Dr. from A/C XXXXXX1234 and Cr. to swiggy@icici. Ref:634512345678. AvlBal:Rs12000.00(2026:12:15 10:22:11). Not you? Call 18005700-BOB', 200, 'spent', 'swiggy'],
  ['IDFC', 'Your A/C XXXXXXX1234 has been debited with INR 99.00 on 15/12/2026 10:22 towards UPI to JIO. UPI ref no 634512345678 - IDFC FIRST Bank', 99, 'spent', 'JIO'],
  ['Paytm bank', 'Rs.40 sent to Chaiwala from Paytm Payments Bank a/c 91XX1234. UPI Ref: 634512345678. Not you? Call 01204456456', 40, 'spent', 'Chaiwala'],
  ['Yes', 'INR 500.00 has been debited from YES BANK A/c XX1234 on 15-12-2026 to VPA bigbasket@ybl. UPI Ref No 634512345678. Not you? Call 18001200', 500, 'spent', 'bigbasket'],
  ['Canara', 'An amount of INR 350.00 has been DEBITED to your account XXX1234 on 15/12/2026 towards UPI/DR/634512345678/OLA. Total Avail.bal INR 9,000.00 - Canara Bank', 350, 'spent', 'OLA'],
  ['Union', 'A/c *1234 Debited for Rs:180.00 on 15-12-2026 10:22:11 by Mob Bk ref no 634512345678 Avl Bal Rs:5000.00.If not you, Call 1800222243 -Union Bank of India', 180, 'spent', 'HDFC Bank'],
  ['card emi', 'Rs 2,500.00 debited from your HDFC Bank Credit Card ending 1234 towards EMI on 15-12-26', 2500, 'spent', 'EMI'],
  ['OTP', 'OTP is 123456 for txn of Rs.500 at AMAZON on HDFC Bank card ending 1234. Valid for 5 mins.', 0, null],
  ['collect', 'Rahul has requested money from you on Google Pay. On approving the request, Rs.200 will be debited from your account', 0, null],
  ['bill due', 'Your HDFC Bank Credit Card statement is ready. Total due Rs.12,000. Min due Rs.600. Due date 05-01-27', 0, null],
  ['failed', 'Your transaction of Rs.300 to ZOMATO has failed. Amount if debited will be refunded in 3-5 days.', 0, null],
  // Layouts seen on a real phone (numbers and names made up)
  ['Canara upi', 'Dear Customer, Acct XXX123 Dr. INR 45.00 on 15/12/26 to RAMESH KUMAR; UPI: 634512345678; Bal INR 812.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', 45, 'spent', 'RAMESH KUMAR'],
  ['Canara upi cut name', 'Dear Customer, Acct XXX123 Dr. INR 20.00 on 15/12/26 to SHARMA TEA S; UPI: 634512345678; Bal INR 792.50.Not you?SMS BLOCKUPI to 9901771222-CanaraBank', 20, 'spent', 'SHARMA TEA S'],
  ['Canara autopay scheduled', 'UPI Autopay Mandate for PhonePe Mutual Funds BSECL debit of Rs.600.00 is scheduled on 16/12/2026 for the PhonePe Recurri with abc@ybl Please ensure sufficient balance in your account. To stop, PAUSE/REVOKE mandate- Canara Bank.', 0, null],
  ['Canara failed', 'Dear Customer, txn of Rs.250.00 thru A/C XX1234 on 15-12-26 at 10:11:12 to SWIGGY failed due to Insufficient Balance-Canara Bank', 0, null],
  ['metro card top-up', 'Your NCMC Prepaid Card 123456XXXXXX1234 is loaded with Rs. 200.00 successfully on 14/12/2026 10:11:12. Available balance is Rs. 230.00. -SBI', 0, null],
  ['mutual fund value', 'Dear Customer, As subscribed by you, please find below DAILY evaluation of your folio 12345678. Value Rs 5,000.', 0, null],
  ['credit limit offer', 'Congratulations! You can get a credit limit of up to Rs 1,00,000 on your card. Apply now.', 0, null],
]
test.each(samples)('%s', (_name, body, amount, kind, title) => {
  const r = parseSms(S(body))
  if (kind === null) return expect(r).toBeNull()
  expect(r).toMatchObject({ amount, kind, title })
})

// More layouts from a real phone (numbers and names made up), with their senders.
const real: [string, string, string, number, 'spent' | 'income' | null, string?][] = [
  ['promo sender', 'JD-JIOPRM-P', "Don't miss! Recharge now your Jio no. 9876543210 with Rs.349 on PayZapp & get upto Rs.50 back.", 0, null],
  ['SBI payee without Refno', 'JD-SBIUPI-S', 'Dear UPI user A/C X1234 debited by 60.0 on date 12Dec26 trf to RAVI TEA 634512345678 If not u? call-1800111109 for other services-18001234-SBI', 60, 'spent', 'RAVI TEA'],
  ['Canara credit payer', 'JK-CANBNK-S', 'Dear Customer, Acct XXX123 credited with INR 500.00 on 12/12/26 from AMIT KUMAR; UPI:634512345678; Bal INR 1,312.50-CanaraBank', 500, 'income', 'AMIT KUMAR'],
  ['Suryoday card spend', 'AX-SSFBNK-T', 'Rs 199 spent on Stable Money Suryoday SFB CC 1234 on 12-12-26 at 10:11:12 Avlb Rs 4801 Not you SMS BLOCK CC 1234 to 9999999999', 199, 'spent', 'Suryoday Bank'],
  ['card activated', 'AX-SSFBNK-S', 'Your Stable Money Suryoday SFB Credit Card 1234 has been activated on 04-12-26 10:11:12 and the available balance is Rs 5000.', 0, null],
  ['first-transaction limit', 'AX-SSFBNK-S', 'Dear Customer, You can initiate your first transaction with max limit of Rs.5000 After the freeze period of 24 hours,', 0, null],
  ['RD top-up', 'AX-SSFBNK-S', 'Dear Customer,Top up of Rs. 900 credited to your Suryoday SFB Recurring Deposit A/c XXXXXXXXX1234 on 04-12-26- Suryoday SFB', 0, null],
  ['recharge failed', 'JM-JIOPAY-S', 'Your last payment attempt of Rs. 349 on Dec 12 2026 10:11:12 PM for Jio number 9876543210 was unsuccessful. Please try again.', 0, null],
  ['plan expired', 'JM-JIOPAY-S', 'Recharge plan Expired on 12-Dec-26 10:11 Hrs ! Plan Name : Rs 349_28D_2GB/D Jio Number : 9876543210 Recharge using MyJio', 0, null],
  ['mandate created', 'JD-SBIUPI-S', 'Your UPI-Mandate for Rs.299 is successfully created towards JioHotstar from A/c No: XXXXXX1234 UMN:abc@ybl If not you, kindly report on 1800111109 -SBI', 0, null],
  ['broker balance', 'JM-NSESMS-S', 'ZERODHABROKINGLIMITED on 12-12-26 reported your Fund bal Rs.120 & Securities bal 0 This excludes your Bank, DP & PMS bal with the broker-NSE', 0, null],
  ['fund purchase', 'JM-BNDNMF-S', 'Your Purchase of Rs.199.99 for folio 1234/56 in Bandhan Small Cap Fund-Reg-Growth is processed at NAV 51.23 - Team Bandhan', 199.99, 'spent', 'Mutual fund'],
]
test.each(real)('%s', (_name, address, body, amount, kind, title) => {
  const r = parseSms(S(body, address))
  if (kind === null) return expect(r).toBeNull()
  expect(r).toMatchObject({ amount, kind, title })
})
