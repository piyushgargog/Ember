// Expiry dates on vault documents (passport, licence, insurance): when to remind and what is coming up.
import type { AnyRecord, VaultItem } from '../types'

const DAY = 864e5
export const DEFAULT_EXPIRY_NOTICE = 30

export type Expiring = VaultItem & { expires: number }
const hasExpiry = (r: AnyRecord): r is Expiring => r.type === 'vault' && !r.deletedAt && !r.secureSpace && typeof r.expires === 'number'

/** The reminder goes off at 10 am, the chosen number of days before the expiry date. */
export function expiryReminderAt(v: Expiring): number {
  const e = new Date(v.expires)
  return new Date(e.getFullYear(), e.getMonth(), e.getDate() - (v.expiryNoticeDays ?? DEFAULT_EXPIRY_NOTICE), 10, 0, 0, 0).getTime()
}

/** Documents whose reminder time has come (or that already expired) and were not acknowledged. */
export function expiringSoon(records: AnyRecord[], now = Date.now()): Expiring[] {
  return records.filter(hasExpiry)
    .filter((v) => v.expiryAckedFor !== v.expires && expiryReminderAt(v) <= now && v.expires > now - 30 * DAY)
    .sort((a, b) => a.expires - b.expires)
}

export const expiryAlertsFor = (records: AnyRecord[]) => records.filter(hasExpiry).filter((v) => v.expiryAckedFor !== v.expires)

export function expiresIn(ms: number, now = Date.now()): string {
  const days = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY)
  if (days < 0) return `expired ${-days} day${days === -1 ? '' : 's'} ago`
  if (days === 0) return 'expires today'
  if (days < 14) return `expires in ${days} day${days === 1 ? '' : 's'}`
  if (days < 60) return `expires in ${Math.round(days / 7)} weeks`
  return `expires ${new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}`
}
