import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from 'solid-js'
import { Eye, EyeOff, Lock, Plus, Shield } from 'lucide-solid'
import { Btn, Card, Empty, Input, Label, Sheet, toast, toastErr } from '../components/ui'
import { live, useVault } from '../store/vault'
import { copySpaceValue, isSpaceRecord, readSpaceEntry, saveSpaceEntry, unlockSpace, type SpaceEntry, type SpaceRecord } from '../lib/secureSpace'

const EMPTY: SpaceEntry = { name: '', value: '', kind: 'password' }
const KINDS = { password: 'Password', variable: 'Environment variable', secret: 'Secret' }

export function SecureSpace(props: { onClose: () => void }) {
  const records = useVault((store) => store.records)
  const entries = createMemo(() => live(records(), 'vault').filter(isSpaceRecord))
  const hasSpace = () => entries().length > 0 || Object.values(records()).some((item) => item.type === 'vault' && isSpaceRecord(item))
  // The key lives only here; lock() zeroes it.
  let key: Uint8Array | null = null
  const [spaceKey, setSpaceKey] = createSignal<Uint8Array | null>(null)
  const [password, setPassword] = createSignal('')
  const [repeat, setRepeat] = createSignal('')
  const [issue, setIssue] = createSignal('')
  const [editor, setEditor] = createSignal<{ previous?: SpaceRecord; value: SpaceEntry } | null>(null)
  const [reveal, setReveal] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [remove, setRemove] = createSignal(false)
  const lock = () => {
    key?.fill(0)
    key = null
    setSpaceKey(null)
    setPassword('')
    setRepeat('')
    setEditor(null)
    setReveal(false)
    setRemove(false)
    setIssue('')
  }
  const open = () => !!spaceKey()

  createEffect(() => {
    if (!open()) return
    let timer: ReturnType<typeof setTimeout>
    const reset = () => { clearTimeout(timer); if (key) timer = setTimeout(lock, 60_000) }
    const visibility = () => { if (document.hidden) lock() }
    reset()
    window.addEventListener('pointerdown', reset, { passive: true })
    window.addEventListener('keydown', reset)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', lock)
    onCleanup(() => {
      clearTimeout(timer)
      window.removeEventListener('pointerdown', reset)
      window.removeEventListener('keydown', reset)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', lock)
    })
  })
  onCleanup(() => { key?.fill(0); key = null })

  const decoded = createMemo(() => {
    const k = spaceKey()
    return k ? entries().flatMap((record) => {
      try { return [{ record, value: readSpaceEntry(k, record) }] } catch { return [] }
    }) : []
  })

  const openSpace = () => {
    setIssue('')
    if (password().trim().length < 16) { setIssue('Use at least 16 characters.'); return }
    if (!hasSpace() && repeat() !== password()) { setIssue('The passphrases do not match.'); return }
    const candidate = unlockSpace(password())
    try {
      const sealed = Object.values(records()).filter((item): item is SpaceRecord => item.type === 'vault' && isSpaceRecord(item))
      const verified = !sealed.length || sealed.some((item) => {
        try { readSpaceEntry(candidate, item); return true } catch { return false }
      })
      if (!verified) throw new Error('Secure Space did not unlock. Check your passphrase.')
      key = candidate
      setSpaceKey(candidate)
      setPassword('')
      setRepeat('')
    } catch (error) {
      candidate.fill(0)
      throw error
    }
  }
  const edit = (patch: Partial<SpaceEntry>) => setEditor((e) => e && { ...e, value: { ...e.value, ...patch } })

  return <Sheet open onClose={() => props.onClose()} title="Secure Space">
    <Show when={open()} fallback={<form class="space-y-3" onSubmit={(event) => {
      event.preventDefault()
      try { openSpace() } catch (error) { setIssue(error instanceof Error ? error.message : 'Secure Space did not unlock.') }
    }}>
      <p class="text-sm text-neutral-400">{hasSpace() ? 'Unlock with your Secure Space passphrase. It locks again after one minute or when you leave the app.' : 'Choose a separate passphrase of at least 16 characters. Ember cannot recover it, and the Recovery Kit does not include it.'}</p>
      <label class="block text-sm">Secure Space passphrase
        <Input type="password" autocomplete={hasSpace() ? 'current-password' : 'new-password'} value={password()} maxLength={256} onInput={(event) => setPassword(event.currentTarget.value)} />
      </label>
      <Show when={!hasSpace()}><label class="block text-sm">Repeat passphrase
        <Input type="password" autocomplete="new-password" value={repeat()} maxLength={256} onInput={(event) => setRepeat(event.currentTarget.value)} />
      </label></Show>
      <Show when={issue()}><p class="text-sm text-kiln" role="alert">{issue()}</p></Show>
      <Btn type="submit"><Shield size={15} class="mr-1 inline" />{hasSpace() ? 'Unlock' : 'Open Secure Space'}</Btn>
    </form>}><div class="space-y-3">
      <div class="flex flex-wrap gap-2">
        <Btn onClick={() => { setEditor({ value: { ...EMPTY } }); setReveal(false); setRemove(false) }}><Plus size={15} class="mr-1 inline" />Add secret</Btn>
        <Btn variant="soft" onClick={lock}><Lock size={15} class="mr-1 inline" />Lock</Btn>
      </div>
      <Show when={entries().length > decoded().length}><p class="text-sm text-glow">Some entries were saved with a different Secure Space passphrase.</p></Show>
      <Show when={!decoded().length}><Empty>No secrets yet. Add API keys, environment variables or passwords you never want the AI to see.</Empty></Show>
      <For each={decoded()}>{({ record, value }) => <Card class="flex items-center gap-3">
        <div class="min-w-0 flex-1"><div class="break-words">{value.name}</div>
          <div class="text-sm text-neutral-400">{KINDS[value.kind]}{record.title.startsWith('Conflict copy') ? ', conflict copy' : ''}</div></div>
        <Btn variant="soft" onClick={() => { setEditor({ previous: record, value }); setReveal(false); setRemove(false) }}>Open</Btn>
      </Card>}</For>
      <Show when={editor()}>{(ed) => <Card class="space-y-3">
        <form class="space-y-3" onSubmit={async (event) => {
          event.preventDefault()
          const currentKey = key
          if (!currentKey || saving()) return
          setSaving(true)
          try {
            await saveSpaceEntry(currentKey, { ...ed().value, name: ed().value.name.trim() }, ed().previous)
            setEditor(null)
            setReveal(false)
            toast('Secret saved')
          } catch (error) { toastErr(error) } finally { setSaving(false) }
        }}>
          <label class="block text-sm">Name or variable key
            <Input value={ed().value.name} maxLength={256} onInput={(event) => edit({ name: event.currentTarget.value })} required />
          </label>
          <label class="block text-sm">Type
            <select aria-label="Entry type" class="mt-1 w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2" value={ed().value.kind}
              onChange={(event) => edit({ kind: event.currentTarget.value as SpaceEntry['kind'] })}>
              <For each={Object.entries(KINDS)}>{([kind, label]) => <option value={kind} selected={kind === ed().value.kind}>{label}</option>}</For>
            </select>
          </label>
          <Label>Value</Label>
          <textarea aria-label="Secret value" spellcheck={false} autocomplete="off" maxLength={32768} rows={3} required
            class="w-full rounded-xl border border-neutral-800 bg-neutral-900 px-3 py-2 font-mono"
            style={{ '-webkit-text-security': reveal() ? 'none' : 'disc' } as JSX.CSSProperties}
            value={ed().value.value} onInput={(event) => edit({ value: event.currentTarget.value })} />
          <div class="flex flex-wrap gap-2">
            <Btn type="submit" disabled={saving()}>Save</Btn>
            <Btn type="button" variant="soft" aria-pressed={reveal()} aria-label={reveal() ? 'Hide value' : 'Reveal value'} onClick={() => setReveal(!reveal())}>{reveal() ? <EyeOff size={16} /> : <Eye size={16} />}</Btn>
            <Btn type="button" variant="soft" onClick={async () => {
              try { await copySpaceValue(ed().value.value); toast('Copied to clipboard') } catch (error) { toastErr(error) }
            }}>Copy value</Btn>
            <Btn type="button" variant="ghost" onClick={() => { setEditor(null); setReveal(false) }}>Cancel</Btn>
            <Show when={ed().previous}><Btn type="button" variant="danger" disabled={saving()} onClick={async () => {
              const previous = ed().previous
              if (!previous || !key || saving()) return
              if (!remove()) { setRemove(true); return }
              setSaving(true)
              try {
                await useVault.getState().save({ ...previous, deletedAt: Date.now() }, { expectedUpdatedAt: previous.updatedAt })
                setEditor(null); setReveal(false); setRemove(false)
                toast('Secret moved to Trash')
              } catch (error) { toastErr(error) } finally { setSaving(false) }
            }}>{remove() ? 'Confirm move to Trash' : 'Move to Trash'}</Btn></Show>
          </div>
        </form>
      </Card>}</Show>
    </div></Show>
  </Sheet>
}
