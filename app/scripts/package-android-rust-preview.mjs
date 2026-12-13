import { spawnSync } from 'node:child_process'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from 'vite'

const app = fileURLToPath(new URL('../', import.meta.url))
const rust = resolve(app, '../rust')
const basePath = 'rust-preview'
const output = join(app, 'dist-android', basePath)
const target = process.env.CARGO_TARGET_DIR ? resolve(rust, 'app', process.env.CARGO_TARGET_DIR) : join(rust, 'target')
const rpId = loadEnv('production', app).VITE_EMBER_PASSKEY_RP_ID

if (rpId && (rpId.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(rpId))) {
  throw new Error('VITE_EMBER_PASSKEY_RP_ID must be a passkey domain')
}

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(process.env.EMBER_DIOXUS_CLI ?? 'dx', ['build', '--platform', 'web', '--release', '--locked', '--base-path', basePath], { cwd: join(rust, 'app') })

const release = join(target, 'dx', 'ember-app', 'release', 'web', 'public')
const index = readFileSync(join(release, 'index.html'), 'utf8')
if (!index.includes(`/${basePath}/`) || !index.includes('<head>') || !index.includes('</body>')) {
  throw new Error('The Dioxus build did not produce a local Android preview at the expected path')
}

cpSync(release, output, { recursive: true, errorOnExist: true, force: false })
const csp = `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'`
const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`
const passkey = rpId ? `<meta name="ember-android-passkey-rp" content="${rpId}">` : ''
writeFileSync(join(output, 'index.html'), index.replace('<head>', `<head>\n${meta}${passkey}`)
  .replace('</body>', '<p style="text-align:center"><a href="/index.html">Open standard Ember</a></p></body>'))

run(process.execPath, [join(app, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor'), 'sync', 'android'], {
  cwd: app,
  env: { ...process.env, EMBER_ANDROID_RUST_PREVIEW: '1' },
})
