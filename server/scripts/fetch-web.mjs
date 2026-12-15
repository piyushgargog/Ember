// Puts the Ember web app into ./public before deploy.
// Downloads the release named in web.json and checks its SHA-256, or copies a local build
// when EMBER_WEB_DIR is set (for your own changes). Files above Cloudflare's 25 MiB asset limit
// are split into parts; the worker joins them again when they are requested.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const out = join(root, 'public')
const marker = join(root, '.web-version')
const web = JSON.parse(readFileSync(join(root, 'web.json'), 'utf8'))
const PART = 20 * 1024 * 1024
const LIMIT = 24 * 1024 * 1024

function split(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const info = statSync(path)
    if (info.isDirectory()) { split(path); continue }
    if (info.size <= LIMIT) continue
    const fd = openSync(path, 'r')
    let parts = 0
    try {
      for (let offset = 0; offset < info.size; offset += PART) {
        const buffer = Buffer.alloc(Math.min(PART, info.size - offset))
        readSync(fd, buffer, 0, buffer.length, offset)
        writeFileSync(`${path}.part${parts++}`, buffer)
      }
    } finally { closeSync(fd) }
    writeFileSync(`${path}.parts.json`, JSON.stringify({ parts, size: info.size }))
    rmSync(path)
    console.log(`split ${relative(out, path)} into ${parts} parts`)
  }
}

async function download() {
  if (!/^[a-f0-9]{64}$/.test(web.sha256)) throw new Error('web.json has no SHA-256 for the web app yet.')
  const response = await fetch(web.url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`Could not download the Ember web app (${response.status}).`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const sha = createHash('sha256').update(bytes).digest('hex')
  if (sha !== web.sha256) throw new Error('The downloaded Ember web app does not match the SHA-256 in web.json. Nothing was deployed.')
  const temp = mkdtempSync(join(tmpdir(), 'ember-web-'))
  try {
    writeFileSync(join(temp, 'web.tar.gz'), bytes)
    rmSync(out, { recursive: true, force: true })
    // Relative paths: Windows tar would read "C:" as a remote host.
    execFileSync('tar', ['-xzf', 'web.tar.gz'], { cwd: temp })
    cpSync(join(temp, 'dist'), out, { recursive: true })
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

const local = process.env.EMBER_WEB_DIR
const wanted = local ? `local:${local}` : web.version
if (existsSync(join(out, 'index.html')) && existsSync(marker) && readFileSync(marker, 'utf8') === wanted) {
  console.log(`Ember web ${wanted} already in place`)
} else {
  if (local) {
    rmSync(out, { recursive: true, force: true })
    cpSync(local, out, { recursive: true })
  } else await download()
  split(out)
  writeFileSync(marker, wanted)
  console.log(`Ember web ${wanted} ready`)
}
