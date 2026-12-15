// What Gemma may do with the app itself: run its everyday jobs, open a screen, and change a few
// harmless settings. Passwords, passkeys, the server and the Google connection are never reachable.
import { getMeta, setMeta } from '../db/db'
import { useVault } from '../store/vault'
import type { Run, SettingKey } from './agent'

export const RUN_LABEL: Record<Run, string> = {
  sms_scan: 'Bank SMS padhe', backup: 'Backup banaya', drive_backup: 'Drive backup', calendar_sync: 'Calendar sync',
  open_today: 'Today khola', open_tasks: 'Tasks khole', open_money: 'Money khola', open_notes: 'Notes khole',
  open_calendar: 'Calendar khola', open_settings: 'Settings kholi',
}

/** Screens are opened by the shell, which listens for this event. */
export const OPEN_EVENT = 'ember:open'

/** Runs one app job and says in a few words how it went. A job that fails says so instead of throwing. */
export async function runAppAction(run: Run): Promise<string> {
  try {
    switch (run) {
      case 'sms_scan': {
        const { scanSms } = await import('../lib/smsImport')
        const r = await scanSms()
        return `${RUN_LABEL[run]}: ${r.added} naye kharche`
      }
      case 'backup': {
        const { maybeDailyPhoneBackup } = await import('../sync/backup')
        return (await maybeDailyPhoneBackup(true)) ? RUN_LABEL[run] : 'Backup sirf phone pe banta hai'
      }
      case 'drive_backup': {
        const { maybeDailyDriveBackup } = await import('../sync/driveBackup')
        return (await maybeDailyDriveBackup(true)) ? 'Drive pe backup ho gaya' : 'Drive backup is app mein nahi hai'
      }
      case 'calendar_sync': {
        const { syncCalendar } = await import('../sync/calendar')
        const r = await syncCalendar()
        return `Calendar sync: ${r.pushed} bheje, ${r.pulled} aaye`
      }
      default:
        window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: run.slice(5) }))
        return RUN_LABEL[run]
    }
  } catch (e) {
    return `${RUN_LABEL[run]} nahi ho paya: ${e instanceof Error ? e.message : String(e)}`
  }
}

type Parsed = { value: string | number | boolean; shown: string } | string

function parseSetting(key: SettingKey, raw: string): Parsed {
  const v = raw.trim().toLowerCase()
  switch (key) {
    case 'morningTime': case 'nightTime': {
      const m = v.match(/^(\d{1,2}):(\d{2})$/)
      const h = m ? Number(m[1]) : NaN, min = m ? Number(m[2]) : NaN
      return h >= 0 && h < 24 && min >= 0 && min < 60 ? { value: `${String(h).padStart(2, '0')}:${m![2]}`, shown: `${String(h).padStart(2, '0')}:${m![2]}` } : 'time jaise 08:00'
    }
    case 'monthlyBudget': {
      const n = Number(v.replace(/[₹,\s]|rs\.?/g, ''))
      return Number.isFinite(n) && n >= 0 && n <= 1e8 ? { value: Math.round(n), shown: n ? `₹${Math.round(n)}` : 'hata diya' } : 'budget rupees mein'
    }
    case 'phoneBackup': case 'smsAuto':
      if (/^(true|yes|haan|on|1)$/.test(v)) return { value: true, shown: 'on' }
      if (/^(false|no|nahi|off|0)$/.test(v)) return { value: false, shown: 'off' }
      return 'on ya off'
  }
}

const SETTING_LABEL: Record<SettingKey, string> = {
  morningTime: 'Morning brief', nightTime: 'Night review', monthlyBudget: 'Monthly budget', phoneBackup: 'Phone backup', smsAuto: 'Auto-read SMS',
}

/** Changes one setting; returns what changed and how to put it back, or why it was refused. */
export async function changeSetting(key: SettingKey, raw: string): Promise<{ label: string; undo: () => Promise<void> } | string> {
  const p = parseSetting(key, raw)
  if (typeof p === 'string') return `${SETTING_LABEL[key]}: ${p}`
  const label = `⚙ ${SETTING_LABEL[key]} → ${p.shown}`
  if (key === 'smsAuto') {
    const old = await getMeta<boolean>('smsAuto')
    await setMeta('smsAuto', p.value)
    return { label, undo: () => setMeta('smsAuto', old) }
  }
  const v = useVault.getState()
  const old = v.settings[key]
  const value = key === 'monthlyBudget' && p.value === 0 ? undefined : p.value
  await v.updateSettings({ [key]: value })
  return { label, undo: () => useVault.getState().updateSettings({ [key]: old }) }
}
