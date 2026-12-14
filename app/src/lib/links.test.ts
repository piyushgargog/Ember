import { expect, test } from 'vitest'
import { emberLink } from './links'

test('ember:// links are matched exactly, look-alikes never reach the microphone', () => {
  expect(emberLink('ember://voice')?.host).toBe('voice')
  expect(emberLink('ember://search')?.host).toBe('search')
  expect(emberLink('ember://share?text=hi')?.params.get('text')).toBe('hi')
  for (const trick of ['ember://voice2', 'ember://voice.evil', 'ember://VOICEX', 'ember://addvoice'])
    expect(emberLink(trick)?.host).toBe('add')
  for (const trick of ['ember://x@voice', 'ember://voice:80', 'https://voice', 'not a url'])
    expect(emberLink(trick)).toBeNull()
})
