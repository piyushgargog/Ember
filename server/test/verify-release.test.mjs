// The deploy check must accept a manifest signed by rust/release-sign and refuse any change to it.
// Fixture: signed with a throwaway test key (not the Ember release key).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { signedMessage, verifySignatures } from '../scripts/verify-release.mjs'

const doc = JSON.parse(readFileSync(new URL('./fixtures/release-signatures.json', import.meta.url), 'utf8'))
const pub = readFileSync(new URL('./fixtures/release-test-key.pub', import.meta.url), 'utf8')
const flip = (at) => { const s = Buffer.from(doc.signature, 'base64'); s[at] ^= 1; return { ...doc, signature: s.toString('base64') } }

test('a manifest signed by the Rust tool verifies', () => assert.equal(verifySignatures(doc, pub), true))
test('a changed version, file hash or size is refused', () => {
  assert.equal(verifySignatures({ ...doc, version: '9.9.8' }, pub), false)
  assert.equal(verifySignatures({ ...doc, files: doc.files.map((f, i) => i ? f : { ...f, sha256: 'f'.repeat(64) }) }, pub), false)
  assert.equal(verifySignatures({ ...doc, files: doc.files.map((f, i) => i ? f : { ...f, size: f.size + 1 }) }, pub), false)
  assert.equal(verifySignatures({ ...doc, files: doc.files.slice(1) }, pub), false)
})
test('either broken half of the hybrid signature is refused', () => {
  assert.equal(verifySignatures(flip(100), pub), false)
  assert.equal(verifySignatures(flip(3309 + 5), pub), false)
})
test('another key is refused', () => {
  const other = Buffer.from(pub.trim(), 'base64'); other[10] ^= 1
  assert.equal(verifySignatures(doc, other.toString('base64')), false)
})
test('the signed message is order-independent and exact', () => {
  const a = signedMessage('1', [{ name: 'b', size: 2, sha256: 'bb' }, { name: 'a', size: 1, sha256: 'aa' }])
  assert.equal(a, 'ember-release/v1\n1\naa  1  a\nbb  2  b\n')
})
