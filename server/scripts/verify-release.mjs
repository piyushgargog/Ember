// Checks a release's SIGNATURES.json against the release key pinned in ./release-key.pub.
// The signature is hybrid: ML-DSA-65 (FIPS 204, via @noble/post-quantum) and Ed25519 (node:crypto) over the
// same message; both must verify. Matches rust/release-sign and rust/vault/src/pq.rs byte for byte.
import { createPublicKey, verify } from 'node:crypto'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'

const ML_DSA_PK = 1952
const ML_DSA_SIG = 3309
const CONTEXT = new TextEncoder().encode('ember/sig/v1/release')
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex')

/** The exact bytes signed: header, version, then "sha256  size  name" per file, sorted. */
export function signedMessage(version, files) {
  const lines = files.map((f) => `${f.sha256}  ${f.size}  ${f.name}`).sort()
  return `ember-release/v1\n${version}\n${lines.join('\n')}\n`
}

/** True only when both halves of the hybrid signature verify for this public key. */
export function verifySignatures(doc, publicKeyBase64) {
  const pk = Buffer.from(publicKeyBase64.trim(), 'base64')
  const sig = Buffer.from(String(doc?.signature ?? ''), 'base64')
  if (doc?.v !== 1 || doc.alg !== 'ML-DSA-65+Ed25519' || !Array.isArray(doc.files)) return false
  if (pk.length !== ML_DSA_PK + 32 || sig.length !== ML_DSA_SIG + 64) return false
  const message = Buffer.from(signedMessage(String(doc.version), doc.files))
  const ml = ml_dsa65.verify(sig.subarray(0, ML_DSA_SIG), message, pk.subarray(0, ML_DSA_PK), { context: CONTEXT })
  const edKey = createPublicKey({ key: Buffer.concat([ED25519_SPKI, pk.subarray(ML_DSA_PK)]), format: 'der', type: 'spki' })
  const ed = verify(null, Buffer.concat([Buffer.from([CONTEXT.length]), CONTEXT, message]), edKey, sig.subarray(ML_DSA_SIG))
  return ml && ed
}

/** Throws unless every sha256 in `expected` is listed in a validly signed SIGNATURES.json. */
export async function checkRelease(url, publicKeyBase64, expected) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`Could not download the release signatures (${response.status}). Nothing was deployed.`)
  const doc = await response.json()
  if (!verifySignatures(doc, publicKeyBase64)) {
    throw new Error('The release signature is not valid for the Ember release key. Nothing was deployed.')
  }
  for (const sha of expected) {
    if (!doc.files.some((f) => f.sha256 === sha)) {
      throw new Error(`A file pinned in web.json (${sha.slice(0, 12)}…) is not in the signed release. Nothing was deployed.`)
    }
  }
  return doc
}
