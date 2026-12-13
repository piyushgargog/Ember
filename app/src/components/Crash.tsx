import { Component, type ReactNode } from 'react'

const KEY = 'ember-crashlog'
export function logCrash(where: string, e: unknown) {
  if (import.meta.env.DEV) console.warn(where, e instanceof Error ? e.name : 'Unknown error')
}

export function installGlobalHandlers() {
  try { localStorage.removeItem(KEY) } catch { /* storage unavailable */ }
  window.addEventListener('error', (ev) => { logCrash('window.error', ev.error ?? ev.message) })
  window.addEventListener('unhandledrejection', (ev) => { logCrash('promise', ev.reason) })
}

export class CrashBoundary extends Component<{ children: ReactNode }, { err: unknown }> {
  state = { err: null as unknown }
  static getDerivedStateFromError(err: unknown) { return { err } }
  componentDidCatch(err: unknown) { logCrash('render', err) }
  render() {
    if (!this.state.err) return this.props.children
    return <div role="alert" className="mx-auto flex h-full max-w-sm flex-col justify-center gap-4 p-6 text-neutral-200">
      <h1 className="text-2xl font-bold">Ember needs to reload</h1>
      <p className="text-sm text-neutral-400">Reload Ember and unlock your vault to continue.</p>
      <button onClick={() => location.reload()} className="rounded-xl bg-orange-400 px-4 py-3 font-semibold text-neutral-950">Reload Ember</button>
    </div>
  }
}
