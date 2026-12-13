// Gemma in the browser (web version) via MediaPipe LLM Inference + WebGPU.
// The model is downloaded once from Hugging Face and kept in the browser's private
// storage (OPFS). Prompts and answers never leave the computer.
import type { LlmInference } from '@mediapipe/tasks-genai'
import { create } from 'zustand'
import { ready, S } from '../crypto/core'
import { saveOrShare } from '../lib/files'

export const WEB_MODELS = [
  { id: 'gemma-4-e4b-web', label: 'Gemma 4 E4B (smarter, for a desktop GPU, ~3 GB)', fileName: 'gemma-4-E4B-it-web.task', bytes: 2964324352,
    sha256: 'f3bd72fc27627be2a2cc6722199a333599590ed0962ee7047b516a506b7bf086',
    url: 'https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/f254b5ba6e36f7d89cc7892e268e9877bc20f0a0/gemma-4-E4B-it-web.task' },
  { id: 'gemma-4-e2b-web', label: 'Gemma 4 E2B (lighter, ~2 GB)', fileName: 'gemma-4-E2B-it-web.task', bytes: 2003697664,
    sha256: '2cbff161177a4d51c9d04360016185976f504517ba5758cd10c1564e5421c5a5',
    url: 'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/0cf3bf1bda4b23e529296ca85ea8ba97807e027c/gemma-4-E2B-it-web.task' },
]

type DownloadState =
  | { status: 'idle' | 'ready' }
  | { status: 'downloading'; fileName: string; received: number; total: number }
  | { status: 'error'; message: string }

export const useWebDownload = create<DownloadState>(() => ({ status: 'idle' }))
const MODEL_STORAGE_LOCK = 'ember-web-model-storage'

export const webGpuAvailable = () => typeof navigator !== 'undefined' && 'gpu' in navigator && typeof navigator.storage?.getDirectory === 'function'

async function modelsDir() { return (await navigator.storage.getDirectory()).getDirectoryHandle('models', { create: true }) }

export interface WebModelStatus { gpu: boolean; available: boolean; fileName?: string; sizeBytes?: number; loaded: boolean }

async function currentFile(): Promise<File | null> {
  const dir = await modelsDir()
  for (const m of WEB_MODELS) {
    try { const f = await (await dir.getFileHandle(m.fileName)).getFile(); if (f.size === m.bytes) return f } catch { /* not downloaded */ }
  }
  return null
}

export async function webStatus(): Promise<WebModelStatus> {
  if (!webGpuAvailable()) return { gpu: false, available: false, loaded: false }
  const f = await currentFile()
  return { gpu: true, available: !!f, fileName: f?.name, sizeBytes: f?.size, loaded: !!inference }
}

async function withModelStorage(work: () => Promise<void>) {
  if (!navigator.locks) return work()
  return navigator.locks.request(MODEL_STORAGE_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('A model download is already running in another Ember tab.')
    return work()
  })
}

export async function webDownload(model: typeof WEB_MODELS[number]) {
  return installWebModel(model, async () => {
    const response = await fetch(model.url)
    if (!response.ok || !response.body) throw new Error(`Download failed (${response.status})`)
    return response.body
  })
}

export async function webImport(file: File) {
  const model = WEB_MODELS.find((candidate) => candidate.bytes === file.size)
  if (!model) throw new Error('Choose a supported Ember Gemma browser model (.task).')
  await installWebModel(model, async () => file.stream(), true)
}

export async function webExport() {
  const file = await currentFile()
  if (!file) throw new Error('There is no browser model to export.')
  await saveOrShare(file, file.name)
}

/** Stream and verify the model before committing it to private storage. */
async function installWebModel(model: typeof WEB_MODELS[number], source: () => Promise<ReadableStream<Uint8Array>>, replace = false) {
  if (useWebDownload.getState().status === 'downloading') return
  const progress = (received: number) => useWebDownload.setState({
    status: 'downloading', fileName: model.fileName, received, total: model.bytes,
  }, true)
  progress(0)
  try {
    await withModelStorage(async () => {
      await navigator.storage.persist?.().catch(() => false)
      const dir = await modelsDir()
      const handle = await dir.getFileHandle(model.fileName, { create: true })
      if (replace || (await handle.getFile()).size !== model.bytes) {
        await ready()
        const sodium = S()
        const reader = (await source()).getReader()
        const out = await handle.createWritable().catch(async (error) => {
          await reader.cancel().catch(() => null)
          throw error
        })
        let digest: ReturnType<typeof sodium.crypto_hash_sha256_init> | undefined = sodium.crypto_hash_sha256_init()
        let received = 0
        let lastUpdate = -Infinity
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            received += value.length
            if (received > model.bytes) throw new Error('Unexpected model download size.')
            sodium.crypto_hash_sha256_update(digest!, value)
            await out.write(value.slice())
            const now = performance.now()
            if (now - lastUpdate >= 250) { progress(received); lastUpdate = now }
          }
          if (received !== model.bytes) throw new Error('Download incomplete. Try again.')
          const checksum = sodium.to_hex(sodium.crypto_hash_sha256_final(digest!))
          digest = undefined
          if (checksum !== model.sha256) throw new Error('The file does not match the published Gemma model.')
          progress(received)
          await out.close()
        } catch (error) {
          await reader.cancel().catch(() => null)
          await out.abort().catch(() => null)
          throw error
        } finally {
          if (digest !== undefined) sodium.crypto_hash_sha256_final(digest)
        }
      }
      await webUnload()
      for (const m of WEB_MODELS) if (m.fileName !== model.fileName) await dir.removeEntry(m.fileName).catch(() => null)
    })
    useWebDownload.setState({ status: 'ready' }, true)
  } catch (error) {
    useWebDownload.setState({ status: 'error', message: error instanceof Error ? error.message : 'Model download failed.' }, true)
    throw error
  }
}

export async function webDelete() {
  await withModelStorage(async () => {
    await webUnload()
    const dir = await modelsDir()
    for (const m of WEB_MODELS) await dir.removeEntry(m.fileName).catch(() => null)
  })
  useWebDownload.setState({ status: 'idle' }, true)
}

let inference: LlmInference | null = null
let loading: Promise<boolean> | null = null

export async function webEnsureLoaded(): Promise<boolean> {
  if (inference) return true
  if (!webGpuAvailable()) return false
  if (loading) return loading
  loading = (async () => {
    try {
      const f = await currentFile()
      if (!f) return false
      const { FilesetResolver, LlmInference } = await import('@mediapipe/tasks-genai')
      const fileset = await FilesetResolver.forGenAiTasks(new URL('genai-wasm', document.baseURI).href)
      inference = await LlmInference.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: f.stream().getReader() },
        maxTokens: 2048, topK: 40, temperature: 0.6, randomSeed: 1,
      })
      return true
    } catch (e) { console.warn('Web LLM load failed', e); inference = null; return false }
    finally { loading = null }
  })()
  return loading
}

export async function webUnload() { inference?.close(); inference = null }

let queue: Promise<unknown> = Promise.resolve()
/** Gemma 4 chat format. Calls are queued: MediaPipe allows one generation at a time. */
export function webGenerate(system: string, prompt: string): Promise<string> {
  const text = `<|turn>system\n${system}<turn|>\n<|turn>user\n${prompt}<turn|>\n<|turn>model\n`
  const run = queue.then(async () => {
    if (!(await webEnsureLoaded()) || !inference) throw new Error('Model not loaded')
    return (await inference.generateResponse(text)).replace(/<turn\|>[\s\S]*$/, '').trim()
  })
  queue = run.catch(() => null)
  return run
}
