import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers'

const MODEL = 'onnx-community/whisper-tiny'
const REVISION = 'ff4177021cc41f7db950912b73ea4fdf7d01d8e7'
const SAMPLE_RATE = 16_000
let pipelinePromise: Promise<AutomaticSpeechRecognitionPipeline> | undefined

function transcriber() {
  if (!pipelinePromise) {
    env.allowLocalModels = false
    env.useWasmCache = false // Load the app-hosted factory without a blob script.
    if (env.backends.onnx.wasm) {
      env.backends.onnx.wasm.numThreads = 1
      const wasm = new URL('voice-wasm/ort-wasm-simd-threaded.asyncify', document.baseURI)
      env.backends.onnx.wasm.wasmPaths = { mjs: wasm.href + '.mjs', wasm: wasm.href + '.wasm' }
    }
    pipelinePromise = pipeline('automatic-speech-recognition', MODEL, {
      revision: REVISION, device: 'wasm', dtype: 'q8',
    }).catch((error) => { pipelinePromise = undefined; throw error })
  }
  return pipelinePromise
}

async function record(signal?: AbortSignal, onRecording?: (stop: () => void) => void) {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('Is browser mein microphone input available nahi hai.')
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  try {
    signal?.throwIfAborted()
    const recorder = new MediaRecorder(stream)
    return await new Promise<Blob>((resolve, reject) => {
      const chunks: BlobPart[] = []
      const stop = () => { if (recorder.state !== 'inactive') recorder.stop() }
      const cancel = () => { stop(); reject(signal?.reason) }
      const timer = setTimeout(stop, 12_000)
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data) }
      recorder.onstop = () => { cleanup(); resolve(new Blob(chunks, { type: recorder.mimeType })) }
      recorder.onerror = () => { cleanup(); reject(new Error('Microphone se recording nahi ho paayi.')) }
      signal?.addEventListener('abort', cancel, { once: true })
      try { recorder.start(); onRecording?.(stop) } catch (error) { cleanup(); reject(error) }
    })
  } finally { for (const track of stream.getTracks()) track.stop() }
}

async function monoPcm(recording: Blob) {
  if (!recording.size) throw new Error('Awaaz samajh nahi aayi. Dobara bolo.')
  const decoder = new AudioContext()
  try {
    const audio = await decoder.decodeAudioData(await recording.arrayBuffer())
    const downsample = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * SAMPLE_RATE)), SAMPLE_RATE)
    const source = downsample.createBufferSource()
    source.buffer = audio
    source.connect(downsample.destination)
    source.start()
    return (await downsample.startRendering()).getChannelData(0)
  } finally { await decoder.close() }
}

export async function webListen({ signal, onRecording, onTranscribing }: {
  signal?: AbortSignal
  onRecording?: (stop: () => void) => void
  onTranscribing?: () => void
}) {
  const recording = await record(signal, onRecording)
  signal?.throwIfAborted()
  onTranscribing?.()
  const audio = await monoPcm(recording)
  try {
    if (audio.reduce((total, sample) => total + sample * sample, 0) / audio.length < 0.000004) {
      throw new Error('Awaaz samajh nahi aayi. Dobara bolo.')
    }
    const model = await transcriber()
    signal?.throwIfAborted()
    const result = await model(audio, { language: 'hindi', task: 'transcribe', max_new_tokens: 96 })
    signal?.throwIfAborted()
    return result.text
  } finally { audio.fill(0) }
}
