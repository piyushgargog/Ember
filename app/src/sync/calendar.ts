// Two-way Google Calendar sync with a dedicated "Ember" calendar.
// Medicines/health are NEVER sent to Google (user decision). Items pushed to Google
// are not end-to-end encrypted — that's the trade-off the user accepted.
import type { AnyRecord, Bill, ImpDate, Task } from '../types'
import { gfetch } from './google'
import { newId, useVault } from '../store/vault'
import { dateOccurrence } from '../lib/actions'

const API = 'https://www.googleapis.com/calendar/v3'
type Ev = {
  id: string; status?: string; summary?: string; description?: string; updated?: string
  start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }
  extendedProperties?: { private?: Record<string, string> }
}

const syncable = (r: AnyRecord): r is Task | Bill | ImpDate =>
  !r.secret && (r.type === 'bill' || r.type === 'date' || (r.type === 'task' && !!r.due))

async function calendarId(): Promise<string> {
  const v = useVault.getState()
  if (v.settings.calendarId) return v.settings.calendarId
  const list = await (await gfetch(`${API}/users/me/calendarList`)).json()
  let cal = (list.items ?? []).find((c: { summary: string }) => c.summary === 'Ember')
  if (!cal) cal = await (await gfetch(`${API}/calendars`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ summary: 'Ember' }) })).json()
  await v.updateSettings({ calendarId: cal.id })
  return cal.id
}

function toEvent(r: Task | Bill | ImpDate) {
  const base = { extendedProperties: { private: { trackerId: r.id, trackerType: r.type } }, reminders: { useDefault: false, overrides: [] } }
  if (r.type === 'date') {
    const d = new Date(dateOccurrence(r)), ds = d.toISOString().slice(0, 10)
    const e = new Date(d.getTime() + 864e5).toISOString().slice(0, 10)
    return { ...base, summary: r.title, description: r.notes ?? '', start: { date: ds }, end: { date: e }, recurrence: r.yearly ? ['RRULE:FREQ=YEARLY'] : undefined }
  }
  const start = r.type === 'task' ? r.due! : r.due
  const summary = r.type === 'bill' ? `💸 ${r.title}${r.amount ? ` ₹${r.amount}` : ''}` : r.title
  const rr = r.repeat !== 'none' ? [`RRULE:FREQ=${r.repeat.toUpperCase()}`] : undefined
  return { ...base, summary, description: r.notes ?? '', start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 30 * 60000).toISOString() }, recurrence: rr }
}

export async function syncCalendar(): Promise<{ pushed: number; pulled: number }> {
  const v = useVault.getState()
  const cal = await calendarId()
  const enc = encodeURIComponent(cal)
  let pushed = 0, pulled = 0
  const lastPush = v.settings.calLastPush ?? 0

  // ---- push local changes ----
  for (const r of Object.values(useVault.getState().records)) {
    if (!syncable(r) || r.calSync === false) continue
    if (r.updatedAt <= lastPush && r.calEventId) continue
    try {
      if (r.deletedAt || (r.type === 'task' && r.done)) {
        if (r.calEventId) { await gfetch(`${API}/calendars/${enc}/events/${r.calEventId}`, { method: 'DELETE' }).catch(() => null); await v.save({ ...r, calEventId: undefined }, { silent: true }) }
        continue
      }
      const body = JSON.stringify(toEvent(r))
      const res = r.calEventId
        ? await gfetch(`${API}/calendars/${enc}/events/${r.calEventId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body })
        : await gfetch(`${API}/calendars/${enc}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
      const ev = await res.json()
      if (ev.id !== r.calEventId) await v.save({ ...r, calEventId: ev.id }, { silent: true })
      pushed++
    } catch (e) { console.warn('calendar push failed', r.id, e) }
  }

  // ---- pull remote changes ----
  const params = new URLSearchParams({ showDeleted: 'true', maxResults: '250' })
  if (v.settings.calSyncToken) params.set('syncToken', v.settings.calSyncToken)
  else params.set('timeMin', new Date(Date.now() - 30 * 864e5).toISOString())
  let pageToken: string | undefined, nextSync: string | undefined
  try {
    do {
      if (pageToken) params.set('pageToken', pageToken)
      const page = await (await gfetch(`${API}/calendars/${enc}/events?${params}`)).json()
      for (const ev of (page.items ?? []) as Ev[]) pulled += await applyRemote(ev)
      pageToken = page.nextPageToken; nextSync = page.nextSyncToken
    } while (pageToken)
  } catch (e) {
    if (String(e).includes('410')) await v.updateSettings({ calSyncToken: undefined }) // token expired: full resync next time
    else throw e
  }
  await useVault.getState().updateSettings({ calSyncToken: nextSync, calLastPush: Date.now() })
  return { pushed, pulled }
}

async function applyRemote(ev: Ev): Promise<number> {
  const v = useVault.getState()
  const tid = ev.extendedProperties?.private?.trackerId
  const rec = tid ? v.records[tid] : Object.values(v.records).find((r) => r.calEventId === ev.id)
  const updated = ev.updated ? Date.parse(ev.updated) : Date.now()
  const startMs = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : ev.start?.date ? Date.parse(ev.start.date + 'T09:00:00') : undefined
  if (ev.status === 'cancelled') {
    if (rec && !rec.deletedAt) { await v.save({ ...rec, deletedAt: Date.now(), calEventId: undefined }); return 1 }
    return 0
  }
  if (rec) {
    if (updated <= rec.updatedAt + 5000) return 0 // our own push echoing back
    const title = (ev.summary ?? '').replace(/^💸\s*/, '').replace(/\s*₹\d+$/, '')
    if (rec.type === 'task') { await v.save({ ...rec, title: title || rec.title, due: startMs ?? rec.due }); return 1 }
    if (rec.type === 'bill') { await v.save({ ...rec, title: title || rec.title, due: startMs ?? rec.due }); return 1 }
    if (rec.type === 'date') { await v.save({ ...rec, title: title || rec.title, date: startMs ?? rec.date }); return 1 }
    return 0
  }
  // Event created directly in Google Calendar's Ember calendar -> new task here.
  if (!ev.summary) return 0
  const now = Date.now()
  const t: Task = { id: newId(), type: 'task', title: ev.summary, notes: ev.description, due: startMs, remind: !!startMs, repeat: 'none', priority: 'normal', done: false, createdAt: now, updatedAt: now, calEventId: ev.id }
  await v.save(t)
  return 1
}

/** Events from the user's main Google Calendar, shown on Today. */
export async function todaysGoogleEvents(): Promise<{ title: string; at: string }[]> {
  const s = new Date(); s.setHours(0, 0, 0, 0)
  const e = new Date(s.getTime() + 2 * 864e5)
  const q = new URLSearchParams({ timeMin: s.toISOString(), timeMax: e.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '20' })
  const r = await (await gfetch(`${API}/calendars/primary/events?${q}`, {}, false)).json()
  return (r.items ?? []).map((ev: Ev) => ({ title: ev.summary ?? '(no title)', at: ev.start?.dateTime ?? ev.start?.date ?? '' }))
}
