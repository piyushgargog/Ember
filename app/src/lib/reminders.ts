// Reminder engine. Computes alerts from records; nags every 15 min until Done/Snooze.
// Web: in-page loop + Notification API. Android: pre-schedules exact local notifications.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { planAlarms, reminderId } from '../crypto/rust'
import type { AnyRecord, Bill, ImpDate, Med, Task } from '../types'
import { dateOccurrence, dayKey, completeTask, payBill, ackDate, takeMed, snooze } from './actions'
import { useVault, onRecordSaved } from '../store/vault'
import { protectPushedAlarms, recentlyPushedTasks } from '../sync/reminderPush'

export const NAG_MIN = 15
const NAG_COUNT = 8 // keep nagging ~2 hours on Android while app is closed
const WINDOW_DAYS = 10 // the vault is locked in the background, so we can only pre-schedule this far
const CATCH_UP_MS = 5 * 60_000
const DAY = 864e5
import { getMeta, setMeta } from '../db/db'
import { everyLabel, everySlots, withWindow } from './every'
import { applyRepayment, isUdhaar, remaining, udhaarDueAt } from './udhaar'
import { expiresIn, expiryReminderAt, type Expiring } from './expiry'

/** Home-screen widget: shows only when the next reminder rings, never its title. */
const EmberWidget = registerPlugin<{ setNext(o: { at: number }): Promise<void> }>('EmberWidget')

export interface Alert { key: string; recId: string; title: string; body: string; at: number; slot?: string
  /** Interval reminder: its period in ms. It rings once and shows its title (the user chose that). */
  every?: number }

export function alertsFor(records: AnyRecord[], from: number, to: number): Alert[] {
  const out: Alert[] = []
  for (const r of records) {
    if (r.deletedAt) continue
    const snoozed = r.snoozedUntil && r.snoozedUntil > from ? r.snoozedUntil : 0
    if (r.type === 'task' && (r as Task).every) {
      const t = r as Task, every = t.every!
      if (t.done) continue
      for (const at of everySlots(every, Math.max(from, t.createdAt), to)) {
        if (every.lastAck && at <= every.lastAck) continue
        out.push({ key: `every:${t.id}:${at}`, recId: t.id, title: t.title, body: everyLabel(withWindow(every)), at, every: every.minutes * 60000 })
      }
    } else if (r.type === 'task') {
      const t = r as Task
      if (t.done || !t.remind || !t.due) continue
      out.push({ key: `task:${t.id}:${t.due}`, recId: t.id, title: t.title, body: t.priority === 'high' ? 'Important task' : 'Task', at: Math.max(t.due, snoozed) })
    } else if (r.type === 'bill') {
      const b = r as Bill
      if (b.remindDaysBefore < 0) continue
      const pre = b.due - b.remindDaysBefore * DAY
      out.push({ key: `bill:${b.id}:${b.due}`, recId: b.id, title: `${b.title}${b.amount ? ` — ₹${b.amount}` : ''}`, body: `Bill due ${new Date(b.due).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`, at: Math.max(pre, snoozed) })
    } else if (r.type === 'date') {
      const d = r as ImpDate
      const occ = dateOccurrence(d, from - 2 * DAY)
      if (d.ackedFor === occ) continue
      const at = Math.max(occ - d.remindDaysBefore * DAY + 9 * 3600e3, snoozed)
      out.push({ key: `date:${d.id}:${occ}`, recId: d.id, title: d.title, body: `${d.kind[0].toUpperCase() + d.kind.slice(1)} on ${new Date(occ).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`, at })
    } else if (r.type === 'vault' && typeof r.expires === 'number' && !r.secureSpace) {
      const v = r as Expiring
      if (v.expiryAckedFor === v.expires) continue
      out.push({ key: `expiry:${v.id}:${v.expires}`, recId: v.id, title: `${v.title} ${expiresIn(v.expires, from + DAY)}`, body: 'Document expiry', at: Math.max(expiryReminderAt(v), snoozed) })
    } else if (isUdhaar(r)) {
      const left = remaining(r)
      if (left <= 0) continue
      const due = udhaarDueAt(r), who = r.person?.trim() || (r.kind === 'lent' ? 'Someone' : 'someone')
      out.push({ key: `udhaar:${r.id}:${due}`, recId: r.id, title: r.kind === 'lent' ? `${who} owes you ₹${left}` : `You owe ${who} ₹${left}`, body: 'Lent and borrowed', at: Math.max(due, snoozed) })
    } else if (r.type === 'med') {
      const m = r as Med
      if (!m.active) continue
      for (let day = new Date(from - DAY); day.getTime() < to; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
        for (const t of m.times) {
          const [h, mi] = t.split(':').map(Number)
          const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, mi).getTime()
          const slot = `${dayKey(day)} ${t}`
          if (m.taken[slot]) continue
          if (at < m.createdAt - 60000) continue
          out.push({ key: `med:${m.id}:${slot}`, recId: m.id, title: `💊 ${m.name}${m.dose ? ` (${m.dose})` : ''}`, body: `Medicine at ${t}`, at: Math.max(at, snoozed), slot })
        }
      }
    }
  }
  return out.filter((a) => a.at < to).sort((a, b) => a.at - b.at)
}

