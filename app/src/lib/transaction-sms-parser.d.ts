declare module 'transaction-sms-parser' {
  export function getTransactionInfo(message: string): {
    account: { type: string | null; name: string | null; number: string | null }
    balance: { available: string | null; outstanding: string | null }
    transaction: { type: 'debit' | 'credit' | null; amount: string; merchant: string | null; referenceNo: string | null }
  }
}
