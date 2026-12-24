// Builds Ember for Macs with an Apple chip and packs it as a .dmg. Run it on a Mac:
//   node desktop/installer/build-mac.mjs --engine <folder with liblitert-lm.dylib and LICENSE> [--out <folder>] [--no-build]
// The version is the one in desktop/Cargo.toml. The app has no Apple certificate, only a local (ad-hoc) signature:
// macOS asks once under Privacy & Security. Signing with the release key comes after, with rust/release-sign.
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { licences } from './licences.mjs'

const desktop = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined }
const engine = arg('engine')
if (!engine) throw new Error('--engine <folder with liblitert-lm.dylib> is needed')
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Only on a Mac with an Apple chip')
const run = (program, args, more = {}) => execFileSync(program, args, { cwd: desktop, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'], ...more })?.toString()

const about = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', 'aarch64-apple-darwin']))
const version = about.packages.find((p) => p.name === 'ember-desktop').version.replace('-', '.')
// The compiled files would name the folders of the computer that built them, and with them its user.
const maps = Object.entries({ cargo: process.env.CARGO_HOME ?? join(homedir(), '.cargo'), rustup: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup'), target: about.target_directory, ember: dirname(desktop) })
const c = maps.map(([name, folder]) => `-ffile-prefix-map=${folder}=${name}`)
const env = {
  ...process.env, MACOSX_DEPLOYMENT_TARGET: '12.0',
  CFLAGS: [process.env.CFLAGS, ...c].filter(Boolean).join(' '), CXXFLAGS: [process.env.CXXFLAGS, ...c].filter(Boolean).join(' '),
  CARGO_ENCODED_RUSTFLAGS: maps.map(([name, folder]) => `--remap-path-prefix=${folder}=${name}`).join('\x1f'),
}
if (!process.argv.includes('--no-build')) run('cargo', ['build', '--release', '--locked', '-p', 'ember-desktop'], { stdio: 'inherit', env })
const program = join(about.target_directory, 'release/ember')
if (readFileSync(program).includes(Buffer.from(homedir()))) throw new Error('ember names a folder of this computer. Nothing was packed.')

const out = resolve(arg('out') ?? join(desktop, 'target/installer')), disk = join(out, 'dmg'), app = join(disk, 'Ember.app/Contents')
rmSync(disk, { recursive: true, force: true })
for (const folder of ['MacOS', 'Resources']) mkdirSync(join(app, folder), { recursive: true })
copyFileSync(program, join(app, 'MacOS/ember'))
copyFileSync(join(engine, 'liblitert-lm.dylib'), join(app, 'MacOS/liblitert-lm.dylib'))

// The 256-pixel picture of the Windows icon, in the sizes macOS wants.
const icon = join(out, 'ember.iconset'), ico = readFileSync(join(desktop, 'installer/ember.ico'))
rmSync(icon, { recursive: true, force: true }); mkdirSync(icon, { recursive: true })
const entries = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => 6 + 16 * i), big = entries.find((at) => ico[at] === 0)
const picture = join(out, 'icon.png')
writeFileSync(picture, ico.subarray(ico.readUInt32LE(big + 12), ico.readUInt32LE(big + 12) + ico.readUInt32LE(big + 8)))
for (const size of [16, 32, 128, 256]) {
  run('sips', ['-z', String(size), String(size), picture, '--out', join(icon, `icon_${size}x${size}.png`)])
  if (size < 256) run('sips', ['-z', String(size * 2), String(size * 2), picture, '--out', join(icon, `icon_${size}x${size}@2x.png`)])
}
run('iconutil', ['-c', 'icns', icon, '-o', join(app, 'Resources/ember.icns')])

writeFileSync(join(app, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Ember</string>
  <key>CFBundleDisplayName</key><string>Ember</string>
  <key>CFBundleIdentifier</key><string>app.ember.laptop</string>
  <key>CFBundleExecutable</key><string>ember</string>
  <key>CFBundleIconFile</key><string>ember</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Ember listens only while you speak to it. The recording stays on this Mac.</string>
  <key>NSHumanReadableCopyright</key><string>© 2026 Piyush Garg. All rights reserved.</string>
</dict></plist>
`)
const { text, count, without } = licences(about, desktop, ['LiteRT-LM (liblitert-lm.dylib)', join(engine, 'LICENSE')])
copyFileSync(join(desktop, '../LICENSE'), join(app, 'Resources/LICENSE.txt'))
writeFileSync(join(app, 'Resources/THIRD-PARTY.txt'), text)
run('codesign', ['--force', '--sign', '-', join(app, 'MacOS/liblitert-lm.dylib')])
run('codesign', ['--force', '--sign', '-', join(disk, 'Ember.app')])
run('codesign', ['--verify', '--deep', '--strict', join(disk, 'Ember.app')])

symlinkSync('/Applications', join(disk, 'Applications'))
const dmg = join(out, `ember-mac-${version}-arm64.dmg`)
run('hdiutil', ['create', '-ov', '-quiet', '-volname', 'Ember', '-fs', 'HFS+', '-format', 'UDZO', '-srcfolder', disk, dmg])
cpSync(join(disk, 'Ember.app'), join(out, 'Ember.app'), { recursive: true, verbatimSymlinks: true })
for (const left of [disk, icon, picture]) rmSync(left, { recursive: true, force: true })
console.log(`${dmg}  ${(statSync(dmg).size / 1e6).toFixed(1)} MB, ${count} libraries${without.length ? `, no licence file in: ${without.join(', ')}` : ''}`)
