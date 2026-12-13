import { expect, test } from 'vitest'
import { spokenHinglish } from './voice'
import { parseQuick } from '../lib/parse'

test('Hindi voice transcription keeps Hinglish task wording and the stated time', async () => {
  const command = await spokenHinglish('कल शाम आठ बजे कॉल याद दिलाना')
  expect(command).toBe('kal shaam 8 baje call yaad dilaanaa')
  const now = new Date(2026, 11, 13, 16, 0)
  expect(parseQuick(command, now).fields.due).toBe(new Date(2026, 11, 14, 20, 0).getTime())
})

test('voice transcription converts hour and duration words, while preserving English names', async () => {
  expect(await spokenHinglish('दो मिनट बाद call Rahul')).toBe('2 minat baad call Rahul')
})
