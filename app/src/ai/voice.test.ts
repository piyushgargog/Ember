import { expect, test } from 'vitest'
import { spokenHinglish } from './voice'
import { parseQuick } from '../lib/parse'

test('Hindi voice transcription keeps Hinglish task wording and the stated time', async () => {
  const command = await spokenHinglish('कल शाम आठ बजे कॉल याद दिलाना')
  expect(command).toBe('kal shaam 8 baje call yaad dilana')
  const now = new Date(2026, 11, 13, 16, 0)
  expect(parseQuick(command, now).fields.due).toBe(new Date(2026, 11, 14, 20, 0).getTime())
})

test('voice transcription converts hour and duration words, while preserving English names', async () => {
  expect(await spokenHinglish('दो मिनट बाद call Rahul')).toBe('2 minute baad call Rahul')
})

test('spoken English words and common Hindi words come out the way people type them', async () => {
  expect(await spokenHinglish('डॉक्टर अपॉइंटमेंट शुक्रवार को')).toBe('doctor appointment shukravar ko')
  expect(await spokenHinglish('बिजली का बिल 1200 परसों भरना है')).toBe('bijali ka bill 1200 parso bharna hai')
  expect(await spokenHinglish('राहुल को 500 रुपये उधार दिए')).toBe('rahul ko 500 rupaye udhaar diye')
  expect(await spokenHinglish('ऑफिस में लैपटॉप चार्जर रखा है')).toBe('office mein laptop charger rakha hai')
})

test('of the recognizer guesses, the one Ember can act on wins', async () => {
  const { pickBest } = await import('./voice')
  const now = new Date(2026, 11, 14, 12, 0)
  expect(pickBest(['bank jaana hai', 'bank jaana hai 5 baje'], now)).toBe('bank jaana hai 5 baje')
  expect(pickBest(['mummy ko call karna', 'mummy ko call karna hai'], now)).toBe('mummy ko call karna')
})
