// Builds Ember for Linux and its .deb package. Run it on the oldest system the package should work on:
//   node desktop/installer/build-linux.mjs --engine <folder with liblitert-lm.so and LICENSE> [--out <folder>] [--no-build]
// The version is the one in desktop/Cargo.toml. Signing with the release key comes after, with rust/release-sign.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { licences } from './licences.mjs'

const desktop = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined }
const engine = arg('engine')
if (!engine) throw new Error('--engine <folder with liblitert-lm.so> is needed')
if (process.arch !== 'x64') throw new Error('Only x86-64 for now')
const run = (program, args, more = {}) => execFileSync(program, args, { cwd: desktop, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'], ...more })?.toString()

const about = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', 'x86_64-unknown-linux-gnu']))
const version = about.packages.find((p) => p.name === 'ember-desktop').version.replace('-', '.')
// The compiled files would name the folders of the computer that built them, and with them its user.
const places = { cargo: process.env.CARGO_HOME ?? join(homedir(), '.cargo'), rustup: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup'), target: about.target_directory, ember: dirname(desktop) }
const maps = Object.entries(places)
const env = {
  ...process.env,
  CFLAGS: [process.env.CFLAGS, ...maps.map(([name, folder]) => `-ffile-prefix-map=${folder}=${name}`)].filter(Boolean).join(' '),
  CXXFLAGS: [process.env.CXXFLAGS, ...maps.map(([name, folder]) => `-ffile-prefix-map=${folder}=${name}`)].filter(Boolean).join(' '),
  CARGO_ENCODED_RUSTFLAGS: [...(process.env.RUSTFLAGS?.split(/\s+/).filter(Boolean) ?? []), ...maps.map(([name, folder]) => `--remap-path-prefix=${folder}=${name}`)].join('\x1f'),
}
if (!process.argv.includes('--no-build')) run('cargo', ['build', '--release', '--locked', '-p', 'ember-desktop'], { stdio: 'inherit', env })
const program = join(about.target_directory, 'release/ember')
if (readFileSync(program).includes(Buffer.from(homedir()))) throw new Error('ember names a folder of this computer. Nothing was packed.')

const out = resolve(arg('out') ?? join(desktop, 'target/installer')), root = join(out, 'deb')
rmSync(root, { recursive: true, force: true })
const put = (path, text) => { const to = join(root, path); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, text); chmodSync(to, 0o644) }
const copy = (from, path, mode) => { const to = join(root, path); mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); chmodSync(to, mode) }
copy(program, 'usr/lib/ember/ember', 0o755)
copy(join(engine, 'liblitert-lm.so'), 'usr/lib/ember/liblitert-lm.so', 0o644)
mkdirSync(join(root, 'usr/bin'), { recursive: true })
symlinkSync('../lib/ember/ember', join(root, 'usr/bin/ember'))
copy(join(desktop, 'assets/icons/ember.svg'), 'usr/share/icons/hicolor/scalable/apps/ember.svg', 0o644)
put('usr/share/applications/ember.desktop', `[Desktop Entry]
Type=Application
Name=Ember
Comment=Private life organizer with an offline AI
Exec=/usr/bin/ember
Icon=ember
Terminal=false
Categories=Office;Calendar;
StartupWMClass=ember
Actions=quick;

[Desktop Action quick]
Name=Quick add
Exec=/usr/bin/ember --quick-add
`)
const { text, count, without } = licences(about, desktop, ['LiteRT-LM (liblitert-lm.so)', join(engine, 'LICENSE')])
put('usr/share/doc/ember-laptop/copyright', readFileSync(join(desktop, '../LICENSE'), 'utf8'))
put('usr/share/doc/ember-laptop/THIRD-PARTY.txt', text)

// The libraries the program is linked to, and those it opens by itself: the graphics driver, Wayland and the key store.
const size = Number(run('du', ['-sk', join(root, 'usr')]).split('\t')[0])
put('DEBIAN/control', `Package: ember-laptop
Version: ${version}
Architecture: amd64
Maintainer: Ember <285455330+piyushgargog@users.noreply.github.com>
Installed-Size: ${size}
Depends: libc6 (>= ${glibc(program)}), libgcc-s1, libstdc++6, libasound2t64 | libasound2, libxcb1, libxcb-xkb1, libxkbcommon0, libxkbcommon-x11-0, libwayland-client0, libvulkan1 | libgl1
Recommends: gnome-keyring | kwalletmanager | org.freedesktop.secrets, mesa-vulkan-drivers | vulkan-icd
Section: utils
Priority: optional
Homepage: https://github.com/piyushgargog/Ember
Description: Private life organizer with an offline AI
 Tasks, reminders, money, notes, medicines and a vault, sealed on this computer.
 .
 Ember keeps your vault in ~/.local/share/Ember. Removing the package leaves it.
`)

/** The newest C library function in use decides on which systems it can run. */
function glibc(file) {
  const all = [file, join(engine, 'liblitert-lm.so')].flatMap((f) => run('objdump', ['-T', f]).match(/GLIBC_2\.\d+/g) ?? []).map((v) => Number(v.slice(8)))
  return `2.${Math.max(...all)}`
}

const deb = join(out, `ember-linux-${version}-amd64.deb`)
run('dpkg-deb', ['--build', '--root-owner-group', '-Zxz', root, deb])
rmSync(root, { recursive: true, force: true })
console.log(`${deb}  ${(statSync(deb).size / 1e6).toFixed(1)} MB, ${count} libraries${without.length ? `, no licence file in: ${without.join(', ')}` : ''}`)
