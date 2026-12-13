import { Capacitor, registerPlugin } from '@capacitor/core'

interface SpeechPlugin {
  listen(): Promise<{ text: string }>
  cancel(): Promise<void>
}

const NativeSpeech = registerPlugin<SpeechPlugin>('Speech')
const romanLetters: Record<string, string> = {
  A: 'aa', I: 'i', U: 'u', T: 't', D: 'd', N: 'n', M: 'n', 'ॉ': 'o',
}
const commonWords: Record<string, string> = { 'कॉल': 'call', 'फोन': 'phone', 'फ़ोन': 'phone', 'टाइमर': 'timer' }
const numberWords: Record<string, number> = {
  ek: 1, do: 2, teen: 3, tin: 3, chaar: 4, chaarh: 4, paanch: 5, paanchh: 5, chhah: 6, chhe: 6,
  saat: 7, aath: 8, nau: 9, das: 10, gyaarah: 11, baarah: 12, pandrah: 15, bees: 20, bis: 20, tis: 30, tees: 30,
}

/** Romanizes Devanagari speech into Hinglish. The transliteration tables load only when first needed. */
export async function spokenHinglish(input: string) {
  const Sanscript = /[\u0900-\u097F]/.test(input) ? (await import('@indic-transliteration/sanscript')).default : null
  const romanized = input.replace(/[\u0900-\u097F]+/g, (word) => commonWords[word] ?? Sanscript!.t(word, 'devanagari', 'itrans', { syncope: true })
    .replace(/\.[nN]/g, 'n')
    .replace(/[AIUTDNMॉ]/g, (letter: string) => romanLetters[letter]))
  return romanized.replace(/\b([a-z]+)(?=\s+(?:baje|bje|minat|min|minute|ghanta|ghante|din)\b)/gi,
    (word) => String(numberWords[word.toLowerCase()] ?? word)).trim()
}

export async function listen(options: {
  signal?: AbortSignal
  onRecording?: (stop: () => void) => void
  onTranscribing?: () => void
} = {}) {
  const { signal } = options
  signal?.throwIfAborted()
  let text: string
  if (Capacitor.isNativePlatform()) {
    const cancel = () => { void NativeSpeech.cancel().catch(() => null) }
    signal?.addEventListener('abort', cancel, { once: true })
    try { text = (await NativeSpeech.listen()).text } finally { signal?.removeEventListener('abort', cancel) }
  } else {
    const { webListen } = await import('./webspeech')
    text = await webListen(options)
  }
  signal?.throwIfAborted()
  return await spokenHinglish(text)
}
