import { Match, Show, Suspense, Switch, createEffect, createSignal, lazy, onCleanup, onMount } from 'solid-js'
import { logCrash } from './components/Crash'
import './lib/deepLinks'
import { ready } from './crypto/core'
import { useVault } from './store/vault'
import { Toasts, toast } from './components/ui'
import Unlock from './screens/Unlock'
import { setupNative } from './lib/reminders'
import { syncDrive } from './sync/drive'
import { completeDriveSignIn } from './sync/google'

// The lock screen loads first; setup and the unlocked app load only when needed.
const Setup = lazy(() => import('./screens/Setup'))
const Shell = lazy(() => import('./Shell'))
const AUTO_LOCK_MS = 60_000

export default function App() {
  const status = useVault((s) => s.status)
  const [bootErr, setBootErr] = createSignal<string | null>(null)
  const boot = () => { setBootErr(null); void import('./lib/files').then((m) => m.sweepSharedFiles()).catch(() => null); ready().then(() => useVault.getState().init()).catch((e) => { logCrash('boot', e); setBootErr(e instanceof Error ? e.message : String(e)) }) }
  onMount(() => {
    boot()
    setupNative().catch((e) => logCrash('setupNative', e))
    let active = true
    void completeDriveSignIn().then(async (connected) => {
      if (!active || !connected) return
      toast('Background Drive connected')
      if (useVault.getState().status === 'unlocked') await syncDrive({ interactive: false })
    }).catch((error) => { if (active) toast(error instanceof Error ? error.message : 'Could not connect background Drive.', true) })
    onCleanup(() => { active = false })
  })
  useAutoLock(() => status() === 'unlocked')
  return <div class="h-full">
    <Switch>
      <Match when={status() === 'loading'}>
        <Show when={bootErr()} fallback={<div class="flex h-full items-center justify-center text-sm text-neutral-600">Opening Ember…</div>}>
          <div class="mx-auto flex h-full max-w-sm flex-col justify-center gap-3 p-6"><div class="text-xl font-semibold">Ember couldn’t start</div><pre class="whitespace-pre-wrap rounded-xl bg-neutral-900 p-3 text-xs text-red-300">{bootErr()}</pre><button onClick={boot} class="rounded-xl bg-orange-400 py-3 font-semibold text-neutral-950">Try again</button></div>
        </Show>
      </Match>
      <Match when={status() === 'new'}><Suspense><Setup /></Suspense></Match>
      <Match when={status() === 'locked'}><Unlock /></Match>
      <Match when={status() === 'unlocked'}><Suspense><Shell /></Suspense></Match>
    </Switch>
    <Toasts />
  </div>
}

function useAutoLock(active: () => boolean) {
  createEffect(() => {
    if (!active()) return
    let t = setTimeout(lockNow, AUTO_LOCK_MS)
    let lastActivity = Date.now()
    function lockNow() { useVault.getState().lock() }
    // Timers stop while a laptop sleeps, so check the clock: the first touch after a long sleep locks instead of resetting.
    const reset = () => {
      if (Date.now() - lastActivity >= AUTO_LOCK_MS) return lockNow()
      lastActivity = Date.now(); clearTimeout(t); t = setTimeout(lockNow, AUTO_LOCK_MS)
    }
    const vis = () => { if (!document.hidden) reset() }
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart', 'focus']
    evs.forEach((e) => window.addEventListener(e, reset, { passive: true }))
    document.addEventListener('visibilitychange', vis)
    onCleanup(() => { clearTimeout(t); evs.forEach((e) => window.removeEventListener(e, reset)); document.removeEventListener('visibilitychange', vis) })
  })
}

