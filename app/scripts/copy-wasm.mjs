import { copyFileSync, cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const android = process.argv.includes('--android')
const buildDir = fileURLToPath(new URL(android ? '../dist-android/' : '../public/', import.meta.url))
const webDirs = ['genai-wasm', 'voice-wasm']
for (const name of webDirs) rmSync(resolve(buildDir, name), { recursive: true, force: true })

if (!android) {
  cpSync('node_modules/@mediapipe/tasks-genai/wasm', 'public/genai-wasm', { recursive: true })
  mkdirSync('public/voice-wasm')
  for (const suffix of ['mjs', 'wasm']) {
    const filename = `ort-wasm-simd-threaded.asyncify.${suffix}`
    copyFileSync(`node_modules/onnxruntime-web/dist/${filename}`, `public/voice-wasm/${filename}`)
  }
} else {
  const assets = resolve(buildDir, 'assets')
  for (const filename of readdirSync(assets)) {
    if (/^ort-wasm-simd-threaded\.asyncify-[\w-]+\.wasm$/.test(filename)) rmSync(resolve(assets, filename))
  }
}
