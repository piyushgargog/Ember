// Builds everything the Worker needs before deploy:
//  1. the Ember web app into ./public (scripts/fetch-web.mjs)
//  2. the Rust server into ./build
// The server is compiled from source when EMBER_SERVER_FROM_SOURCE=1, or when web.json names no prebuilt
// server yet. Otherwise the prebuilt server from the release in web.json is downloaded and its SHA-256 checked,
// so the one-click deploy does not need a Rust compiler (the release's server is built by CI from this source).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkRelease } from './verify-release.mjs'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const web = JSON.parse(readFileSync(join(root, 'web.json'), 'utf8'))
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', cwd: root, shell: process.platform === 'win32', ...options })

// Signed releases (0.1.7+): SIGNATURES.json must carry a valid ML-DSA-65 + Ed25519 signature from the release key
// in ./release-key.pub, and list the exact files web.json pins. Checked before anything is downloaded or built.
if (web.signatures) {
  const pinned = [web.sha256, ...(web.server && process.env.EMBER_SERVER_FROM_SOURCE !== '1' ? [web.server.sha256] : [])]
  const doc = await checkRelease(web.signatures, readFileSync(join(root, 'release-key.pub'), 'utf8'), pinned)
  console.log(`Release ${doc.version} signature verified (ML-DSA-65 + Ed25519)`)
} else {
  console.warn('web.json names no release signatures (releases before 0.1.7.1): only the SHA-256 pins are checked.')
}

run(process.execPath, [join(root, 'scripts', 'fetch-web.mjs')], { shell: false })

const fromSource = process.env.EMBER_SERVER_FROM_SOURCE === '1' || !web.server
if (fromSource) {
  console.log('Building the Ember server from Rust source')
  run('worker-build', ['--release'])
} else {
  if (!/^[a-f0-9]{64}$/.test(web.server.sha256)) throw new Error('web.json has no SHA-256 for the server yet.')
  const response = await fetch(web.server.url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`Could not download the Ember server (${response.status}).`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== web.server.sha256) {
    throw new Error('The downloaded Ember server does not match the SHA-256 in web.json. Nothing was deployed.')
  }
  const temp = mkdtempSync(join(tmpdir(), 'ember-server-'))
  try {
    writeFileSync(join(temp, 'server.tar.gz'), bytes)
    // Relative paths: Windows tar would read "C:" as a remote host.
    execFileSync('tar', ['-xzf', 'server.tar.gz'], { cwd: temp })
    rmSync(join(root, 'build'), { recursive: true, force: true })
    cpSync(join(temp, 'build'), join(root, 'build'), { recursive: true })
  } finally { rmSync(temp, { recursive: true, force: true }) }
  console.log(`Ember server ${web.version} ready`)
}
if (!existsSync(join(root, 'build', 'index.js'))) throw new Error('The server build is missing build/index.js.')
