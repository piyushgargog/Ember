import * as chrono from 'chrono-node'
// Rule-based Hinglish/English quick-add parser. Works offline, no AI needed.
// "kal 5 baje bijli bill 1200" -> bill due tomorrow 17:00, amount 1200
import type { Repeat, RecordType } from '../types'
import { everyLabel, parseEvery } from './every'

export interface Proposal {
  type: RecordType
  fields: Record<string, unknown>
  summary: string
}

export const REMINDER_REQUEST = /\b(?:remind me|set (?:a )?(?:reminder|timer)|yaad (?:dila(?:na|anaa|o|ao| dena| do))|(?:alarm|reminder|timer) (?:l(?:a)?ga\s*(?:do|de|dena|o)|set (?:karo|kar do)))\b/i

export function explicitNote(input: string): Proposal | undefined {
  const match = input.trim().match(/^(?:(?:ek |naya |new |add |create )?note(?: bana(?:o| do| de)?| add (?:karo|kar(?: do| de))| likho)?\s*[:–—-]?\s+|note:\s*|(?:likh lo|likho|yaad rakh lo)\s*[:–—-]?\s+)([\s\S]+)$/i)
  const content = match?.[1].trim()
  if (!content) return
  const separator = content.indexOf(':')
  const title = separator > 0 ? content.slice(0, separator).trim() : content.split(/\s+/).slice(0, 7).join(' ')
  return { type: 'note', fields: { title: cap(title), body: separator > 0 ? content.slice(separator + 1).trim() : content }, summary: 'Note' }
}

const WEEKDAYS: [RegExp, number][] = [
  [/\b(sunday|sun|ravivar|itvaar|itwar|raviwar)\b/, 0], [/\b(monday|mon|somvar|somwar)\b/, 1],
  [/\b(tuesday|tue|mangalvar|mangalwar|mangal)\b/, 2], [/\b(wednesday|wed|budhvar|budhwar|budh)\b/, 3],
  [/\b(thursday|thu|guruvar|guruwar|veervar|guru)\b/, 4], [/\b(friday|fri|shukravar|shukrawar|shukra)\b/, 5],
  [/\b(saturday|sat|shanivar|shaniwar|shani)\b/, 6],
]
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

// How often a medicine is taken: "twice a day", "after food", "din mein do baar", "khane ke baad".
const DOSE_SRC = String.raw`\b(?:(once|twice|thrice|one|two|three|1|2|3) (?:times? )?(?:a|per|every) day|(?:din|roz) (?:mein|me|mai) (ek|do|teen|1|2|3) (?:baar|bar)|(ek|do|teen|1|2|3) (?:baar|bar) (?:din|roz)(?: (?:mein|me|mai))?|(?:after|before) (?:food|meals?|breakfast|lunch|dinner|eating)|(?:khana )?khane (?:ke )?(?:baad|bad|pehle|pahle))\b`

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

export function parseQuick(input: string, now = new Date()): Proposal {
  const note = explicitNote(input)
  if (note) return note
  const r = parseInner(input, now)
  // restore original casing of words (BP, SBI, Rahul) in text fields
  const orig = new Map(input.split(/\s+/).map((w) => [w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), w.replace(/[^\p{L}\p{N}]/gu, '')]))
  const fix = (t: string, capFirst: boolean) => t.split(' ').map((w, i) => { const o = orig.get(w.toLowerCase()); return o && o !== o.toLowerCase() ? o : (i === 0 && capFirst ? cap(w) : w) }).join(' ')
  for (const k of ['title', 'name', 'place', 'person']) if (typeof r.fields[k] === 'string') r.fields[k] = fix(r.fields[k] as string, k !== 'place')
  return r
}

