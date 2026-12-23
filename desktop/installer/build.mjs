// Builds Ember for Windows and its setup file:
//   node desktop/installer/build.mjs --engine <folder with litert-lm.dll> [--makensis <makensis.exe>] [--out <folder>]
// The version is the one in desktop/Cargo.toml. Signing with the release key comes after, with rust/release-sign.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), desktop = dirname(here)
const arg = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined }
const engine = arg('engine')
if (!engine) throw new Error('--engine <folder with litert-lm.dll> is needed')
const cargo = (...args) => execFileSync('cargo', args, { cwd: desktop, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] }).toString()

const about = JSON.parse(cargo('metadata', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-pc-windows-msvc'))
const version = about.packages.find((p) => p.name === 'ember-desktop').version
// The compiled files would name the folders of the computer that built them, and with them its user.
const places = { cargo: process.env.CARGO_HOME ?? join(homedir(), '.cargo'), rustup: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup'), target: about.target_directory, ember: dirname(desktop) }
// The C libraries among them need Microsoft's own switch for it, also for the short name (CARGO~1) used in long paths.
const short = execFileSync('cmd', ['/d', '/c', `for %I in ("${places.cargo}") do @echo %~sI`], { windowsVerbatimArguments: true }).toString().trim()
const env = { ...process.env, CFLAGS: `${process.env.CFLAGS ?? ''} /d1trimfile:${places.cargo}\\ /d1trimfile:${short}\\`.trim(), CARGO_ENCODED_RUSTFLAGS: Object.entries(places).map(([name, folder]) => `--remap-path-prefix=${folder}=${name}`).join('\x1f') }
if (!process.argv.includes('--no-build')) execFileSync('cargo', ['build', '--release', '--locked', '-p', 'ember-desktop'], { cwd: desktop, stdio: 'inherit', env })
const program = join(about.target_directory, 'release/ember.exe'), inside = readFileSync(program)
for (const text of [homedir(), homedir().replaceAll('\\', '/')]) for (const kind of ['latin1', 'utf16le']) {
  if (inside.includes(Buffer.from(text, kind))) throw new Error('ember.exe names a folder of this computer. Nothing was packed.')
}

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
const extra = [['LiteRT-LM (litert-lm.dll)', join(engine, 'LICENSE')], ['Lucide icons', join(desktop, 'assets/icons/LUCIDE-LICENSE.txt')],
  ...readdirSync(join(desktop, 'assets/fonts')).filter((f) => /licen|ofl/i.test(f)).map((f) => ['Fonts', join(desktop, 'assets/fonts', f)])]
const line = '='.repeat(78)
const third = ['Ember is built with the work of others. Thank you. Their licenses:', '', ...libraries.map((p) => `${p.name} ${p.version}  ${p.license ?? 'see below'}  ${p.repository ?? ''}`.trimEnd()),
  ...extra.map(([name, file]) => `\n${line}\n${name}\n${line}\n\n${readFileSync(file, 'utf8').trim()}`),
  ...[...texts].map(([text, names]) => `\n${line}\n${[...new Set(names)].join(', ')}\n${line}\n\n${text}`)].join('\n')

const out = resolve(arg('out') ?? join(desktop, 'target/installer')), files = join(out, 'files')
rmSync(files, { recursive: true, force: true }); mkdirSync(files, { recursive: true })
copyFileSync(program, join(files, 'ember.exe'))
for (const dll of ['litert-lm.dll', 'dxcompiler.dll', 'dxil.dll']) copyFileSync(join(engine, dll), join(files, dll))
const windows = (text) => '\ufeff' + text.replace(/\r?\n/g, '\r\n') + '\r\n'
writeFileSync(join(files, 'LICENSE.txt'), windows(readFileSync(join(desktop, '../LICENSE'), 'utf8')))
writeFileSync(join(files, 'THIRD-PARTY.txt'), windows(third))

const setup = join(out, `ember-windows-${version}-setup.exe`), four = [...version.split(/[.-]/), 0, 0, 0].slice(0, 4).join('.')
const makensis = arg('makensis') ?? ['C:/Program Files (x86)/NSIS/makensis.exe', 'C:/Program Files/NSIS/makensis.exe'].find(existsSync) ?? 'makensis'
execFileSync(makensis, ['-V2', `-DVERSION=${version}`, `-DVERSION4=${four}`, `-DFILES=${files}`, `-DOUT=${setup}`, 'ember.nsi'], { cwd: here, stdio: 'inherit' })
console.log(`${setup}  ${(statSync(setup).size / 1e6).toFixed(1)} MB, ${libraries.length} libraries${without.length ? `, no licence file in: ${without.join(', ')}` : ''}`)
