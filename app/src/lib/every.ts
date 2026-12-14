// "Har 1 ghante paani peene ki yaad dilana": reminders that ring every N minutes inside a daily window.
// Each ping rings once (no 15-minute nagging), and the series runs until the task is marked done.

export interface Every {
  minutes: number
  /** Daily window, 'HH:MM'. '00:00'–'24:00' means round the clock. Unset until the user picks one. */
  from?: string
  to?: string
  /** Pings at or before this time were acknowledged in the app. */
  lastAck?: number
}

export const MIN_EVERY = 15
export const DAY_WINDOW = { from: '08:00', to: '22:00' } as const
export const ALL_DAY = { from: '00:00', to: '24:00' } as const

/** A saved series without chosen hours rings 8 am–10 pm, the hours the editor shows for it, instead of never. */
export const withWindow = (every: Every): Every & { from: string; to: string } => every.from && every.to ? every as Every & { from: string; to: string } : { ...every, ...DAY_WINDOW }

const WORD_NUMBERS: Record<string, number> = { ek: 1, do: 2, teen: 3, tin: 3, chaar: 4, char: 4, paanch: 5, panch: 5, chhe: 6, saat: 7, aath: 8 }
const PARTS = 'subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night'
const INTERVAL = new RegExp(String.raw`\b(?:har|every|each|hr)\s+(?:(\d{1,3}|${Object.keys(WORD_NUMBERS).join('|')})\s*)?(aadhe|adhe|aadha|adha|half(?:\s+an?)?)?\s*(min(?:ute|ut|at|it)?s?|ghante|ghanta|ghnte|hours?|hrs?)\b|\bhourly\b`)
const ROUND_THE_CLOCK = /\b(?:24 ?(?:ghante|ghanta|hours?|hrs?)|24 ?x ?7|24\/7|poore din(?: (?:aur )?raat)?|din (?:aur )?raat|din-raat|all day|round the clock|day and night)\b/
const TIME = String.raw`(?:(${PARTS})\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(?:baje|bje)?\s*(am|pm)?`
// Windows in English and Hinglish: "8am to 11pm", "from 9 till 5", "between 10am and 6pm",
// "9 se 9 tak", "10 baje se 6 baje ke beech", "10 aur 6 ke beech", "subah se shaam tak", "morning to night".
const UNTIL = String.raw`(?:se|sey|say|to|till|til|until|upto|up to|-|–|—)`
const BEECH = String.raw`(?:ke\s+)?(?:beech|bich|bech)(?:\s+(?:mein|mai|me|men))?`
const END = String.raw`(?:\s*(?:baje\s+)?(?:tak|${BEECH}))?`
const RANGE = new RegExp(String.raw`(?:\b(?:from|between)\s+)?\b${TIME}\s*${UNTIL}\s*${TIME}${END}\b`)
const BETWEEN_RANGE = new RegExp(String.raw`\bbetween\s+${TIME}\s*(?:and|&|aur)\s*${TIME}\b`)
const BEECH_RANGE = new RegExp(String.raw`\b${TIME}\s*(?:and|&|aur)\s*${TIME}\s*${BEECH}\b`)
const PART_RANGE = new RegExp(String.raw`(?:\b(?:from|between)\s+)?\b(?:the\s+)?(${PARTS})\s+(?:${UNTIL}|and|aur)\s+(?:the\s+)?(${PARTS})${END}\b`)

const pad = (n: number) => String(n).padStart(2, '0')
const hhmm = (h: number, m: number) => `${pad(h)}:${pad(m)}`

function hour24(h: number, part?: string, ampm?: string): number {
  if (ampm === 'pm') return h < 12 ? h + 12 : h
  if (ampm === 'am') return h === 12 ? 0 : h
  if (part && /dopahar|dupahar|afternoon|shaam|sham|evening/.test(part)) return h < 12 ? h + 12 : h
  if (part && /raat|night/.test(part)) return h === 12 ? 24 : h >= 6 && h < 12 ? h + 12 : h
  return h
}

