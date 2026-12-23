// New empty records of each type, with their defaults. Plain logic: no UI code.
import type { AnyRecord, RecordType } from '../types'
import { newId } from '../store/vault'

export const CATEGORIES = ['Food', 'Groceries', 'Travel', 'Bills', 'Shopping', 'Health', 'Fun', 'Udhaar', 'Income', 'Other']
/** The category kept as "Udhaar" in old and new records, as it is shown. */
export const categoryName = (c: string) => c === 'Udhaar' ? 'Lent or borrowed' : c

export function blank(type: RecordType, fields: Record<string, unknown> = {}): AnyRecord {
  const now = Date.now()
  const base = { id: newId(), createdAt: now, updatedAt: now }
  const d: Record<RecordType, object> = {
    task: { title: '', remind: true, repeat: 'none', priority: 'normal', done: false },
    note: { title: '', body: '', checklist: [], tags: [], attachments: [] },
    bill: { title: '', due: now + 864e5, repeat: 'monthly', remindDaysBefore: 1, history: [] },
    date: { title: '', date: now, kind: 'birthday', yearly: true, remindDaysBefore: 1 },
    vault: { title: '', kind: 'login', attachments: [], secret: true },
    item: { title: '', place: '', attachments: [] },
    expense: { title: '', amount: undefined, kind: 'spent', category: 'Other', at: now, source: 'manual' },
    med: { name: '', times: ['09:00'], active: true, taken: {} },
  }
  return { ...base, type, ...d[type], ...fields } as AnyRecord
}
