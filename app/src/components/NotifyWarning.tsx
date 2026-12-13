// Reminders are useless if notifications are blocked — say so on the Today screen.
import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Btn, Card } from './ui'

export function NotifyWarning() {
  const [off, setOff] = useState(false)
  const check = async () => {
    if (Capacitor.isNativePlatform()) {
      const { LocalNotifications } = await import('@capacitor/local-notifications')
      const p = await LocalNotifications.checkPermissions()
      const ex = await LocalNotifications.checkExactNotificationSetting().catch(() => ({ exact_alarm: 'granted' }))
      setOff(p.display !== 'granted' || (ex as { exact_alarm: string }).exact_alarm !== 'granted')
    } else setOff(typeof Notification !== 'undefined' && Notification.permission !== 'granted')
  }
  useEffect(() => { check().catch(() => null) }, [])
  if (!off) return null
  const fix = async () => {
    if (Capacitor.isNativePlatform()) {
      const { LocalNotifications } = await import('@capacitor/local-notifications')
      const p = await LocalNotifications.requestPermissions()
      if (p.display === 'granted') await LocalNotifications.changeExactNotificationSetting().catch(() => null)
    } else if (typeof Notification !== 'undefined') await Notification.requestPermission()
    check().catch(() => null)
  }
  return <Card className="mb-4 border-red-500/40 bg-red-500/5 text-sm"><div className="font-medium text-red-300">Reminders are blocked</div>
    <div className="text-neutral-400">Allow notifications (and exact alarms) or Ember can’t remind you on time.</div>
    <Btn className="mt-2 px-3 py-1.5" onClick={fix}>Allow</Btn></Card>
}
