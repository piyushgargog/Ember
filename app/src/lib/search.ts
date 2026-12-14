import type { AnyRecord } from '../types'

/**
 * Text that search may look at. Passwords, ID numbers, the bodies of secret notes and
 * Secure Space entries are never searched, so typing a password never reveals where it is used.
 */
export function searchableText(r: AnyRecord): string | null {
  switch (r.type) {
    case 'task': return `${r.title} ${r.notes ?? ''}`
    case 'note': return `${r.title} ${r.tags.join(' ')} ${r.secret ? '' : `${r.body} ${r.checklist.map((c) => c.text).join(' ')}`}`
    case 'bill': return `${r.title} ${r.notes ?? ''}`
    case 'date': return `${r.title} ${r.kind} ${r.notes ?? ''}`
    case 'vault': return r.secureSpace ? null : `${r.title} ${r.username ?? ''} ${r.url ?? ''}`
    case 'item': return `${r.title} ${r.place} ${r.notes ?? ''}`
    case 'expense': return `${r.title} ${r.category} ${r.person ?? ''}`
    case 'med': return `${r.name} ${r.dose ?? ''} ${r.notes ?? ''}`
  }
}

export function searchRecords(records: Record<string, AnyRecord>, query: string, limit = 40): AnyRecord[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const hits: { r: AnyRecord; score: number }[] = []
  for (const r of Object.values(records)) {
    if (r.deletedAt) continue
    const text = searchableText(r)?.toLowerCase()
    if (!text || !words.every((w) => text.includes(w))) continue
    const title = (r.type === 'med' ? r.name : r.title).toLowerCase()
    hits.push({ r, score: (title.startsWith(words[0]) ? 2 : 0) + (words.every((w) => title.includes(w)) ? 1 : 0) })
  }
  return hits.sort((a, b) => b.score - a.score || b.r.updatedAt - a.r.updatedAt).slice(0, limit).map((h) => h.r)
}
