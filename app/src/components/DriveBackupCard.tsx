import { For, Show, createSignal } from 'solid-js'
import { CloudUpload } from 'lucide-solid'
import { Btn, Card, toast, useBusy } from './ui'
import { useVault } from '../store/vault'
import { DRIVE_KEEP, listDriveBackups, maybeDailyDriveBackup, restoreDriveBackup, type DriveBackup } from '../sync/driveBackup'

/** Daily encrypted backup to Google Drive, with a list to restore from. */
export function DriveBackupCard() {
  const settings = useVault((s) => s.settings)
  const [busy, run] = useBusy()
  const [list, setList] = createSignal<DriveBackup[]>()
  const last = () => settings().lastDriveBackup
  return <Card>
    <h3 class="flex items-center gap-2 font-medium"><CloudUpload size={16} />Google Drive backup</h3>
    <p class="mt-1 text-sm text-neutral-400">Every day Ember saves an encrypted backup to your Google Drive{settings().googleEmail ? ` (${settings().googleEmail})` : ''}. The last {DRIVE_KEEP} days are kept. Google sees only sealed files.</p>
    <p class="mt-1 text-xs text-neutral-500">Last backup: {last() ? new Date(last()!).toLocaleString() : 'not yet'}</p>
    <div class="mt-3 flex flex-wrap gap-2">
      <Btn disabled={busy()} onClick={() => run(async () => { if (await maybeDailyDriveBackup(true, Date.now(), true)) toast('Backed up to Google Drive'); else toast('Drive backup is not available in this app') })}>Back up now</Btn>
      <Btn variant="soft" disabled={busy()} onClick={() => run(async () => setList(await listDriveBackups(true)))}>Restore from Drive…</Btn>
    </div>
    <Show when={list()}>{(items) => <div class="mt-3 border-t border-neutral-800 pt-3">
      <Show when={items().length} fallback={<p class="text-sm text-neutral-400">No backups in Drive yet.</p>}>
        <p class="text-sm text-neutral-400">Restoring adds what the backup has back into this vault. Nothing here is deleted.</p>
        <ul class="mt-2 space-y-1"><For each={items()}>{(b) => <li class="flex items-center justify-between gap-2 text-sm">
          <span>{new Date(`${b.day}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} <span class="text-xs text-neutral-500">· {Math.round(b.size / 1024)} KB</span></span>
          <Btn variant="ghost" disabled={busy()} onClick={() => run(async () => {
            if (!confirm(`Restore the backup from ${b.day}? Items from it are added back; nothing is deleted.`)) return
            const n = await restoreDriveBackup(b.id)
            toast(`Restored ${n} item${n === 1 ? '' : 's'} from ${b.day}`)
          })}>Restore</Btn>
        </li>}</For></ul>
      </Show>
    </div>}</Show>
  </Card>
}