/** Alerts that are due now (and not older than a day). */
export const dueNow = (records: AnyRecord[], now = Date.now()) => alertsFor(records, now - DAY, now + 1).filter((a) => a.at <= now && now - a.at < (a.every ?? DAY))

export function newlySyncedDueTasks(alerts: Alert[], incoming: ReadonlySet<string>, now: number) {
  return alerts.filter((alert) =>
    alert.key.startsWith('task:') && incoming.has(alert.recId) && alert.at <= now && now - alert.at <= CATCH_UP_MS)
}

export async function act(alert: Alert, action: 'done' | 'snooze15' | 'snooze60' | 'stop') {
  const r = useVault.getState().records[alert.recId]
  if (!r) return
  if (r.type === 'task' && r.every) {
    // One ping: Done or snooze just quiets it. Stop ends the whole series.
    if (action === 'stop') return completeTask(r)
    return useVault.getState().save({ ...r, every: { ...r.every, lastAck: Math.max(r.every.lastAck ?? 0, alert.at) } })
  }
  if (action !== 'done') return snooze(r, action === 'snooze15' ? 15 : 60)
  if (r.type === 'task') return completeTask(r)
  if (r.type === 'bill') return payBill(r)
  if (r.type === 'vault' && r.expires) return useVault.getState().save({ ...r, expiryAckedFor: r.expires })
  if (isUdhaar(r)) { const [settled] = applyRepayment([r], remaining(r)); return settled && useVault.getState().save(settled) }
  if (r.type === 'date') return ackDate(r)
  if (r.type === 'med' && alert.slot) return takeMed(r, alert.slot)
}

