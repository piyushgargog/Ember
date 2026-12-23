// The licence texts of everything that is built into the laptop app, for THIRD-PARTY.txt.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** `about` is `cargo metadata` for the target platform, `engine` the name and licence file of the AI library. */
export function licences(about, desktop, engine) {
  // Every library that is really built in, with its licence texts.
  const used = new Set(), byId = new Map(about.resolve.nodes.map((n) => [n.id, n]))
  const visit = (id) => { if (used.has(id)) return; used.add(id); for (const d of byId.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) visit(d.pkg) }
  visit(about.packages.find((p) => p.name === 'ember-desktop').id)
  const libraries = about.packages.filter((p) => used.has(p.id) && p.source).sort((a, b) => a.name.localeCompare(b.name))
  const texts = new Map(), without = []
  for (const p of libraries) {
    const folder = dirname(p.manifest_path)
    const files = readdirSync(folder).filter((f) => /^(licen[cs]e|copying|notice|copyright|unlicense)/i.test(f) && statSync(join(folder, f)).isFile())
    if (!files.length) without.push(p.name)
    for (const f of files) { const text = readFileSync(join(folder, f), 'utf8').replace(/\r\n/g, '\n').trim(); texts.set(text, [...(texts.get(text) ?? []), `${p.name} ${p.version}`]) }
  }
  const extra = [engine, ['Lucide icons', join(desktop, 'assets/icons/LUCIDE-LICENSE.txt')],
    ...readdirSync(join(desktop, 'assets/fonts')).filter((f) => /licen|ofl/i.test(f)).map((f) => ['Fonts', join(desktop, 'assets/fonts', f)])]
  const line = '='.repeat(78)
  const third = ['Ember is built with the work of others. Thank you. Their licenses:', '', ...libraries.map((p) => `${p.name} ${p.version}  ${p.license ?? 'see below'}  ${p.repository ?? ''}`.trimEnd()),
    ...extra.map(([name, file]) => `\n${line}\n${name}\n${line}\n\n${readFileSync(file, 'utf8').trim()}`),
    ...[...texts].map(([text, names]) => `\n${line}\n${[...new Set(names)].join(', ')}\n${line}\n\n${text}`)].join('\n')
  return { text: third, count: libraries.length, without }
}
