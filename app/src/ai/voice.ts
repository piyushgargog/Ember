import { Capacitor, registerPlugin } from '@capacitor/core'
import { parseQuick, REMINDER_REQUEST } from '../lib/parse'

interface SpeechPlugin {
  listen(): Promise<{ text: string; alternatives?: string[] }>
  cancel(): Promise<void>
}

const NativeSpeech = registerPlugin<SpeechPlugin>('Speech')
const romanLetters: Record<string, string> = {
  A: 'aa', I: 'i', U: 'u', T: 't', D: 'd', N: 'n', M: 'n', 'ॉ': 'o',
}
// How people type these words in Hinglish. Plain transliteration gives "miting", "bil", "shukravaar" or "die",
// which the parser does not recognise. Spoken English words come back in Devanagari and are mapped back.
const commonWords: Record<string, string> = Object.fromEntries(Object.entries({
  // time and days
  kal: 'कल', parso: 'परसों परसो', aaj: 'आज', abhi: 'अभी', subah: 'सुबह सुबे', shaam: 'शाम', raat: 'रात', dopahar: 'दोपहर', baje: 'बजे',
  minute: 'मिनट मिनिट', ghante: 'घंटे घंटों', ghanta: 'घंटा', hafte: 'हफ्ते हफ़्ते', mahine: 'महीने', saal: 'साल', roz: 'रोज़ रोज', har: 'हर',
  baad: 'बाद', tak: 'तक', pehle: 'पहले', somvar: 'सोमवार', mangalvar: 'मंगलवार', budhvar: 'बुधवार', guruvar: 'गुरुवार', shukravar: 'शुक्रवार',
  shanivar: 'शनिवार', ravivar: 'रविवार', itvaar: 'इतवार', aadhe: 'आधे', dedh: 'डेढ़',
  // numbers, so "आठ बजे" still becomes "8 baje"
  ek: 'एक', do: 'दो', teen: 'तीन', chaar: 'चार', paanch: 'पांच पाँच', chhe: 'छह छः छे', saat: 'सात', aath: 'आठ', nau: 'नौ', das: 'दस',
  gyaarah: 'ग्यारह', baarah: 'बारह', pandrah: 'पंद्रह', bees: 'बीस', tees: 'तीस',
  // verbs and little words
  yaad: 'याद', dilana: 'दिलाना', dilao: 'दिलाओ', dila: 'दिला', dena: 'देना', lena: 'लेना', karna: 'करना', karni: 'करनी', karne: 'करने', kar: 'कर',
  jaana: 'जाना', jaane: 'जाने', bharna: 'भरना', lagana: 'लगाना', laga: 'लगा', diye: 'दिए दिये', diya: 'दिया', liye: 'लिए लिये', liya: 'लिया',
  rakha: 'रखा', rakhi: 'रखी', rakhe: 'रखे', peena: 'पीना', peene: 'पीने', khana: 'खाना', badalna: 'बदलना', mila: 'मिला', mile: 'मिले',
  kharch: 'खर्च', kharcha: 'खर्चा', wapas: 'वापस', udhaar: 'उधार', rupaye: 'रुपये रुपए रुपया', kaam: 'काम', paani: 'पानी',
  ka: 'का', ki: 'की', ke: 'के', hai: 'है', hain: 'हैं', ko: 'को', mein: 'में', pe: 'पे', par: 'पर', aur: 'और', ne: 'ने', se: 'से',
  // English words said while speaking Hindi
  call: 'कॉल', phone: 'फोन फ़ोन', meeting: 'मीटिंग', office: 'ऑफिस ऑफ़िस', bill: 'बिल', bank: 'बैंक', gym: 'जिम', doctor: 'डॉक्टर डाक्टर',
  backup: 'बैकअप बेकअप', night: 'नाइट', review: 'रिव्यू रिव्यु', morning: 'मॉर्निंग मोर्निंग', brief: 'ब्रीफ', budget: 'बजट', amount: 'अमाउंट अमाउन्ट',
  notes: 'नोट्स', settings: 'सेटिंग्स सेटिंग', delete: 'डिलीट', pending: 'पेंडिंग', drive: 'ड्राइव', calendar: 'कैलेंडर कैलेन्डर',
  sms: 'एसएमएस', money: 'मनी', done: 'डन', open: 'ओपन', sync: 'सिंक', d: 'डी',
  wala: 'वाला', wale: 'वाले', wali: 'वाली', kitna: 'कितना', kitni: 'कितनी', kitne: 'कितने', kahan: 'कहाँ कहां', kidhar: 'किधर', baaki: 'बाकी बाक़ी',
  appointment: 'अपॉइंटमेंट अपॉइंटमेंट', password: 'पासवर्ड', timer: 'टाइमर', alarm: 'अलार्म', reminder: 'रिमाइंडर', recharge: 'रिचार्ज',
  birthday: 'बर्थडे', anniversary: 'एनिवर्सरी', party: 'पार्टी', laptop: 'लैपटॉप', charger: 'चार्जर', mobile: 'मोबाइल', emi: 'ईएमआई',
  rent: 'रेंट', insurance: 'इंश्योरेंस', passport: 'पासपोर्ट', license: 'लाइसेंस', netflix: 'नेटफ्लिक्स', wifi: 'वाईफाई वाई-फाई वाइफाई',
  dawai: 'दवाई', dawa: 'दवा', tablet: 'टैबलेट', goli: 'गोली', mummy: 'मम्मी', papa: 'पापा', note: 'नोट', task: 'टास्क', message: 'मैसेज',
  email: 'ईमेल', project: 'प्रोजेक्ट', client: 'क्लाइंट', payment: 'पेमेंट', salary: 'सैलरी', online: 'ऑनलाइन', order: 'ऑर्डर', class: 'क्लास',
}).flatMap(([roman, spoken]) => spoken.split(' ').map((word) => [word, roman])))

