import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspace = fileURLToPath(new URL('../../rust/', import.meta.url))
const output = fileURLToPath(new URL('../src/generated/', import.meta.url))
const target = 'wasm32-unknown-unknown'
const binary = process.env.EMBER_WASM_BINDGEN || 'wasm-bindgen'

function run(command, args) {
  const result = spawnSync(command, args, { cwd: workspace, stdio: 'inherit' })
  if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

mkdirSync(output, { recursive: true })
run('cargo', ['build', '--locked', '-p', 'ember-vault', '--target', target, '--release', '--features', 'client-wasm'])
run(binary, ['--target', 'web', '--out-dir', output, join(workspace, 'target', target, 'release', 'ember_vault.wasm')])
const encoded = readFileSync(join(output, 'ember_vault_bg.wasm')).toString('base64')
writeFileSync(join(output, 'ember_vault_bytes.js'), `export default "${encoded}"\n`)
writeFileSync(join(output, 'ember_vault_bytes.d.ts'), 'declare const bytes: string\nexport default bytes\n')
