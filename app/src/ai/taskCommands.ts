import type { AnyRecord, Task } from '../types'
import { completeTask } from '../lib/actions'
import { parseQuick } from '../lib/parse'
import { useVault } from '../store/vault'

export type TaskChange = { kind: 'complete' } | { kind: 'reschedule'; due: number }
export type TaskPlan = { change: TaskChange; choices: Task[] }

const completeSuffix = /\s+(?:ko\s+)?(?:done|complete)\s+(?:kar(?:o| do| de)|kr(?:o| do| de))$/i
const moveSuffix = /\s+(?:reschedule|shift|move)\s*(?:kar(?:o| do| de)|kr(?:o| do| de))?$/i
const normalize = (value: string) => value.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export function planTaskChange(input: string, records: AnyRecord[], now: Date): TaskPlan | string | undefined {
  const command = input.trim().replace(/[.!]+$/, '')
  if (command.endsWith('?')) return
  let name: string
  let change: TaskChange
  const completed = command.match(/^mark (.+) (?:as )?done$/i) ?? command.match(/^complete (.+)$/i)
  const shifted = command.match(/^(?:move|reschedule|shift) (.+?) (?:to|for) (.+)$/i)
    ?? command.match(/^(.+?) ko (.+?)(?:\s+(?:pe|par|ko))?\s+(?:reschedule|shift|move)\s*(?:kar(?:o| do| de)|kr(?:o| do| de))?$/i)
  if (completed || completeSuffix.test(command)) {
    name = completed?.[1] ?? command.replace(completeSuffix, '')
    change = { kind: 'complete' }
  } else if (shifted) {
    name = shifted[1]
    const due = parseQuick(`${shifted[2]} reminder`, now).fields.due
    if (typeof due !== 'number' || due <= now.getTime()) return 'The new time is not clear. Try “move Electricity bill to tomorrow at 6 pm”.'
    change = { kind: 'reschedule', due }
  } else if (/^(?:move|reschedule|shift)\b/i.test(command) || moveSuffix.test(command)) {
    return 'Say which task and the new time, like “move gym to tomorrow at 7 am”.'
  } else return

  // "gym wala task", "dentist waali": the name is the part before these words.
  const query = normalize(name).replace(/(?:\s+(?:wala|waala|wali|waali|wale|waale|vala|wali))?(?:\s+(?:task|kaam|reminder))?$/, '').trim()
  if (!query) return 'Which task? Say its name.'
  const tasks = records.filter((row): row is Task => row.type === 'task' && !row.secret && !row.deletedAt && !row.done)
  const exact = tasks.filter((task) => normalize(task.title) === query)
  const choices = exact.length ? exact : tasks.filter((task) => (` ${normalize(task.title)} `).includes(` ${query} `))
  if (!choices.length) return 'No open task has that name.'
  if (choices.length > 5) return 'Many tasks have that name. Say more of it.'
  return { change, choices }
}

export async function applyTaskChange(snapshot: Task, change: TaskChange) {
  const vault = useVault.getState()
  const current = vault.records[snapshot.id]
  if (vault.status !== 'unlocked' || current?.type !== 'task' || current.secret || current.done || current.deletedAt || current.updatedAt !== snapshot.updatedAt) {
    throw new Error('This task has changed since. Ask again.')
  }
  if (change.kind === 'complete') return completeTask(current, current.updatedAt)
  if (change.due <= Date.now()) throw new Error('That time has passed. Say a new one.')
  await vault.save({ ...current, due: change.due, remind: true, snoozedUntil: undefined, anchorDay: undefined }, { expectedUpdatedAt: current.updatedAt })
}