/** Names and other words the list does not know: plain Hinglish spelling ("raahul" → "rahul", "die" → "diye"). */
const tidy = (word: string) => word.replace(/aa(?=[^aeiou\s])/g, 'a').replace(/aa$/, 'a').replace(/ie$/, 'iye').replace(/ae$/, 'aye').replace(/ii/g, 'i').replace(/uu/g, 'u')
const numberWords: Record<string, number> = {
  ek: 1, do: 2, teen: 3, tin: 3, chaar: 4, chaarh: 4, paanch: 5, paanchh: 5, chhah: 6, chhe: 6,
  saat: 7, aath: 8, nau: 9, das: 10, gyaarah: 11, baarah: 12, pandrah: 15, bees: 20, bis: 20, tis: 30, tees: 30,
}

/** Romanizes Devanagari speech into Hinglish. The transliteration tables load only when first needed. */
export async function spokenHinglish(input: string) {
  const Sanscript = /[\u0900-\u097F]/.test(input) ? (await import('@indic-transliteration/sanscript')).default : null
  const romanized = input.replace(/[\u0900-\u097F]+/g, (word) => commonWords[word] ?? tidy(Sanscript!.t(word.replace(/ऑ/g, 'ओ'), 'devanagari', 'itrans', { syncope: true })
    .replace(/\.[nN]/g, 'n')
    .replace(/[AIUTDNMॉ]/g, (letter: string) => romanLetters[letter])))
  return romanized.replace(/\b([a-z]+)(?=\s+(?:baje|bje|minat|min|minute|ghanta|ghante|din)\b)/gi,
    (word) => String(numberWords[word.toLowerCase()] ?? word)).trim()
}

/**
 * The recognizer offers up to five guesses. Prefer one Ember can act on (a time, a repeat, an amount),
 * otherwise keep the recognizer's own first choice.
 */
export function pickBest(candidates: string[], now = new Date()): string {
  let best = candidates[0] ?? '', bestScore = -1
  candidates.forEach((text, i) => {
    const p = parseQuick(text, now), f = p.fields
    const score = (f.due || f.every || f.dueBy ? 4 : 0) + (f.amount ? 2 : 0) + (p.type !== 'task' ? 1 : 0) + (REMINDER_REQUEST.test(text) ? 1 : 0) - i * 0.5
    if (score > bestScore) { best = text; bestScore = score }
  })
  return best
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
    try {
      const heard = await NativeSpeech.listen()
      signal?.throwIfAborted()
      return pickBest(await Promise.all([heard.text, ...(heard.alternatives ?? [])].filter(Boolean).map(spokenHinglish)))
    } finally { signal?.removeEventListener('abort', cancel) }
  } else {
    const { webListen } = await import('./webspeech')
    text = await webListen(options)
  }
  signal?.throwIfAborted()
  return await spokenHinglish(text)
}
