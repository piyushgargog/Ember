import { For, Show, createEffect, createSignal, mergeProps, onCleanup, splitProps, type JSX } from 'solid-js'
import { X } from 'lucide-solid'
import { create } from '../lib/store'

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

type Variant = 'primary' | 'ghost' | 'danger' | 'soft'
export function Btn(props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  const [own, rest] = splitProps(mergeProps({ variant: 'primary' as Variant }, props), ['variant', 'class'])
  return <button {...rest} class={cx(
    'rounded-xl px-4 py-2.5 text-sm font-medium transition active:scale-[.98] disabled:opacity-40',
    own.variant === 'primary' && 'bg-orange-400 text-neutral-950 hover:bg-orange-300',
    own.variant === 'soft' && 'bg-neutral-800 text-neutral-100 hover:bg-neutral-700',
    own.variant === 'ghost' && 'text-neutral-300 hover:bg-neutral-800',
    own.variant === 'danger' && 'bg-red-500/15 text-red-300 hover:bg-red-500/25',
    own.class)} />
}

export function Input(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  const [own, rest] = splitProps(props, ['class'])
  return <input {...rest} class={cx('w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none placeholder:text-neutral-600 focus:border-orange-500', own.class)} />
}

export function Label(props: { children: JSX.Element; hint?: JSX.Element }) {
  return <div class="mb-1.5 mt-4 flex items-baseline justify-between text-sm font-medium text-neutral-300"><span>{props.children}</span><Show when={props.hint}><span class="text-xs font-normal text-neutral-500">{props.hint}</span></Show></div>
}

export function Card(props: { children: JSX.Element; class?: string; onClick?: () => void }) {
  const key = (e: KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); props.onClick?.() } }
  return <div onClick={() => props.onClick?.()} role={props.onClick ? 'button' : undefined} tabIndex={props.onClick ? 0 : undefined} onKeyDown={(e) => { if (props.onClick) key(e) }}
    class={cx('card rounded-2xl border border-neutral-800 bg-neutral-900 p-3.5', props.onClick && 'cursor-pointer transition-colors hover:bg-neutral-800/70 active:bg-neutral-800', props.class)}>{props.children}</div>
}

export function Section(props: { title: string; action?: JSX.Element; children: JSX.Element }) {
  return <section class="mb-7"><div class="mb-2.5 flex items-center justify-between px-1"><h2 class="text-[1.05rem] font-semibold text-neutral-200">{props.title}</h2>{props.action}</div><div class="list-group">{props.children}</div></section>
}

export function Toggle(props: { on: boolean; onChange: (v: boolean) => void; label: JSX.Element }) {
  return <button type="button" role="switch" aria-checked={props.on} onClick={() => props.onChange(!props.on)} class="flex w-full items-center justify-between py-2 text-left text-sm">
    <span>{props.label}</span>
    <span class={cx('relative h-6 w-11 rounded-full transition', props.on ? 'bg-orange-400' : 'bg-neutral-700')}><span class={cx('absolute top-0.5 h-5 w-5 rounded-full bg-white transition', props.on ? 'left-5.5' : 'left-0.5')} /></span>
  </button>
}

export function Empty(props: { children: JSX.Element }) {
  return <div class="rounded-2xl border border-dashed border-neutral-800 px-6 py-10 text-center text-sm leading-relaxed text-neutral-400">{props.children}</div>
}

// Back-button stack: the newest open sheet/screen handles Android back first.
const backStack: (() => void)[] = []
export function pushBack(fn: () => void) { backStack.push(fn); return () => { const i = backStack.lastIndexOf(fn); if (i >= 0) backStack.splice(i, 1) } }
export function popBack(): boolean { const fn = backStack.pop(); if (!fn) return false; fn(); return true }

