// Starts the real Ember server on this computer only, with an empty vault and a made-up setup code, and runs
// tests/server.rs against it. Build the server first (server/build).
//   node rust/core/tests/local-server.mjs [path to server/] [--serve file]
// With --serve it leaves a made-up vault there, writes the address to the file and runs until the file is deleted
// (30 minutes at most), so the laptop app can be tried against it.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rust = fileURLToPath(new URL('../..', import.meta.url))
const args = process.argv.slice(2)
const flag = args.indexOf('--serve')
const serve = flag < 0 ? undefined : resolve(args.splice(flag, 2)[1])
const server = resolve(args[0] ?? join(rust, '..', 'server'))
const { unstable_startWorker } = await import(pathToFileURL(createRequire(join(server, 'package.json')).resolve('wrangler')))
const folder = mkdtempSync(join(tmpdir(), 'ember-server-'))
const code = 'test-setup-code-orange-kite'
// The server's own settings, without its build step.
const { build, ...config } = JSON.parse(readFileSync(join(server, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))
void build
config.main = join(server, 'build', 'index.js')
config.assets.directory = join(server, 'public')
config.vars.EMBER_SETUP_CODE = code
delete config.$schema
writeFileSync(join(folder, 'wrangler.json'), JSON.stringify(config))
process.chdir(folder) // wrangler keeps its own files in the current folder

const worker = await unstable_startWorker({ config: join(folder, 'wrangler.json'), dev: { persist: false, server: { port: 0 } } })
let status = 1
try {
  const address = new URL(await worker.url).origin
  const test = spawn('cargo', ['test', '-p', 'ember-core', '--test', 'server', '--', '--nocapture'], {
    cwd: rust, stdio: 'inherit', env: { ...process.env, EMBER_TEST_SERVER: address, EMBER_TEST_CODE: code, ...(serve && { EMBER_TEST_SEED: '1' }) },
  })
  status = await new Promise((done) => test.on('exit', (exit) => done(exit ?? 1)))
  if (serve && !status) {
    writeFileSync(serve, address)
    const end = Date.now() + 30 * 60_000
    while (existsSync(serve) && Date.now() < end) await new Promise((next) => setTimeout(next, 500))
  }
} finally {
  await worker.dispose()
  process.chdir(rust)
  rmSync(folder, { recursive: true, force: true })
}
process.exit(status)