function parseInner(input: string, now: Date): Proposal {
  let s = ' ' + input.toLowerCase().replace(/\s+/g, ' ').trim() + ' '
  const cut = (re: RegExp) => { s = s.replace(re, ' ') }

  // ---------- "har 1 ghante" interval reminders ----------
  const interval = parseEvery(s)
  if (interval) {
    // Words about the schedule, not the thing to do: "in every … daily in the interval of …", "roz … ke beech".
    const filler = /\b(mein|mai|men|yaad|dila\w*|remind|bolna|batana|daily|everyday|every ?day|roz|rozana|har ?din|in the interval of|interval of|interval|in between|between|beech|ke beech|from|during|throughout|the day)\b/g
    const title = cap(clean(interval.rest.replace(REMINDER_REQUEST, ' ').replace(filler, ' ').replace(/\s+(?:in|of|the|at|for|ko|ke|ki|ka|se|tak|and|aur)(?=\s*$)/g, ' ').replace(/\b(in|of)\s+(?=(?:in|of)\b)/g, ' ').trim()
      .replace(/(?:\s+(?:in|of|the|at|for|and|aur|ko|ke|ki|ka|se|tak))+$/g, ''))) || 'Reminder'
    const { every } = interval
    return {
      type: 'task',
      fields: { title, remind: true, repeat: 'none', priority: 'normal', done: false, every },
      summary: every.from ? everyLabel(every) : `${everyLabel(every)}. Choose the hours`,
    }
  }

  // ---------- repeat ----------
  let repeat: Repeat = 'none'
  const rep: [RegExp, Repeat][] = [
    [/\b(har ?roz|roz ?ana|rozana|roz|daily|every ?day|har din)\b/, 'daily'],
    [/\b(har hafte|weekly|every week|har week)\b/, 'weekly'],
    [/\b(har mahine|monthly|every month|har month|mahine ki)\b/, 'monthly'],
    [/\b(har saal|yearly|every year|annually|har year)\b/, 'yearly'],
  ]
  for (const [re, r] of rep) if (re.test(s)) { repeat = r; cut(re); break }
  if (repeat === 'none') for (const [re] of WEEKDAYS) { const hr = new RegExp('\\b(har|every|each|hr)\\s+' + re.source.slice(2)); if (hr.test(s)) { repeat = 'weekly'; s = s.replace(/\b(har|every|each|hr)\s+(?=\w)/, ' '); break } }
  s = s.replace(/\b(next|agle|agla|agli|is|this|coming)\s+(?=(sunday|sun|ravivar|itvaar|itwar|monday|mon|somvar|somwar|tuesday|tue|mangalvar|mangalwar|wednesday|wed|budhvar|budhwar|thursday|thu|guruvar|guruwar|friday|fri|shukravar|shukrawar|saturday|sat|shanivar|shaniwar)\b)/, ' ')

  // ---------- relative time: "10 min baad", "2 ghante me", "in 30 minutes" ----------
  let rel: number | undefined
  let m: RegExpMatchArray | null
  s = s.replace(/\b(aadhe|aadha|adhe|adha|half an?|half) (ghante|ghanta|hour)\b/, '30 min').replace(/\b(dedh|der) (ghante|ghanta|hour)\b/, '90 min').replace(/\b(dhai|dhaai) (ghante|ghanta|hour)\b/, '150 min').replace(/\bek (ghante|ghanta)\b/, '1 ghante')
  if ((m = s.match(/\b(in )?(\d{1,3})\s*(min(?:ute|ut|at|it|t)?s?|ghante|ghanta|hrs?|hours?)\s*(baad|bad|mein|me|mai|men|later|after)?\b/)) && (m[1] || m[4] || REMINDER_REQUEST.test(s))) {
    rel = now.getTime() + Number(m[2]) * (m[3].startsWith('min') ? 60000 : 3600000)
    cut(new RegExp(escapeRe(m[0])))
  }

  // ---------- day ----------
  let day: Date | null = null
  if ((m = s.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/))) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : now.getFullYear()
    day = new Date(y, +m[2] - 1, +m[1]); if (!m[3] && day < startOfDay(now)) day.setFullYear(y + 1)
    cut(new RegExp(m[0].replace(/[/-]/g, '[/-]')))
  } else if ((m = s.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTHS.join('|')})[a-z]*(?:,? (\\d{4}))?\\b`)))) {
    day = new Date(m[3] ? +m[3] : now.getFullYear(), MONTHS.indexOf(m[2]), +m[1]); if (!m[3] && day < startOfDay(now)) day.setFullYear(now.getFullYear() + 1)
    cut(new RegExp(m[0]))
  } else if ((m = s.match(/\b(?:on )?(?:the )?(\d{1,2})(?:st|nd|rd|th)\b(?: of)?/)) && +m[1] >= 1 && +m[1] <= 31) {
    day = new Date(now.getFullYear(), now.getMonth(), +m[1]); if (day < startOfDay(now)) day.setMonth(day.getMonth() + 1)
    cut(new RegExp(escapeRe(m[0])))
  } else if ((m = s.match(/\b(\d{1,2}) ?(tarikh|tareekh|tarik)\b/))) {
    day = new Date(now.getFullYear(), now.getMonth(), +m[1]); if (day < startOfDay(now)) day.setMonth(day.getMonth() + 1)
    cut(/\b(ko )?\d{1,2} ?(tarikh|tareekh|tarik)( ko)?\b/)
  } else if ((m = s.match(/\b(\d+) ?(din|days?) ?(baad|me|mein|later|after)\b/))) {
    day = addDays(now, +m[1]); cut(new RegExp(m[0]))
  } else if (/\b(parso|parson|day after tomorrow)\b/.test(s)) { day = addDays(now, 2); cut(/\b(parso|parson|day after tomorrow)\b/) }
  else if (/\b(kal|tomorrow|tmrw|tmr)\b/.test(s)) { day = addDays(now, 1); cut(/\b(kal|tomorrow|tmrw|tmr)\b/) }
  else if (/\b(tonight|aaj raat)\b/.test(s)) { day = startOfDay(now); s = s.replace(/\b(tonight|aaj raat)\b/, ' raat ') }
  else if (/\b(aaj|today|abhi)\b/.test(s)) { day = startOfDay(now); cut(/\b(aaj|today)\b/) }
  else if (/\b(agle hafte|next week)\b/.test(s)) { day = addDays(now, 7); cut(/\b(agle hafte|next week)\b/) }
  else {
    for (const [re, wd] of WEEKDAYS) {
      if (re.test(s)) { const diff = (wd - now.getDay() + 7) % 7 || 7; day = addDays(now, diff); cut(re); break }
    }
  }

  // ---------- time ----------
  // Voice input sometimes separates the hour and minute with a space.
  s = s.replace(/\b([01]?\d|2[0-3]) ([0-5]\d)(?= (?:pe|par|baje|bje|am|pm)\b)/g, '$1:$2')
  s = s.replace(/\bat (\d{1,2})(?![\d:.]| ?(?:am|pm|baje|bje|rs|rupees?|k|%|min|minutes?|hours?|ghante)\b)/g, 'at $1 baje')
  const partAny = /\b(subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night)\b/.exec(s)?.[1]
  const part = partAny
  const times: string[] = []
  const timeRe = /\b(\d{1,2})(?:[:.](\d{2}))? ?(baje|bje|am|pm|o'?clock)\b|\b(\d{1,2})[:.](\d{2})\b/g
  // "subah 8 aur raat 8" — a day-part directly before a bare hour
  s = s.replace(/\b(subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night) (\d{1,2})(?:[:.](\d{2}))?\b(?! ?(?:baje|bje|am|pm|min|ghante|din|tarikh|rs|rupaye|k\b))/g, (_x, p, h, mi) => {
    let hh = +h
    if (/dopahar|dupahar|afternoon|shaam|sham|evening/.test(p) && hh < 12) hh += 12
    else if (/raat|night/.test(p) && hh >= 6 && hh < 12) hh += 12
    else if (/subah|savere|morning/.test(p) && hh === 12) hh = 0
    return ` ${hh}:${mi ?? '00'} `
  })
  let tm: RegExpExecArray | null
  while ((tm = timeRe.exec(s))) {
    let h = +(tm[1] ?? tm[4]); const min = tm[2] ? +tm[2] : tm[5] ? +tm[5] : 0
    const suf = tm[3] ?? ''
    // the day-part closest before this time wins ("subah 8 aur raat 8 baje")
    const before = s.slice(0, tm.index).match(/\b(subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night)\b(?!.*\b(subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night)\b)/)
    const part = before?.[1] ?? partAny
    if (suf === 'pm' && h < 12) h += 12
    else if (suf === 'am' && h === 12) h = 0
    else if (suf !== 'am' && suf !== 'pm') {
      if (part && /dopahar|dupahar|afternoon|shaam|sham|evening/.test(part) && h < 12) h += 12
      else if (part && /raat|night/.test(part) && h >= 6 && h < 12) h += 12
      else if (part && /raat|night/.test(part) && h === 12) h = 0 // "raat 12 baje" = midnight
      else if (!part && h >= 1 && h <= 6) h += 12 // "5 baje" usually means 5 PM
      else if (!part && !day && h < 12 && now.getHours() * 60 + now.getMinutes() >= h * 60 + min) h += 12 // "at 7", said at 4:30 pm: this evening
    }
    if (h < 24 && min < 60) times.push(`${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`)
  }
  cut(/\b(\d{1,2})(?:[:.](\d{2}))? ?(baje|bje|am|pm|o'?clock)\b|\b(\d{1,2})[:.](\d{2})\b/g)
  if (!times.length && part) {
    times.push(/subah|savere|morning/.test(part) ? '09:00' : /dopahar|dupahar|afternoon/.test(part) ? '14:00' : /shaam|sham|evening/.test(part) ? '18:00' : '21:00')
  }
  if (part) cut(/\b(subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night)( ko| me| mein)?\b/)

  // ---------- fallback: chrono-node for English phrasings we don't know ("jan 31", "in 2 weeks", "next month at noon") ----------
  // "twice a day after food" is a dose, not a date (chrono reads "a day after" as tomorrow).
  if (!rel && !day && !times.length && !new RegExp(DOSE_SRC).test(s)) {
    const r = chrono.parse(s, now, { forwardDate: true }).find((x) => /[a-z]/.test(x.text) && (x.start.isCertain('day') || x.start.isCertain('weekday') || x.start.isCertain('hour') || !!x.start.get('day') && /\b(in|after|next|this|tonight|week|month)\b/.test(x.text)))
    if (r) {
      const d = r.start.date()
      day = new Date(d.getFullYear(), d.getMonth(), d.getDate())
      if (r.start.isCertain('hour')) times.push(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`)
      cut(new RegExp(escapeRe(r.text)))
    }
  }

  // ---------- amount ----------
  let amount: number | undefined
  if ((m = s.match(/(?:₹|rs\.?|inr)\s?(\d[\d,]*(?:\.\d+)?)/)) || (m = s.match(/\b(\d[\d,]*(?:\.\d+)?) ?(?:rs|rupaye|rupay|rupees|rupee|₹|k)\b/))) {
    amount = parseFloat(m[1].replace(/,/g, '')) * (/\d ?k\b/.test(m[0]) ? 1000 : 1); cut(new RegExp(escapeRe(m[0])))
  } else if ((m = s.match(/\b(\d{2,7})\b/))) { amount = +m[1]; cut(new RegExp(`\\b${m[1]}\\b`)) }

  const has = (re: RegExp) => re.test(s)
  const due = rel ?? (day || times.length ? combine(day ?? startOfDay(now), times[0], now, !day) : undefined)

  // ---------- type detection ----------
  if (/^\s*(note|likh lo|likho|yaad rakh|save)\b[:\s]/.test(s) || /^\s*note:/.test(input.toLowerCase())) {
    const body = clean(s.replace(/^\s*(note|likh lo|likho|yaad rakh|save)\b:?/, ''))
    return { type: 'note', fields: { title: cap(body.split(' ').slice(0, 6).join(' ')), body: input.replace(/^\s*\w+( lo)?:?\s*/i, '') }, summary: 'Note' }
  }
  const DOSE = new RegExp(DOSE_SRC, 'g')
  const doses = [...s.matchAll(DOSE)]
  if (has(/\b(dawai|dawa|dava|davai|medicine|tablet|goli|capsule|syrup|meds?|injection)\b/) || doses.some((d) => d[1] || d[2] || d[3])) {
    const count = doses.map((d) => d[1] ?? d[2] ?? d[3]).find(Boolean)
    const n = count ? ({ once: 1, one: 1, ek: 1, twice: 2, two: 2, do: 2, thrice: 3, three: 3, teen: 3 } as Record<string, number>)[count] ?? +count : 1
    s = s.replace(DOSE, ' ')
    const name = clean(s.replace(/\b(dawai|dawa|dava|davai|medicine|tablet|goli|capsule|syrup|meds?|injection|take|lena|leni|khana|khani|hai|ki|ka|ke|mg|subah|savere|morning|dopahar|dupahar|afternoon|shaam|sham|evening|raat|night|aur|and)\b/g, ' '))
    // "subah shaam BP ki goli": one dose for each part of the day named
    const lower = input.toLowerCase()
    const partTimes = ([[/\b(subah|savere|morning)\b/, '09:00'], [/\b(dopahar|dupahar|afternoon)\b/, '14:00'], [/\b(shaam|sham|evening)\b/, '18:00'], [/\b(raat|night)\b/, '21:00']] as const).filter(([re]) => re.test(lower)).map(([, t]) => t)
    if (partTimes.length > 1 && times.length <= 1) times.splice(0, times.length, ...partTimes)
    const tt = times.length ? times : n >= 3 ? ['09:00', '14:00', '21:00'] : n === 2 ? ['09:00', '21:00'] : ['09:00']
    return { type: 'med', fields: { name: cap(name || 'Medicine'), times: tt, active: true }, summary: `Medicine reminder daily at ${tt.join(', ')}` }
  }
  const placeM = s.match(/^\s*(?:maine |mera |meri |mere )?(.+?) (.+?) (?:me|mein|mai|main|pe|par|in|on|under|ke andar|ke neeche|ke niche|ke upar)\s+(?:rakh|rakha|rakhi|rakhe|rakhaa|kept|placed|hai)/)
  if (placeM || has(/\b(rakha|rakhi|rakhe|kept|placed)\b/)) {
    if (placeM) {
      return { type: 'item', fields: { title: cap(clean(placeM[1])), place: clean(placeM[2]) }, summary: `"${clean(placeM[1])}" is in ${clean(placeM[2])}` }
    }
    const t = clean(s.replace(/\b(rakha|rakhi|rakhe|kept|placed|hai|maine)\b/g, ' '))
    return { type: 'item', fields: { title: cap(t), place: '' }, summary: 'Where is it' }
  }
  // "passport is in the top drawer": only for places people keep things in, so "meeting is in delhi" stays a task.
  const isIn = due === undefined && s.match(/^(?!\s*(?:where|what|which|who|how|is|are)\b)\s*(?:(?:my|the|i|kept|put) )*(.+?) (?:is |are )?(?:kept |lying )?(in|inside|on|under|behind|near) ((?:the |my )?(?:\w+ ){0,4}(?:drawer|almirah|almari|cupboard|wardrobe|closet|cabinet|shelf|locker|safe|bag|backpack|purse|wallet|box|table|desk|fridge|rack|pocket|suitcase|trunk|bed)s?)\s*$/)
  if (isIn && has(/\b(?:is|are|kept|put)\b/)) {
    const what = clean(isIn[1]), place = clean(/^in/.test(isIn[2]) ? isIn[3] : `${isIn[2]} ${isIn[3]}`)
    return { type: 'item', fields: { title: cap(what), place }, summary: `"${what}": ${place}` }
  }
  // "ramesh ko 300 dene hain" = the user owes Ramesh; "rahul se 500 lene hain" = Rahul owes the user.
  const owes = s.match(/\b(\w+) ko\b.*\b(?:dene|dena)(?: hain| hai| he| h)?\b/), owed = s.match(/\b(\w+) se\b.*\b(?:lene|lena)(?: hain| hai| he| h)?\b/)
  const lent = owed ?? (owes ? null : s.match(/\b(\w+) ko\b.*\b(udhaar|udhar|diye|diya|di|lent|de diye)\b/) || s.match(/\b(?:lent|gave|given)\b.* to (\w+)/) || s.match(/\b(\w+) owes me\b/) || s.match(/\b(?:lent|loaned) (?!(?:to|a|the|my|some|money|cash|rs|rupees?)\b)([a-z]\w*)/))
  const borrowed = owes ?? (owed ? null : s.match(/\b(\w+) se\b.*\b(udhaar|udhar|liye|liya|li|borrowed|le liye)\b/) || s.match(/\bborrowed\b.* from (\w+)/) || s.match(/\bi owe (\w+)/))
  if ((lent || borrowed) && amount) {
    const kind = lent ? 'lent' : 'borrowed'
    const person = cap((lent ?? borrowed)![1])
    return {
      type: 'expense',
      fields: { title: kind === 'lent' ? `Lent to ${person}` : `Borrowed from ${person}`, amount, kind, person, at: Date.now(), category: 'Udhaar', settled: false, dueBy: due, source: 'manual' },
      summary: `${kind === 'lent' ? 'Lent' : 'Borrowed'} ₹${amount} ${kind === 'lent' ? 'to' : 'from'} ${person}. Reminder ${fmtWhen(due ?? combine(addDays(now, 7), '10:00', now, false))}`,
    }
  }
  if (has(/\b(birthday|bday|janamdin|janmdin|anniversary|expiry|expire|expires|validity)\b/)) {
    const kind = has(/birthday|bday|janamdin|janmdin/) ? 'birthday' : has(/anniversary/) ? 'anniversary' : 'expiry'
    const title = cap(clean(s.replace(/\b(is|are|on|my|mera|meri|mere|expires?|expiring|expiry|expire|validity|valid till|khatam|hoga|hogi|hai|ho|raha|rahi|rahe|ko|jayega|jaayega|jayegi)\b/g, ' ')))
    return { type: 'date', fields: { title: title || cap(kind), date: (day ?? addDays(now, 1)).getTime(), kind, yearly: kind !== 'expiry', remindDaysBefore: 1 }, summary: `${cap(kind)} on ${fmtDay(day ?? addDays(now, 1))}` }
  }
  if (has(/\b(bill|recharge|emi|rent|kiraya|kiraaya|subscription|premium|fees|fee|renew|renewal|bharna|bharni|pay karna|insurance|loan|netflix|prime|hotstar|spotify|youtube premium|jio|airtel|vi|broadband|wifi|maintenance)\b/) && !(amount && has(/\b(paid|spent|kharch\w*|bhar diya|bhar diye|bhar di|pay kiya|pay kar diya|de diya|de diye)\b/) && !rel && !day)
    && (amount || has(/\b(bill|recharge|emi|subscription|premium)\b/) || repeat !== 'none')) {
    const title = cap(clean(s.replace(/\b(bharna|bharni|pay karna|dena|deni|hai|ka|ki|ke|karna)\b/g, ' ')))
    const d = due ?? combine(addDays(now, 1), '10:00', now, false)
    return {
      type: 'bill', fields: { title, amount, due: d, repeat: repeat === 'none' ? 'monthly' : repeat, remindDaysBefore: 1, history: [] },
      summary: `Bill ${amount ? '₹' + amount + ' ' : ''}due ${fmtWhen(d)} (${repeat === 'none' ? 'monthly' : repeat})`,
    }
  }
  const expenseWords = has(/\b(kharch(?:a)?|spent|paid|expense|salary|income|credited|refund|received)\b/)
  if (amount && (!day && !rel && !times.length || expenseWords && !rel) && repeat === 'none') {
    const income = has(/\b(salary|mila|mile|mili|received|income|aaya|aaye|aayi|aai|credited|bonus|refund|returned|wapas|lautaye|lautaya)\b/)
    const title = cap(clean(s.replace(/\b(ka|ki|ke|kharcha|kharch|spent|paid|diya|diye|mila|mile|mili|received|got|income|aaya|aaye|aayi|aai|credited|on|for|hue|hua|hui|gaye|gaya|gayi|lage|laga|lagi|kiye|kiya|bhar|i|dalwaya|dalwaye|dalaya|bharwaya|kharida|kharidi|liya|liye|li|ne|wapas|returned|lautaye|lautaya)\b/g, ' '))) || 'Expense'
    return { type: 'expense', fields: { title, amount, kind: income ? 'income' : 'spent', at: due ?? now.getTime(), category: guessCategory(title), source: 'manual' }, summary: `${income ? 'Income' : 'Spent'} ₹${amount} — ${title}` }
  }
  const title = cap(clean(s.replace(REMINDER_REQUEST, ' ')).replace(/(?:\s+(?:by|before|till|until|tak|se pehle))+$/, '')) || cap(input.trim())
  return {
    type: 'task',
    fields: { title, due, remind: !!due, repeat, priority: has(/\b(urgent|zaroori|jaruri|important|imp)\b/) ? 'high' : 'normal', done: false },
    summary: due ? `Task — remind ${fmtWhen(due)}${repeat !== 'none' ? ` (${repeat})` : ''}` : 'Task (no date)',
  }
}

