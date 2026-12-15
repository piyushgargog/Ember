// Toast messages: plain logic with no DOM code, so non-UI modules and Node tests can use it.
import { create } from './store'

export type ToastAction = { label: string; run: () => void }
export type ToastItem = { id: number; text: string; err?: boolean; action?: ToastAction }
export const toasts = create<{ list: ToastItem[] }>(() => ({ list: [] }))
export const dismissToast = (id: number) => toasts.setState((s) => ({ list: s.list.filter((t) => t.id !== id) }))
export function toast(text: string, err = false, action?: ToastAction) {
  const id = Date.now() + Math.random()
  toasts.setState((s) => ({ list: [...s.list.filter((t) => t.text !== text), { id, text, err, action }].slice(-2) }))
  setTimeout(() => dismissToast(id), action ? 6500 : 3500)
}
export const toastErr = (e: unknown) => toast(e instanceof Error ? e.message : String(e), true)
