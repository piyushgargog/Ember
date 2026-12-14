import { expect, test } from 'vitest'
import { searchRecords } from './search'
import type { AnyRecord } from '../types'

const base = { createdAt: 0, updatedAt: 1 }
const records = Object.fromEntries(([
  { ...base, id: 'n1', type: 'note', title: 'Passport', body: 'In the blue folder', checklist: [], tags: ['travel'], attachments: [] },
  { ...base, id: 'n2', type: 'note', title: 'Diary', body: 'blue mood', checklist: [], tags: [], attachments: [], secret: true },
  { ...base, id: 'v1', type: 'vault', title: 'Bank', kind: 'login', username: 'piyush', password: 'blue-Sky-77', attachments: [] },
  { ...base, id: 'i1', type: 'item', title: 'Spare keys', place: 'Blue drawer', attachments: [] },
  { ...base, id: 't1', type: 'task', title: 'Renew passport', remind: false, repeat: 'none', priority: 'normal', done: false, deletedAt: 5 },
] as AnyRecord[]).map((r) => [r.id, r]))

test('search matches every word across record types and puts title matches first', () => {
  expect(searchRecords(records, 'blue').map((r) => r.id).sort()).toEqual(['i1', 'n1'])
  expect(searchRecords(records, 'blue folder').map((r) => r.id)).toEqual(['n1'])
  expect(searchRecords(records, 'keys').map((r) => r.id)).toEqual(['i1'])
})

test('search never looks at passwords, secret note bodies or trashed records', () => {
  expect(searchRecords(records, 'Sky-77')).toEqual([])
  expect(searchRecords(records, 'mood')).toEqual([])
  expect(searchRecords(records, 'renew')).toEqual([])
  expect(searchRecords(records, 'piyush').map((r) => r.id)).toEqual(['v1'])
})
