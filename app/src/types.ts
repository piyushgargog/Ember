import type { Box } from './crypto/core'
import type { Every } from './lib/every'

export type Repeat = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly'

interface Base {
  id: string
  createdAt: number
  updatedAt: number
  deletedAt?: number
  secret?: boolean
  calEventId?: string
  shareWithCalendar?: boolean
  snoozedUntil?: number
}

export interface Task extends Base {
  anchorDay?: number // original day-of-month for monthly/yearly repeats
  type: 'task'; title: string; notes?: string; due?: number; remind: boolean
  repeat: Repeat; priority: 'low' | 'normal' | 'high'; done: boolean; doneAt?: number
  every?: Every // "har 1 ghante": rings every N minutes in a daily window until done
}
export interface CheckItem { id: string; text: string; done: boolean }
export interface Attachment { id: string; name: string; mime: string; size: number }
export interface Note extends Base {
  type: 'note'; title: string; body: string; checklist: CheckItem[]; tags: string[]; pinned?: boolean
  attachments: Attachment[]
}
export interface Bill extends Base {
  anchorDay?: number
  type: 'bill'; title: string; amount?: number; due: number; repeat: Repeat; remindDaysBefore: number
  history: { paidAt: number; amount?: number; forDue: number }[]; notes?: string
}
export interface ImpDate extends Base {
  type: 'date'; title: string; date: number; kind: 'birthday' | 'anniversary' | 'expiry' | 'other'
  yearly: boolean; remindDaysBefore: number; ackedFor?: number; notes?: string
}
export interface VaultItem extends Base {
  type: 'vault'; title: string; kind: 'login' | 'id' | 'document' | 'other'; username?: string
  password?: string; url?: string; number?: string; notes?: string; attachments: Attachment[]
  secureSpace?: { v: 1; entryId: string; box: Box }
  expires?: number; expiryNoticeDays?: number; expiryAckedFor?: number // passport, licence, insurance renewals
}
export interface Item extends Base { type: 'item'; title: string; place: string; notes?: string; attachments: Attachment[] }
export interface Expense extends Base {
  type: 'expense'; title: string; amount: number; at: number; category: string
  kind: 'spent' | 'income' | 'lent' | 'borrowed'; person?: string; settled?: boolean; dueBy?: number
  source?: 'manual' | 'sms' | 'mail' | 'ai'; smsHash?: string; smsAt?: number // when Ember last wrote it from an SMS or email
  mailHash?: string; payRefs?: string[] // the bank email and the payment numbers it belongs to, so nothing counts twice
  repaid?: { at: number; amount: number }[] // part-payments of money lent or borrowed
}
export interface Med extends Base {
  type: 'med'; name: string; dose?: string; times: string[]; active: boolean; notes?: string
  taken: Record<string, number> // "YYYY-MM-DD HH:MM" -> takenAt
}
export interface ChatMsg { role: 'user' | 'assistant'; text: string; at: number }

export type AnyRecord = Task | Note | Bill | ImpDate | VaultItem | Item | Expense | Med
export type RecordType = AnyRecord['type']

export const TYPE_LABEL: Record<RecordType, string> = {
  task: 'Task', note: 'Note', bill: 'Bill', date: 'Important date', vault: 'Vault',
  item: 'Where is it', expense: 'Money', med: 'Medicine',
}
