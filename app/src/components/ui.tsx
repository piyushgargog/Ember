import { useEffect, useRef, useState, type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes } from 'react'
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
  return <div className="mb-1 mt-3 flex items-baseline justify-between text-xs font-medium uppercase tracking-wide text-neutral-500"><span>{children}</span>{hint && <span className="normal-case tracking-normal">{hint}</span>}</div>
}

export function Card({ children, className, onClick }: { children: ReactNode; className?: string; onClick?: () => void }) {
  return <div onClick={onClick} className={cx('rounded-2xl border border-neutral-800/80 bg-neutral-900/60 p-3', onClick && 'cursor-pointer active:bg-neutral-800/60', className)}>{children}</div>
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="mb-5"><div className="mb-2 flex items-center justify-between px-1"><h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">{title}</h2>{action}</div><div className="space-y-2">{children}</div></section>
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className="flex w-full items-center justify-between py-2 text-left text-sm">
    <span>{label}</span>
    <span className={cx('relative h-6 w-11 rounded-full transition', on ? 'bg-orange-400' : 'bg-neutral-700')}><span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-white transition', on ? 'left-5.5' : 'left-0.5')} /></span>
  </button>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-10 text-center text-sm text-neutral-500">{children}</div>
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
    <div onClick={(e) => e.stopPropagation()} className="safe-b max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-neutral-800 bg-neutral-950 p-4 sm:rounded-3xl">
      <div className="mb-2 flex items-center justify-between"><h3 className="text-lg font-semibold">{title}</h3><button onClick={onClose} className="rounded-full p-2 text-neutral-400 hover:bg-neutral-800" aria-label="Close"><X size={18} /></button></div>
      {children}
    </div>
  </div>
}

export function Header({ title, right, sub }: { title: ReactNode; right?: ReactNode; sub?: ReactNode }) {
  return <header className="safe-t sticky top-0 z-10 -mx-4 mb-4 bg-neutral-950/95 px-4 pb-3 pt-4 backdrop-blur lg:static lg:mb-6 lg:bg-transparent lg:pt-6">
    <div className="flex items-center justify-between gap-2"><h1 className="text-2xl font-bold tracking-tight lg:text-4xl">{title}</h1>{right && <div className="flex items-center gap-1">{right}</div>}</div>
    {sub && <p className="mt-1 text-sm text-neutral-400">{sub}</p>}
  </header>
}

export function Chips<T extends string>({ value, options, onChange }: { value: T; options: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return <div className="mb-3 flex gap-2 overflow-x-auto">{options.map((o) =>
    <button key={o.v} onClick={() => onChange(o.v)} className={cx('whitespace-nowrap rounded-full px-3 py-1.5 text-sm', value === o.v ? 'bg-orange-400 text-neutral-950' : 'bg-neutral-900 text-neutral-400')}>{o.l}</button>)}</div>
}

// ---------- toasts ----------
const useToasts = create<{ list: { id: number; text: string; err?: boolean }[] }>(() => ({ list: [] }))
export function toast(text: string, err = false) {
  const id = Date.now() + Math.random()
  useToasts.setState((s) => ({ list: [...s.list, { id, text, err }] }))
  setTimeout(() => useToasts.setState((s) => ({ list: s.list.filter((t) => t.id !== id) })), 3500)
}
export const toastErr = (e: unknown) => toast(e instanceof Error ? e.message : String(e), true)
export function Toasts() {
  const list = useToasts((s) => s.list)
  return <div className="pointer-events-none fixed inset-x-0 top-4 z-[60] flex flex-col items-center gap-2 px-4">{list.map((t) =>
    <div key={t.id} className={cx('rounded-xl px-4 py-2 text-sm shadow-lg', t.err ? 'bg-red-500 text-white' : 'bg-neutral-100 text-neutral-900')}>{t.text}</div>)}</div>
}

export function useBusy() {
  const [busy, setBusy] = useState(false)
  const run = async <T,>(f: () => Promise<T>) => { setBusy(true); try { return await f() } catch (e) { toastErr(e) } finally { setBusy(false) } }
  return [busy, run] as const
}

export const money = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
export const toLocalInput = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
export const toLocalDate = (ms?: number) => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : ''
