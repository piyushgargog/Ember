import { describe, expect, it, vi } from 'vitest'
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false }, registerPlugin: () => ({}) }))
import { alertsFor, dueNow, newlySyncedDueTasks, type Alert } from './reminders'
import { nextOccurrence } from './actions'
import type { AnyRecord } from '../types'

const NOW = new Date(2026, 11, 13, 10, 0).getTime()
const base = { createdAt: NOW - 864e5 * 10, updatedAt: NOW }

describe('reminders', () => {
  it('interval reminders: one alert per slot in the window, only the current one counts as ringing, acked ones are quiet', () => {
    const water = { ...base, id: 'w', type: 'task', title: 'Paani peena', remind: true, repeat: 'none', priority: 'normal', done: false,
      every: { minutes: 60, from: '09:00', to: '21:00' } } as AnyRecord
    const day = alertsFor([water], NOW, NOW + 864e5)
    expect(day.map((a) => new Date(a.at).getHours())).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 9])
    expect(day[0]).toMatchObject({ title: 'Paani peena', body: 'Every 1 hour, 9 am–9 pm', every: 3600e3 })
    const at1030 = NOW + 30 * 60e3
    expect(dueNow([water], at1030).map((a) => new Date(a.at).getHours())).toEqual([10])
    expect(dueNow([{ ...water, every: { ...(water as { every: object }).every, lastAck: NOW } } as AnyRecord], at1030)).toEqual([])
    expect(alertsFor([{ ...water, done: true } as AnyRecord], NOW, NOW + 864e5)).toEqual([])
    expect(alertsFor([{ ...water, every: { minutes: 60 } } as AnyRecord], NOW, NOW + 864e5).length).toBeGreaterThan(0) // hours not chosen: 8 am–10 pm
  })
  it('catches up only newly synced tasks that were due a few minutes ago', () => {
    const alert = (id: string, type: string, age: number): Alert => ({ key: `${type}:${id}`, recId: id, title: id, body: '', at: NOW - age })
    const late = alert('late', 'task', 60_000)
    const all = [late, alert('expired', 'task', 360_000), alert('existing', 'task', 30_000), alert('future', 'task', -30_000), alert('bill', 'bill', 50_000)]
    expect(newlySyncedDueTasks(all, new Set(['late', 'expired', 'future', 'bill']), NOW)).toEqual([late])
  })
  it('task alert at due time, none when done', () => {
    const t = { ...base, id: 't', type: 'task', title: 'Gym', due: NOW + 3600e3, remind: true, repeat: 'none', priority: 'normal', done: false } as AnyRecord
    expect(alertsFor([t], NOW, NOW + 864e5)).toHaveLength(1)
    expect(alertsFor([{ ...t, done: true } as AnyRecord], NOW, NOW + 864e5)).toHaveLength(0)
  })
  it('snooze pushes alert later', () => {
    const t = { ...base, id: 't', type: 'task', title: 'X', due: NOW - 60000, remind: true, repeat: 'none', priority: 'normal', done: false, snoozedUntil: NOW + 15 * 60000 } as AnyRecord
    expect(alertsFor([t], NOW, NOW + 864e5)[0].at).toBe(NOW + 15 * 60000)
  })
  it('bill alerts N days before due', () => {
    const b = { ...base, id: 'b', type: 'bill', title: 'Bijli', due: NOW + 2 * 864e5, repeat: 'monthly', remindDaysBefore: 1, history: [] } as AnyRecord
    expect(alertsFor([b], NOW, NOW + 3 * 864e5)[0].at).toBe(NOW + 864e5)
  })
  it('medicine alerts each slot until taken', () => {
    const m = { ...base, id: 'm', type: 'med', name: 'BP', times: ['09:00', '21:00'], active: true, taken: { '2026-12-13 09:00': NOW } } as AnyRecord
    const a = alertsFor([m], NOW - 864e5 / 2, NOW + 864e5 / 2).map((x) => x.slot)
    expect(a).toContain('2026-12-13 21:00')
    expect(a).not.toContain('2026-12-13 09:00')
  })
  it('nextOccurrence skips to the future', () => {
    const d = new Date(2026, 10, 1, 9).getTime()
    expect(new Date(nextOccurrence(d, 'monthly', NOW)).getMonth()).toBe(0) // Jan 2027
    expect(nextOccurrence(d, 'daily', NOW)).toBeGreaterThan(NOW)
  })
})
