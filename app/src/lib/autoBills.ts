// Turns spotted monthly payments into bills on their own (the user chose this), with an Undo.
import { useVault } from '../store/vault'
import { blank } from './blank'
import { toast } from './toast'
import { money } from './format'
import { nextOccurrence } from './actions'
import { billKeys, findSubscriptions, type SubscriptionGuess } from './subscriptions'
import type { Bill } from '../types'

const cap = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase())

export function billFor(guess: SubscriptionGuess, now = Date.now()): Bill {
  const due = new Date(nextOccurrence(guess.lastAt, 'monthly', now)); due.setHours(10, 0, 0, 0)
  return blank('bill', { title: cap(guess.key), amount: guess.amount, due: due.getTime(), repeat: 'monthly', remindDaysBefore: 1, history: [] }) as Bill
}

let running = false
export async function autoCreateSubscriptionBills() {
  const state = useVault.getState()
  if (running || state.status !== 'unlocked') return
  running = true
  try {
    const records = Object.values(state.records)
    const seen = new Set(state.settings.subsSeen ?? [])
    const skip = new Set([...seen, ...billKeys(records)])
    const found = findSubscriptions(records, skip)
    if (!found.length) return
    // Remember first, so a merchant is never turned into a bill twice, even after the user deletes it.
    const batch = found.slice(0, 5) // the rest come on the next run
    await useVault.getState().updateSettings({ subsSeen: [...seen, ...batch.map((g) => g.key)] })
    for (const guess of batch) {
      const bill = billFor(guess)
      await useVault.getState().save(bill)
      toast(`${bill.title} ${money(guess.amount)} har mahine lagta hai. Bill bana diya`, false, {
        label: 'Undo', run: () => { void useVault.getState().trash(bill.id).then(() => toast('Bill hata diya')) },
      })
    }
  } finally { running = false }
}
