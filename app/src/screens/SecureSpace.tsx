import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Eye, EyeOff, Lock, Plus, Shield } from 'lucide-react'
import { Btn, Card, Empty, Input, Label, Sheet, toast, toastErr } from '../components/ui'
import { live, useVault } from '../store/vault'
import { copySpaceValue, isSpaceRecord, readSpaceEntry, saveSpaceEntry, unlockSpace, type SpaceEntry, type SpaceRecord } from '../lib/secureSpace'

const EMPTY: SpaceEntry = { name: '', value: '', kind: 'password' }
const KINDS = { password: 'Password', variable: 'Environment variable', secret: 'Secret' }

export function SecureSpace({ onClose }: { onClose: () => void }) {
  const records = useVault((store) => store.records)
  const entries = live(records, 'vault').filter(isSpaceRecord)
  const hasSpace = entries.length > 0 || Object.values(records).some((item) => item.type === 'vault' && isSpaceRecord(item))
  const key = useRef<Uint8Array | null>(null)
  // Mirrors key.current for rendering; key.current is what handlers and cleanup zero out.
  const [spaceKey, setSpaceKey] = useState<Uint8Array | null>(null)
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [issue, setIssue] = useState('')
  const [editor, setEditor] = useState<{ previous?: SpaceRecord; value: SpaceEntry } | null>(null)
  const [reveal, setReveal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [remove, setRemove] = useState(false)
  const lock = useCallback(() => {
    key.current?.fill(0)
    key.current = null
    setSpaceKey(null)
    setOpen(false)
    setPassword('')
    setRepeat('')
    setEditor(null)
    setReveal(false)
    setRemove(false)
    setIssue('')
  }, [])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const reset = () => { clearTimeout(timer); if (key.current) timer = setTimeout(lock, 60_000) }
    const visibility = () => { if (document.hidden) lock() }
    reset()
    window.addEventListener('pointerdown', reset, { passive: true })
    window.addEventListener('keydown', reset)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', lock)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointerdown', reset)
      window.removeEventListener('keydown', reset)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', lock)
    }
  }, [lock, open])
  useEffect(() => () => { key.current?.fill(0); key.current = null }, [])

  const decoded = spaceKey ? entries.flatMap((record) => {
    try { return [{ record, value: readSpaceEntry(spaceKey, record) }] } catch { return [] }
  }) : []

  const openSpace = () => {
    setIssue('')
    if (password.trim().length < 16) { setIssue('Use at least 16 characters.'); return }
    if (!hasSpace && repeat !== password) { setIssue('The passphrases do not match.'); return }
    const candidate = unlockSpace(password)
    try {
      const sealed = Object.values(records).filter((item): item is SpaceRecord => item.type === 'vault' && isSpaceRecord(item))
      const verified = !sealed.length || sealed.some((item) => {
        try { readSpaceEntry(candidate, item); return true } catch { return false }
      })
      if (!verified) throw new Error('Secure Space did not unlock. Check your passphrase.')
      key.current = candidate
      setSpaceKey(candidate)
      setOpen(true)
      setPassword('')
      setRepeat('')
    } catch (error) {
      candidate.fill(0)
      throw error
    }
  }

  return <Sheet open onClose={onClose} title="Secure Space">
    {!open ? <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      try { openSpace() } catch (error) { setIssue(error instanceof Error ? error.message : 'Secure Space did not unlock.') }
    }}>
      <p className="text-sm text-neutral-400">{hasSpace ? 'Unlock with your Secure Space passphrase. It locks again after one minute or when you leave the app.' : 'Choose a separate passphrase of at least 16 characters. Ember cannot recover it, and the Recovery Kit does not include it.'}</p>
      <label className="block text-sm">Secure Space passphrase
        <Input type="password" autoComplete={hasSpace ? 'current-password' : 'new-password'} value={password} maxLength={256} onChange={(event) => setPassword(event.target.value)} />
      </label>
      {!hasSpace && <label className="block text-sm">Repeat passphrase
        <Input type="password" autoComplete="new-password" value={repeat} maxLength={256} onChange={(event) => setRepeat(event.target.value)} />
      </label>}
      {issue && <p className="text-sm text-kiln" role="alert">{issue}</p>}
      <Btn type="submit"><Shield size={15} className="mr-1 inline" />{hasSpace ? 'Unlock' : 'Open Secure Space'}</Btn>
    </form> : <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Btn onClick={() => { setEditor({ value: EMPTY }); setReveal(false); setRemove(false) }}><Plus size={15} className="mr-1 inline" />Add secret</Btn>
        <Btn variant="soft" onClick={lock}><Lock size={15} className="mr-1 inline" />Lock</Btn>
      </div>
      {entries.length > decoded.length && <p className="text-sm text-glow">Some entries were saved with a different Secure Space passphrase.</p>}
      {!decoded.length && <Empty>No secrets yet. Add API keys, environment variables or passwords you never want the AI to see.</Empty>}
      {decoded.map(({ record, value }) => <Card key={record.id} className="flex items-center gap-3">
        <div className="min-w-0 flex-1"><div className="break-words">{value.name}</div>
          <div className="text-sm text-neutral-400">{KINDS[value.kind]}{record.title.startsWith('Conflict copy') ? ', conflict copy' : ''}</div></div>
        <Btn variant="soft" onClick={() => { setEditor({ previous: record, value }); setReveal(false); setRemove(false) }}>Open</Btn>
      </Card>)}
      {editor && <Card className="space-y-3">
        <form className="space-y-3" onSubmit={async (event) => {
          event.preventDefault()
          const currentKey = key.current
          if (!currentKey || saving) return
          setSaving(true)
          try {
            await saveSpaceEntry(currentKey, { ...editor.value, name: editor.value.name.trim() }, editor.previous)
            setEditor(null)
            setReveal(false)
            toast('Secret saved')
          } catch (error) { toastErr(error) } finally { setSaving(false) }
        }}>
          <label className="block text-sm">Name or variable key
            <Input value={editor.value.name} maxLength={256} onChange={(event) => setEditor({ ...editor, value: { ...editor.value, name: event.target.value } })} required />
          </label>
          <label className="block text-sm">Type
            <select aria-label="Entry type" className="mt-1 w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2" value={editor.value.kind}
              onChange={(event) => setEditor({ ...editor, value: { ...editor.value, kind: event.target.value as SpaceEntry['kind'] } })}>
              {Object.entries(KINDS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
            </select>
          </label>
          <Label>Value</Label>
          <textarea aria-label="Secret value" spellCheck={false} autoComplete="off" maxLength={32768} rows={3} required
            className="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2 font-mono"
            style={{ WebkitTextSecurity: reveal ? 'none' : 'disc' } as CSSProperties}
            value={editor.value.value} onChange={(event) => setEditor({ ...editor, value: { ...editor.value, value: event.target.value } })} />
          <div className="flex flex-wrap gap-2">
            <Btn type="submit" disabled={saving}>Save</Btn>
            <Btn type="button" variant="soft" aria-pressed={reveal} aria-label={reveal ? 'Hide value' : 'Reveal value'} onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff size={16} /> : <Eye size={16} />}</Btn>
            <Btn type="button" variant="soft" onClick={async () => {
              try { await copySpaceValue(editor.value.value); toast('Copied to clipboard') } catch (error) { toastErr(error) }
            }}>Copy value</Btn>
            <Btn type="button" variant="ghost" onClick={() => { setEditor(null); setReveal(false) }}>Cancel</Btn>
            {editor.previous && <Btn type="button" variant="danger" disabled={saving} onClick={async () => {
              const previous = editor.previous
              if (!previous || !key.current || saving) return
              if (!remove) { setRemove(true); return }
              setSaving(true)
              try {
                await useVault.getState().save({ ...previous, deletedAt: Date.now() }, { expectedUpdatedAt: previous.updatedAt })
                setEditor(null); setReveal(false); setRemove(false)
                toast('Secret moved to Trash')
              } catch (error) { toastErr(error) } finally { setSaving(false) }
            }}>{remove ? 'Confirm move to Trash' : 'Move to Trash'}</Btn>}
          </div>
        </form>
      </Card>}
    </div>}
  </Sheet>
}
