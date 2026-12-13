import { Capacitor } from '@capacitor/core'
import { getMeta } from '../db/db'

const CHAT = 'http://127.0.0.1:11434/api/chat'
export const HELPER_MODEL = 'qwen2.5:7b'
const SEPARATOR = /\s*(?:\n|;|\b(?:and then|aur phir)\b)\s*/i

export async function splitCapture(input: string): Promise<{ parts: string[]; usedModel: boolean } | undefined> {
  const parts = input.split(SEPARATOR).map((part) => part.trim()).filter(Boolean)
  if (parts.length < 2 || parts.length > 8 || input.length > 2400) return
  if (Capacitor.isNativePlatform() || !(await getMeta<boolean>('localAiHelper').catch(() => false))) return { parts, usedModel: false }
  try {
    const response = await fetch(CHAT, {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(35_000),
      body: JSON.stringify({
        model: HELPER_MODEL, stream: false, keep_alive: '45s', options: { temperature: 0, num_predict: 250, num_ctx: 2048 },
        format: { type: 'object', required: ['parts'], properties: { parts: { type: 'array', items: { type: 'string' } } } },
        messages: [
          { role: 'system', content: 'Split the user message into independent things to capture in a personal organizer. Copy each item verbatim, in order, including its own date and amount. Return parts as a JSON array. Never write new words or repeat an item.' },
          { role: 'user', content: input },
        ],
      }),
    })
    if (!response.ok) return { parts, usedModel: false }
    const result = await response.json() as { message?: { content?: string } }
    const planned: unknown = JSON.parse(result.message?.content ?? '{}').parts
    if (!Array.isArray(planned) || planned.length < 2 || planned.length > 8 || planned.some((part) => typeof part !== 'string' || !part.trim())) return { parts, usedModel: false }
    let rest = input
    for (const part of planned) {
      const offset = rest.indexOf(part)
      if (offset < 0) return { parts, usedModel: false }
      const gap = rest.slice(0, offset).trim()
      if (gap && !/^(?:[;,]+|and then|aur phir)$/i.test(gap)) return { parts, usedModel: false }
      rest = rest.slice(offset + part.length)
    }
    if (rest.trim()) return { parts, usedModel: false }
    return { parts: planned, usedModel: true }
  } catch { return { parts, usedModel: false } }
}
