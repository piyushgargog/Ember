// Lets Ember (and Gemma) act first and offer Undo after, instead of asking before every change.
import { useVault } from '../store/vault'

/** Runs `change`, then returns a function that puts every record it touched back as it was. If it fails halfway, that is done at once. */
export async function withUndo(change: () => Promise<unknown>): Promise<() => Promise<void>> {
  const before = useVault.getState().records
  const undo = () => {
    const after = useVault.getState().records
    const touched = Object.keys(after).filter((id) => after[id] !== before[id])
    return async () => {
      const v = useVault.getState()
      for (const id of touched) {
        const old = before[id]
        if (old) await v.save(old)
        else if (v.records[id]) await v.trash(id)
      }
    }
  }
  try { await change() } catch (e) { await undo()(); throw e }
  return undo()
}
