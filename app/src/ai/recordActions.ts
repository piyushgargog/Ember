import type { ModelAction } from '../crypto/rust'
import { useVault } from '../store/vault'
import type { AnyRecord } from '../types'

type ActionRecord = Exclude<AnyRecord, { type: 'vault' }>
export interface RecordActionPlan {
  action: ModelAction
  matches: ActionRecord[]
  total: number
}

export const recordName = (record: ActionRecord) => record.type === 'med' ? record.name : record.title
const searchable = (record: AnyRecord): record is ActionRecord => record.type !== 'vault' && !record.secret && !record.deletedAt
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
const kinds: Record<string, NonNullable<ModelAction['kind']>> = {
  tasks: 'task', notes: 'note', bills: 'bill', dates: 'date', items: 'item', expenses: 'expense', medicines: 'med', dawa: 'med',
}

export function directRecordAction(input: string): ModelAction | undefined {
  const rename = /^rename\s+(.+?)\s+to\s+(.+)$/i.exec(input)
  if (rename) return { operation: 'rename', query: rename[1], value: rename[2] }
  const append = /^append\s+(.+?):\s*([\s\S]+)$/i.exec(input)
  if (append) return { operation: 'append_note', query: append[1], kind: 'note', value: append[2] }
  const command = /^(find|open|edit|trash)\s+(.+)$/i.exec(input)
  const listing = /^(?:show|list)\s+(?:my\s+)?(tasks|notes|bills|dates|items|expenses|medicines)$/i.exec(input)
    ?? /^(tasks|notes|bills|dates|items|expenses|medicines|dawa)\s+dikha(?:o| do)$/i.exec(input)
  if (listing) return { operation: 'find', kind: kinds[listing[1].toLowerCase()], query: '' }
  if (!command) return undefined
  const keyword = command[1].toLowerCase()
  const operation = keyword === 'open' ? 'edit' : keyword as 'find' | 'edit' | 'trash'
  const query = command[2].trim()
  const kind = kinds[query.toLowerCase()]
  if (kind && operation === 'find') return { operation, kind, query: '' }
  return { operation, query }
}

const actionWords = {
  edit: /\b(?:open|edit|update|change|khol(?:o| do| de)?|badal(?:o| do| de)?)\b/i,
  rename: /\b(?:rename|(?:naam|title|name).*(?:change|badal(?:o| do| de)?))\b/i,
  append_note: /\b(?:append|add|jod(?:o| do| de)?|likh(?:o| do| de)?)\b/i,
  trash: /\b(?:trash|delete|remove|hata(?:o| do| de)?)\b/i,
}

export function explicitRecordChange(input: string) {
  return actionWords.edit.test(input) || actionWords.rename.test(input) || actionWords.trash.test(input)
    || (/\bnotes?\b/i.test(input) && actionWords.append_note.test(input))
}

export function planRecordAction(action: ModelAction, records: AnyRecord[], input: string): RecordActionPlan | undefined {
  if (action.operation !== 'find' && !actionWords[action.operation].test(input)) return undefined
  const query = normalize(action.query)
  if (!query && (action.operation !== 'find' || !action.kind)) return undefined
  const eligible = records.filter(searchable).filter((record) =>
    (!action.kind || record.type === action.kind) && (action.operation !== 'append_note' || record.type === 'note'))
  const exact = eligible.filter((record) => normalize(recordName(record)) === query)
  const matches = exact.length ? exact : eligible.filter((record) => {
    const title = normalize(recordName(record))
    const content = action.operation !== 'find' ? title : normalize([
      title, 'notes' in record && record.notes, 'body' in record && record.body,
      'tags' in record && record.tags?.join(' '), 'checklist' in record && record.checklist?.map((item) => item.text).join(' '),
      'place' in record && record.place, 'amount' in record && record.amount,
      'category' in record && record.category, 'person' in record && record.person,
    ].filter(Boolean).join(' '))
    return query.split(' ').every((word) => content.includes(word))
  })
  const request = ` ${normalize(input)} `
  const named = action.operation === 'find' ? [] : eligible.filter((record) => {
    const title = normalize(recordName(record))
    return title.length > 0 && request.includes(` ${title} `)
  })
  // Recover an explicitly named record when the model includes filler in the query.
  const result = named.length ? named : matches
  return { action, matches: result.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8), total: result.length }
}

export function currentActionRecord(snapshot: ActionRecord): ActionRecord {
  const vault = useVault.getState()
  const current = vault.records[snapshot.id]
  if (vault.status !== 'unlocked' || !current || !searchable(current) || current.type !== snapshot.type || current.updatedAt !== snapshot.updatedAt) {
    throw new Error('Record change ho gaya. Current version ke liye dobara pucho.')
  }
  return current
}

export async function applyRecordAction(snapshot: ActionRecord, action: ModelAction) {
  const current = currentActionRecord(snapshot)
  const value = action.value?.trim()
  let updated: ActionRecord
  switch (action.operation) {
    case 'rename':
      if (!value || value.length > 256) throw new Error('Naam 1 se 256 characters tak rakho.')
      updated = current.type === 'med' ? { ...current, name: value } : { ...current, title: value }
      break
    case 'append_note':
      if (current.type !== 'note' || !value || value.length > 4096) throw new Error('Note ke liye valid text chahiye.')
      updated = { ...current, body: current.body ? `${current.body}\n${value}` : value }
      break
    case 'trash':
      updated = { ...current, deletedAt: Date.now() }
      break
    default:
      throw new Error('This action opens a record without changing it.')
  }
  await useVault.getState().save(updated, { expectedUpdatedAt: current.updatedAt })
}
