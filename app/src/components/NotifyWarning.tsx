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
  return <Card className="mb-6 flex flex-wrap items-center gap-3 border-kiln/40 bg-kiln/10 text-sm">
    <div className="min-w-0 flex-1"><div className="font-medium text-neutral-100">Reminders can’t ring yet</div>
      <div className="text-neutral-300">Allow notifications{Capacitor.isNativePlatform() ? ' and exact alarms' : ''} so Ember can remind you on time.</div></div>
    <Btn className="px-3.5 py-2" onClick={fix}>Allow notifications</Btn></Card>
}
