import { beforeEach, expect, test, vi } from 'vitest'

const state: { records: Record<string, { id: string; title: string; deletedAt?: number }> } = { records: {} }
vi.mock('../store/vault', () => ({
  useVault: { getState: () => ({
    records: state.records,
    save: async (r: { id: string; title: string }) => { state.records = { ...state.records, [r.id]: { ...r } } },
    trash: async (id: string) => { state.records = { ...state.records, [id]: { ...state.records[id], deletedAt: 1 } } },
  }) },
}))
const { withUndo } = await import('./undo')
beforeEach(() => { state.records = { a: { id: 'a', title: 'old' }, b: { id: 'b', title: 'same' } } })

test('Undo puts changed records back and removes the ones that were added', async () => {
  const undo = await withUndo(async () => {
    state.records = { ...state.records, a: { id: 'a', title: 'new' }, c: { id: 'c', title: 'added' } }
  })
  await undo()
  expect(state.records.a.title).toBe('old')
  expect(state.records.c.deletedAt).toBe(1)
  expect(state.records.b).toEqual({ id: 'b', title: 'same' })
})

test('Undo never overwrites a newer edit', async () => {
  const edit = (title: string, updatedAt: number) => { state.records = { ...state.records, a: { id: 'a', title, updatedAt } as never } }
  const undo = await withUndo(async () => { edit('by Gemma', 2) })
  edit('by the user', 3)
  await expect(undo()).rejects.toThrow('changed again')
  expect(state.records.a.title).toBe('by the user')
})
