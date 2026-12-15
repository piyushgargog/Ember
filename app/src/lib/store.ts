// A tiny store (no dependencies): getState / setState / subscribe outside components,
// and use(selector) inside SolidJS components, which returns a signal.
import { createSignal, getOwner, onCleanup, type Accessor } from 'solid-js'

type SetState<T> = (partial: Partial<T> | ((state: T) => Partial<T>), replace?: boolean) => void
export type StoreApi<T> = { getState: () => T; setState: SetState<T>; subscribe: (fn: (state: T, prev: T) => void) => () => void }
export type UseStore<T> = (<U>(selector: (state: T) => U) => Accessor<U>) & StoreApi<T>

export function create<T>(init: (set: SetState<T>, get: () => T) => T): UseStore<T> {
  const listeners = new Set<(state: T, prev: T) => void>()
  let state: T
  const getState = () => state
  const setState: SetState<T> = (partial, replace) => {
    const next = typeof partial === 'function' ? partial(state) : partial
    if (Object.is(next, state)) return
    const prev = state
    state = replace ? next as T : Object.assign({}, state, next)
    listeners.forEach((fn) => fn(state, prev))
  }
  const subscribe = (fn: (state: T, prev: T) => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  state = init(setState, getState)
  function use<U>(selector: (state: T) => U): Accessor<U> {
    const [value, setValue] = createSignal<U>(selector(state))
    const stop = subscribe((s) => { const next = selector(s); setValue(() => next) })
    if (getOwner()) onCleanup(stop)
    return value
  }
  return Object.assign(use, { getState, setState, subscribe })
}