// ---------------- Web loop ----------------
const REMINDER_TITLE = 'Ember reminder'
const REMINDER_BODY = 'Open Ember to view.'
const lastShown = new Map<string, number>()
export function startWebReminderLoop(onDue: (alerts: Alert[]) => void) {
  const tick = () => {
    const { records, status } = useVault.getState()
    if (status !== 'unlocked') return
    const due = dueNow(Object.values(records))
    onDue(due)
    if (Capacitor.isNativePlatform() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const now = Date.now()
    for (const a of due) {
      const last = lastShown.get(a.key)
      if (last && (a.every || now - last < NAG_MIN * 60000)) continue
      lastShown.set(a.key, now)
      if (a.every) new Notification(a.title, { body: a.body, tag: String(hashId(a.key)) })
      else new Notification(REMINDER_TITLE, { body: REMINDER_BODY, tag: String(hashId(a.key)), requireInteraction: true })
    }
  }
  tick()
  const id = setInterval(tick, 20000)
  return () => clearInterval(id)
}

// ---------------- Android native scheduling ----------------
const hashId = reminderId
const nagId = (key: string, k: number) => reminderId(key + ':' + k)
type AlertRef = Pick<Alert, 'key' | 'recId' | 'slot'>
const alertRef = ({ key, recId, slot }: AlertRef): AlertRef => ({ key, recId, slot })

/** Right away (even while locked): stop this alert's repeats; for snooze, ring once more later. */
async function quietNow(a: AlertRef, action: string) {
  const { LocalNotifications } = await import('@capacitor/local-notifications')
  await LocalNotifications.cancel({ notifications: [...Array(NAG_COUNT).keys()].map((k) => ({ id: nagId(a.key, k) })).concat({ id: hashId(a.key + ':snooze') }) })
  if (action === 'snooze15' || action === 'snooze60') {
    const at = new Date(Date.now() + (action === 'snooze15' ? 15 : 60) * 60000)
    await LocalNotifications.schedule({ notifications: [{ id: hashId(a.key + ':snooze'), title: REMINDER_TITLE, body: REMINDER_BODY, schedule: { at, allowWhileIdle: true }, channelId: 'reminders', actionTypeId: 'ALERT', extra: { alert: alertRef(a) } }] })
  }
}

let scheduling: Promise<void> = Promise.resolve()
export async function rescheduleNative(incoming?: ReadonlySet<string>) {
  if (!Capacitor.isNativePlatform()) return
  scheduling = scheduling.catch(() => null).then(async () => {
    if (useVault.getState().status !== 'unlocked') return
    const { LocalNotifications } = await import('@capacitor/local-notifications')
    const pending = await LocalNotifications.getPending()
    const protectedIds = await protectPushedAlarms(useVault.getState().records)
    if (useVault.getState().status !== 'unlocked') return
    const toCancel = pending.notifications.filter((n) => !protectedIds.has(n.id)).map((n) => ({ id: n.id }))
    const now = Date.now()
    const alerts = alertsFor(Object.values(useVault.getState().records), now - DAY, now + WINDOW_DAYS * DAY)
    type N = { id: number; title: string; body: string; schedule: { at: Date; allowWhileIdle: boolean }; channelId: string; actionTypeId?: string; extra?: unknown }
    const plan = JSON.parse(planAlarms(
      JSON.stringify(alerts.map(({ key, at, every }) => ({ key, at, nag: !every }))), Uint32Array.from(protectedIds), now,
    )) as { source: number; id: number; at: number }[]
    const notifications: N[] = plan.map(({ source, id, at }) => {
      const alert = alerts[source]
      return {
        id, title: alert.every ? alert.title : REMINDER_TITLE, body: alert.every ? alert.body : REMINDER_BODY,
        schedule: { at: new Date(at), allowWhileIdle: true }, channelId: 'reminders', actionTypeId: alert.every ? 'EVERY' : 'ALERT',
        extra: { alert: alertRef(alert) },
      }
    })
    // Interval series are planned only ~150 pings ahead; ask for an app open before they run out.
    const lastPing = new Map<string, number>()
    for (const p of plan) if (alerts[p.source].every) lastPing.set(alerts[p.source].recId, Math.max(lastPing.get(alerts[p.source].recId) ?? 0, p.at))
    const intervalEnds = [...lastPing.values()]
    const refillAt = Math.min(now + (WINDOW_DAYS - 1) * DAY, ...intervalEnds.map((end) => end - 3600e3).filter((at) => at > now))
    if (toCancel.length) await LocalNotifications.cancel({ notifications: toCancel })
    // Nudge before the pre-scheduled window runs out (reminders can't be planned while locked).
    notifications.push({ id: 1_999_999_999, title: 'Ember', body: 'Open Ember once so your reminders keep coming.', schedule: { at: new Date(refillAt), allowWhileIdle: true }, channelId: 'reminders' })
    // Prompt for the brief without persisting a copy of it in Android notifications.
    const st = useVault.getState().settings
    for (let d = 0; d < 3; d++) for (const when of ['morning', 'night'] as const) {
      const [h, m] = (when === 'morning' ? st.morningTime : st.nightTime).split(':').map(Number)
      const at = new Date(now + d * DAY); at.setHours(h, m, 0, 0)
      if (at.getTime() <= now) continue
      notifications.push({ id: 1_999_999_900 + d * 2 + (when === 'morning' ? 0 : 1), title: when === 'morning' ? '☀️ Your plan for today' : '🌙 Your day in review', body: REMINDER_BODY, schedule: { at, allowWhileIdle: true }, channelId: 'reminders' })
    }
    // Weekly review: next Sunday, half an hour after the night review.
    const [nh, nm] = st.nightTime.split(':').map(Number)
    const sunday = new Date(now); sunday.setDate(sunday.getDate() + ((7 - sunday.getDay()) % 7)); sunday.setHours(nh, nm + 30, 0, 0)
    if (sunday.getTime() <= now) sunday.setDate(sunday.getDate() + 7)
    notifications.push({ id: 1_999_999_950, title: '🗓️ Your week in review', body: REMINDER_BODY, schedule: { at: sunday, allowWhileIdle: true }, channelId: 'reminders' })
    if (notifications.length) await LocalNotifications.schedule({ notifications })
    const next = plan.map((p) => p.at).filter((at) => at > now).sort((x, y) => x - y)[0] ?? 0
    await EmberWidget.setNext({ at: next }).catch(() => null)
    if (incoming?.size) {
      const alreadyPushed = await recentlyPushedTasks(useVault.getState().records)
      const late = newlySyncedDueTasks(alerts, incoming, Date.now()).filter((alert) => !alreadyPushed.has(alert.recId))
      if (late.length) await LocalNotifications.schedule({ notifications: late.map((alert) => ({
        id: nagId(alert.key, 0), title: REMINDER_TITLE, body: REMINDER_BODY, channelId: 'reminders', actionTypeId: 'ALERT', extra: { alert: alertRef(alert) },
      })) })
    }
  })
  await scheduling
}

export async function setupNative() {
  if (!Capacitor.isNativePlatform()) return
  const { LocalNotifications } = await import('@capacitor/local-notifications')
  await LocalNotifications.requestPermissions()
  await LocalNotifications.createChannel({ id: 'reminders', name: 'Reminders', importance: 5, vibration: true, visibility: 0 })
  await LocalNotifications.registerActionTypes({
    types: [{ id: 'ALERT', actions: [
      { id: 'done', title: 'Done ✓' }, { id: 'snooze15', title: '15 min' }, { id: 'snooze60', title: '1 hour' },
      { id: 'reply', title: 'Reply', input: true, inputPlaceholder: 'e.g. tomorrow at 10 am' },
    ] }, { id: 'EVERY', actions: [{ id: 'done', title: 'Done ✓' }, { id: 'stop', title: 'Stop these' }] }],
  })
  await LocalNotifications.addListener('localNotificationActionPerformed', async (ev) => {
    const a = ev.notification.extra?.alert as AlertRef | undefined
    if (!a) return
    if (ev.actionId === 'stop') {
      // Silence the rest of the series right away, even while the vault is locked.
      const { notifications } = await LocalNotifications.getPending()
      const series = notifications.filter((n) => (n.extra as { alert?: AlertRef } | undefined)?.alert?.recId === a.recId).map((n) => ({ id: n.id }))
      if (series.length) await LocalNotifications.cancel({ notifications: series }).catch(() => null)
      await setMeta('pendingActions', [...((await getMeta<Stored[]>('pendingActions')) ?? []), { key: a.key, recId: a.recId, action: 'stop' }])
    } else if (ev.actionId === 'done' || ev.actionId === 'snooze15' || ev.actionId === 'snooze60') {
      await quietNow(a, ev.actionId).catch(() => null)
      // Saving needs the vault unlocked; keep the action on disk (ids only) until then.
      await setMeta('pendingActions', [...((await getMeta<Stored[]>('pendingActions')) ?? []), { key: a.key, recId: a.recId, slot: a.slot, action: ev.actionId }])
    } else if (ev.actionId === 'reply' && ev.inputValue) replies.push({ a, input: ev.inputValue })
    flushPending()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  onRecordSaved(() => { clearTimeout(timer); timer = setTimeout(rescheduleNative, 1500) })
}

type Stored = { key: string; recId: string; slot?: string; action: 'done' | 'snooze15' | 'snooze60' | 'stop' }
const replies: { a: AlertRef; input: string }[] = []
export let onReplyText: ((text: string, a: AlertRef) => void) | null = null
export const setReplyHandler = (f: typeof onReplyText) => { onReplyText = f }
export async function flushPending() {
  if (useVault.getState().status !== 'unlocked') return
  const stored = (await getMeta<Stored[]>('pendingActions')) ?? []
  if (stored.length) {
    await setMeta('pendingActions', [])
    for (const p of stored) await act({ key: p.key, recId: p.recId, slot: p.slot, title: '', body: '', at: 0 }, p.action)
  }
  while (replies.length) { const p = replies.shift()!; onReplyText?.(p.input, p.a) }
  await rescheduleNative()
}