function combine(day: Date, time: string | undefined, now: Date, rollIfPast: boolean) {
  const [h, mi] = (time ?? '09:00').split(':').map(Number)
  const d = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, mi)
  if (rollIfPast && d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1)
  return d.getTime()
}

const FILLER = /\b(aur|and|pe|par|baje|bje|tak|yaad|dilana|dilao|dila|dena|remind|me|mujhe|ko|to|hai|h|please|plz|pls|karna|krna|krne|karne|karni|krni|of|ki|ka|ke|wala|wali|wale|baare|about|set|reminder|at|on|for|the|a)\b/g
function clean(s: string) { return s.replace(FILLER, ' ').replace(/[,.:;!?]+/g, ' ').replace(/\s+/g, ' ').trim() }
const cap = (s: string) => s ? s[0].toUpperCase() + s.slice(1) : s
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function guessCategory(t: string) {
  const x = t.toLowerCase()
  if (/petrol|diesel|fuel|uber|ola|rapido|metro|bus|auto|cab|train/.test(x)) return 'Travel'
  if (/zomato|swiggy|food|khana|lunch|dinner|chai|coffee|restaurant|pizza|burger/.test(x)) return 'Food'
  if (/grocery|sabzi|blinkit|zepto|bigbasket|milk|doodh|ration/.test(x)) return 'Groceries'
  if (/amazon|flipkart|myntra|shopping|kapde|clothes|meesho/.test(x)) return 'Shopping'
  if (/recharge|bill|electricity|bijli|wifi|internet|rent|kiraya|gas/.test(x)) return 'Bills'
  if (/doctor|medicine|dawai|hospital|pharmacy|chemist/.test(x)) return 'Health'
  if (/movie|netflix|spotify|game|party/.test(x)) return 'Fun'
  return 'Other'
}

export function fmtDay(d: Date) { return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }) }
export function fmtWhen(ms: number) {
  const d = new Date(ms)
  return d.toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
}
