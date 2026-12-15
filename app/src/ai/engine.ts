// Bridge to the on-device LLM (Gemma via LiteRT-LM) implemented natively in
// android/app/src/main/java/.../GemmaPlugin.kt. On the web, Gemma runs in the browser (webllm.ts).
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { webEnsureLoaded, webGenerate } from './webllm'

export interface ModelStatus { available: boolean; loaded: boolean; modelPath?: string; sizeBytes?: number; backend?: string }
interface GemmaPlugin {
  status(): Promise<ModelStatus>
  download(o: { url: string; fileName: string; token?: string }): Promise<{ path: string }>
  pickModel(): Promise<{ path: string }>
  deleteModel(): Promise<void>
  load(o: { path: string; backend: 'cpu' | 'gpu' }): Promise<{ backend: string }>
  generate(o: { system: string; prompt: string; maxTokens?: number; tools?: boolean; schema?: string }): Promise<{ text: string }>
  cancel(): Promise<void>
  addListener(event: 'downloadProgress', cb: (p: { received: number; total: number }) => void): Promise<PluginListenerHandle>
  addListener(event: 'token', cb: (p: { text: string }) => void): Promise<PluginListenerHandle>
}

export const Gemma = registerPlugin<GemmaPlugin>('Gemma')
export const isNative = () => Capacitor.isNativePlatform()

/** Gemma control tokens such as <|turn>, <turn|>, <start_of_turn>, <|tool_call|>. Ordinary text and HTML are left alone. */
export const stripTurnMarkers = (s: string) => s.replace(/<\|[^<>\s]{0,32}>|<[^<>\s]{0,32}\|>|<\/?(?:start|end)_of_\w{1,16}>|<\/?(?:bos|eos|pad|mask|unk|unused\d{1,3})>/gi, ' ')

export const MODELS = [
  { id: 'gemma-4-e2b', label: 'Gemma 4 E2B (recommended, ~2.6 GB)', fileName: 'gemma-4-E2B-it.litertlm',
    url: 'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/0cf3bf1bda4b23e529296ca85ea8ba97807e027c/gemma-4-E2B-it.litertlm' },
  { id: 'gemma-4-e4b', label: 'Gemma 4 E4B (smarter, slower, ~3.7 GB)', fileName: 'gemma-4-E4B-it.litertlm',
    url: 'https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/f254b5ba6e36f7d89cc7892e268e9877bc20f0a0/gemma-4-E4B-it.litertlm' },
]

let loading: Promise<boolean> | null = null
export async function ensureLoaded(): Promise<boolean> {
  if (!isNative()) return webEnsureLoaded()
  if (loading) return loading
  loading = (async () => {
    try {
      const s = await Gemma.status()
      if (s.loaded) return true
      if (!s.available || !s.modelPath) return false
      try { await Gemma.load({ path: s.modelPath, backend: 'gpu' }) }
      catch { await Gemma.load({ path: s.modelPath, backend: 'cpu' }) }
      return true
    } catch (e) { console.warn('LLM load failed', e); return false }
    finally { loading = null }
  })()
  return loading
}

// One answer at a time: Gemma reading SMS in the background must not collide with the assistant.
let queue: Promise<unknown> = Promise.resolve()
/** `schema`: a JSON schema the phone engine holds Gemma's answer to (constrained decoding). The browser ignores it. */
export function llm(system: string, prompt: string, maxTokens = 512, tools = false, schema?: object): Promise<string | null> {
  const run = queue.then(() => generate(system, prompt, maxTokens, tools, schema))
  queue = run.catch(() => null)
  return run
}

/** True when a Gemma model is on this device (it may not be loaded yet). */
export async function modelOnDevice(): Promise<boolean> {
  if (!isNative()) return false
  try { return (await Gemma.status()).available } catch { return false }
}

async function generate(system: string, prompt: string, maxTokens: number, tools: boolean, schema?: object): Promise<string | null> {
  if (!(await ensureLoaded())) return null
  // Record text, shared text and SMS can contain the model's own turn markers; remove them so data can never open a new "system" turn.
  system = stripTurnMarkers(system); prompt = stripTurnMarkers(prompt)
  if (!isNative()) return webGenerate(system, prompt)
  const r = await Gemma.generate({ system, prompt, maxTokens, tools, ...(schema ? { schema: JSON.stringify(schema) } : {}) })
  return r.text
}