export function Sheet(props: { open: boolean; onClose: () => void; title?: JSX.Element; children: JSX.Element }) {
  createEffect(() => {
    if (!props.open) return
    onCleanup(pushBack(() => props.onClose()))
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') props.onClose() }
    window.addEventListener('keydown', key)
    onCleanup(() => window.removeEventListener('keydown', key))
  })
  return <Show when={props.open}>
    <div class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" onClick={() => props.onClose()}>
      <div role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} class="safe-b max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-neutral-800 bg-neutral-900 p-5 shadow-2xl shadow-black/50 sm:rounded-3xl">
        <div class="mb-2 flex items-center justify-between"><h3 class="text-lg font-semibold">{props.title}</h3><button onClick={() => props.onClose()} class="rounded-full p-2 text-neutral-400 hover:bg-neutral-800" aria-label="Close"><X size={18} /></button></div>
        {props.children}
      </div>
    </div>
  </Show>
}

export function Header(props: { title: JSX.Element; right?: JSX.Element; sub?: JSX.Element }) {
  return <header class="safe-t sticky top-0 z-10 -mx-4 mb-5 bg-neutral-950/95 px-4 pb-3 pt-5 backdrop-blur lg:static lg:mb-8 lg:bg-transparent lg:pt-8">
    <div class="flex items-center justify-between gap-2"><h1 class="text-[1.75rem] font-bold leading-tight lg:text-[2.6rem]">{props.title}</h1><Show when={props.right}><div class="flex items-center gap-1">{props.right}</div></Show></div>
    <Show when={props.sub}><p class="mt-1 text-sm text-neutral-400">{props.sub}</p></Show>
  </header>
}

export function Chips<T extends string>(props: { value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return <div class="mb-3 flex gap-2 overflow-x-auto"><For each={props.options}>{(o) =>
    <button type="button" aria-pressed={props.value === o.v} onClick={() => props.onChange(o.v)} class={cx('whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm transition-colors', props.value === o.v ? 'border-neutral-100 bg-neutral-100 font-medium text-neutral-950' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200')}>{o.l}</button>}</For></div>
}

// ---------- toasts ----------
export type ToastAction = { label: string; run: () => void }
type ToastItem = { id: number; text: string; err?: boolean; action?: ToastAction }
const toasts = create<{ list: ToastItem[] }>(() => ({ list: [] }))
const dismiss = (id: number) => toasts.setState((s) => ({ list: s.list.filter((t) => t.id !== id) }))
export function toast(text: string, err = false, action?: ToastAction) {
  const id = Date.now() + Math.random()
  toasts.setState((s) => ({ list: [...s.list.filter((t) => t.text !== text), { id, text, err, action }].slice(-2) }))
  setTimeout(() => dismiss(id), action ? 6500 : 3500)
}
export const toastErr = (e: unknown) => toast(e instanceof Error ? e.message : String(e), true)
export function Toasts() {
  const list = toasts((s) => s.list)
  return <div class="pointer-events-none fixed inset-x-0 top-4 z-[60] flex flex-col items-center gap-2 px-4"><For each={list()}>{(t) =>
    <div role={t.err ? 'alert' : 'status'} class={cx('flex max-w-md items-center gap-3 rounded-xl px-4 py-2.5 text-sm font-medium shadow-lg shadow-black/40', t.err ? 'bg-kiln text-white' : 'bg-neutral-100 text-neutral-950', t.action && 'pointer-events-auto')}>
      <span>{t.text}</span>
      <Show when={t.action}>{(action) => <button type="button" onClick={() => { dismiss(t.id); action().run() }} class="-my-1 -mr-2 rounded-lg px-2.5 py-1 font-semibold text-orange-700 hover:bg-neutral-200">{action().label}</button>}</Show>
    </div>}</For></div>
}

/** busy() is true while run(...) is working; errors become toasts. */
export function useBusy() {
  const [busy, setBusy] = createSignal(false)
  const run = async <T,>(f: () => Promise<T>) => { setBusy(true); try { return await f() } catch (e) { toastErr(e) } finally { setBusy(false) } }
  return [busy, run] as const
}

export const money = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
export const toLocalInput = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
export const toLocalDate = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : ''