function partStart(p: string) { return /subah|savere|morning/.test(p) ? 8 : /dopahar|dupahar|afternoon/.test(p) ? 12 : /shaam|sham|evening/.test(p) ? 17 : 20 }
function partEnd(p: string) { return /subah|savere|morning/.test(p) ? 11 : /dopahar|dupahar|afternoon/.test(p) ? 16 : /shaam|sham|evening/.test(p) ? 20 : 23 }

/** Finds "har 15 min" / "har 2 ghante" / "hourly" plus an optional window; returns the text without them. */
export function parseEvery(input: string): { every: Every; rest: string } | null {
  let s = input
  const m = s.match(INTERVAL)
  if (!m) return null
  let minutes: number
  if (m[0] === 'hourly') minutes = 60
  else {
    const n = m[1] ? (WORD_NUMBERS[m[1]] ?? Number(m[1])) : 1
    const hours = /^h|^g/.test(m[3])
    minutes = m[2] ? (hours ? 30 : n / 2) : n * (hours ? 60 : 1)
  }
  s = s.replace(m[0], ' ')
  const every: Every = { minutes: Math.max(MIN_EVERY, Math.round(minutes)) }

  let w: RegExpMatchArray | null
  if ((w = s.match(ROUND_THE_CLOCK))) { Object.assign(every, ALL_DAY); s = s.replace(w[0], ' ') }
  else if ((w = s.match(PART_RANGE))) {
    every.from = hhmm(partStart(w[1]), 0); every.to = hhmm(partEnd(w[2]), 0); s = s.replace(w[0], ' ')
  } else if ((w = s.match(RANGE) ?? s.match(BETWEEN_RANGE) ?? s.match(BEECH_RANGE))) {
    let from = hour24(+w[2], w[1], w[4]), to = hour24(+w[6], w[5], w[8])
    if (!w[1] && !w[4] && from >= 1 && from <= 6) from += 12 // "1 se 5" means the afternoon
    if (!w[5] && !w[8] && to <= from && to < 12) to += 12 // "9 se 9 tak" means 9 am to 9 pm
    if (from < 24 && to <= 24 && to !== from) { // to < from: the window runs past midnight ("raat 10 se subah 2 tak")
      every.from = hhmm(from, +(w[3] ?? 0)); every.to = hhmm(to, to === 24 ? 0 : +(w[7] ?? 0)); s = s.replace(w[0], ' ')
    }
  }
  return { every, rest: s }
}

const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }

/** Ping times between start and end (exclusive), aligned to the window's start each day. */
export function everySlots(every: Every, start: number, end: number, max = 150): number[] {
  if (every.minutes < MIN_EVERY) return []
  const window = withWindow(every)
  const out: number[] = []
  const from = toMin(window.from)
  let to = toMin(window.to)
  if (to <= from) to += 24 * 60 // a night window ends the next morning
  // Start a day early: yesterday's night window may still be running at `start`.
  const s = new Date(start)
  for (let day = new Date(s.getFullYear(), s.getMonth(), s.getDate() - 1); day.getTime() < end && out.length < max; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
    for (let m = from; m < to && out.length < max; m += every.minutes) {
      const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, m).getTime()
      if (at >= start && at < end && at > (out.at(-1) ?? -Infinity)) out.push(at) // a skipped DST hour must not double a slot
    }
  }
  return out
}

function clock(t: string) {
  const [h, m] = t.split(':').map(Number)
  const h12 = h % 12 || 12
  return `${h12}${m ? ':' + pad(m) : ''} ${h < 12 || h === 24 ? 'am' : 'pm'}`
}

export function everyLabel(every: Every): string {
  const unit = every.minutes % 60 === 0 ? `${every.minutes / 60} hour${every.minutes === 60 ? '' : 's'}` : `${every.minutes} min`
  if (!every.from || !every.to) return `Every ${unit}`
  const window = every.from === '00:00' && every.to === '24:00' ? 'all day and night' : `${clock(every.from)}–${clock(every.to)}`
  return `Every ${unit}, ${window}`
}
