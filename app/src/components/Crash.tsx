import { ErrorBoundary, type JSX } from 'solid-js'

const KEY = 'ember-crashlog'
export function logCrash(where: string, e: unknown) {
  if (import.meta.env.DEV) console.warn(where, e instanceof Error ? e.name : 'Unknown error')
}

export function installGlobalHandlers() {
  try { localStorage.removeItem(KEY) } catch { /* storage unavailable */ }
  window.addEventListener('error', (ev) => { logCrash('window.error', ev.error ?? ev.message) })
  window.addEventListener('unhandledrejection', (ev) => { logCrash('promise', ev.reason) })
}

export function CrashBoundary(props: { children: JSX.Element }) {
  return <ErrorBoundary fallback={(err) => { logCrash('render', err); return <div role="alert" class="mx-auto flex h-full max-w-sm flex-col justify-center gap-4 p-6 text-neutral-200">
    <h1 class="text-2xl font-bold">Ember needs to reload</h1>
    <p class="text-sm text-neutral-400">Reload Ember and unlock your vault to continue.</p>
    <button onClick={() => location.reload()} class="rounded-xl bg-orange-400 px-4 py-3 font-semibold text-neutral-950">Reload Ember</button>
  </div> }}>{props.children}</ErrorBoundary>
}
