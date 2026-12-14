import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes } from 'react'
import { create } from 'zustand'
import { X } from 'lucide-react'

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

export function Btn({ variant = 'primary', className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'soft' }) {
  return <button {...p} className={cx(
    'rounded-xl px-4 py-2.5 text-sm font-medium transition active:scale-[.98] disabled:opacity-40',
    variant === 'primary' && 'bg-orange-400 text-neutral-950 hover:bg-orange-300',
    variant === 'soft' && 'bg-neutral-800 text-neutral-100 hover:bg-neutral-700',
    variant === 'ghost' && 'text-neutral-300 hover:bg-neutral-800',
    variant === 'danger' && 'bg-red-500/15 text-red-300 hover:bg-red-500/25',
    className)} />
}

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={cx('w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2.5 outline-none placeholder:text-neutral-600 focus:border-orange-500', className)} />
}

export function Label({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return <div className="mb-1.5 mt-4 flex items-baseline justify-between text-sm font-medium text-neutral-300"><span>{children}</span>{hint && <span className="text-xs font-normal text-neutral-500">{hint}</span>}</div>
}

export function Card({ children, className, onClick }: { children: ReactNode; className?: string; onClick?: () => void }) {
  const keyboard = onClick ? { role: 'button', tabIndex: 0, onKeyDown: (e: ReactKeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onClick() } } } : {}
  return <div onClick={onClick} {...keyboard} className={cx('card rounded-2xl border border-neutral-800 bg-neutral-900 p-3.5', onClick && 'cursor-pointer transition-colors hover:bg-neutral-800/70 active:bg-neutral-800', className)}>{children}</div>
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="mb-7"><div className="mb-2.5 flex items-center justify-between px-1"><h2 className="text-[1.05rem] font-semibold text-neutral-200">{title}</h2>{action}</div><div className="list-group">{children}</div></section>
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className="flex w-full items-center justify-between py-2 text-left text-sm">
    <span>{label}</span>
    <span className={cx('relative h-6 w-11 rounded-full transition', on ? 'bg-orange-400' : 'bg-neutral-700')}><span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-white transition', on ? 'left-5.5' : 'left-0.5')} /></span>
  </button>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-2xl border border-dashed border-neutral-800 px-6 py-10 text-center text-sm leading-relaxed text-neutral-400">{children}</div>
}

// Back-button stack: the newest open sheet/screen handles Android back first.
const backStack: (() => void)[] = []
export function pushBack(fn: () => void) { backStack.push(fn); return () => { const i = backStack.lastIndexOf(fn); if (i >= 0) backStack.splice(i, 1) } }
export function popBack(): boolean { const fn = backStack.pop(); if (!fn) return false; fn(); return true }

export function Sheet({ open, onClose, title, children }: { open: boolean; onClose: () => void; title?: ReactNode; children: ReactNode }) {
  const closeRef = useRef(onClose); closeRef.current = onClose
  useEffect(() => { if (open) return pushBack(() => closeRef.current()) }, [open])
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  if (!open) return null
  return <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" onClick={onClose}>
    <div role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} className="safe-b max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-neutral-800 bg-neutral-900 p-5 shadow-2xl shadow-black/50 sm:rounded-3xl">
      <div className="mb-2 flex items-center justify-between"><h3 className="text-lg font-semibold">{title}</h3><button onClick={onClose} className="rounded-full p-2 text-neutral-400 hover:bg-neutral-800" aria-label="Close"><X size={18} /></button></div>
      {children}
    </div>
  </div>
}

export function Header({ title, right, sub }: { title: ReactNode; right?: ReactNode; sub?: ReactNode }) {
  return <header className="safe-t sticky top-0 z-10 -mx-4 mb-5 bg-neutral-950/95 px-4 pb-3 pt-5 backdrop-blur lg:static lg:mb-8 lg:bg-transparent lg:pt-8">
    <div className="flex items-center justify-between gap-2"><h1 className="text-[1.75rem] font-bold leading-tight lg:text-[2.6rem]">{title}</h1>{right && <div className="flex items-center gap-1">{right}</div>}</div>
    {sub && <p className="mt-1 text-sm text-neutral-400">{sub}</p>}
  </header>
}

export function Chips<T extends string>({ value, options, onChange }: { value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return <div className="mb-3 flex gap-2 overflow-x-auto">{options.map((o) =>
    <button key={o.v} type="button" aria-pressed={value === o.v} onClick={() => onChange(o.v)} className={cx('whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm transition-colors', value === o.v ? 'border-neutral-100 bg-neutral-100 font-medium text-neutral-950' : 'border-neutral-800 text-neutral-400 hover:text-neutral-200')}>{o.l}</button>)}</div>
}

// ---------- toasts ----------
export type ToastAction = { label: string; run: () => void }
const useToasts = create<{ list: { id: number; text: string; err?: boolean; action?: ToastAction }[] }>(() => ({ list: [] }))
const dismiss = (id: number) => useToasts.setState((s) => ({ list: s.list.filter((t) => t.id !== id) }))
export function toast(text: string, err = false, action?: ToastAction) {
  const id = Date.now() + Math.random()
  useToasts.setState((s) => ({ list: [...s.list.filter((t) => t.text !== text), { id, text, err, action }].slice(-2) }))
  setTimeout(() => dismiss(id), action ? 6500 : 3500)
}
export const toastErr = (e: unknown) => toast(e instanceof Error ? e.message : String(e), true)
export function Toasts() {
  const list = useToasts((s) => s.list)
  return <div className="pointer-events-none fixed inset-x-0 top-4 z-[60] flex flex-col items-center gap-2 px-4">{list.map((t) =>
    <div key={t.id} role={t.err ? 'alert' : 'status'} className={cx('flex max-w-md items-center gap-3 rounded-xl px-4 py-2.5 text-sm font-medium shadow-lg shadow-black/40', t.err ? 'bg-kiln text-white' : 'bg-neutral-100 text-neutral-950', t.action && 'pointer-events-auto')}>
      <span>{t.text}</span>
      {t.action && <button type="button" onClick={() => { dismiss(t.id); t.action!.run() }} className="-my-1 -mr-2 rounded-lg px-2.5 py-1 font-semibold text-orange-700 hover:bg-neutral-200">{t.action.label}</button>}
    </div>)}</div>
}

export function useBusy() {
  const [busy, setBusy] = useState(false)
  const run = async <T,>(f: () => Promise<T>) => { setBusy(true); try { return await f() } catch (e) { toastErr(e) } finally { setBusy(false) } }
  return [busy, run] as const
}

export const money = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
export const toLocalInput = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
export const toLocalDate = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : ''
