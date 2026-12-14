// Passkey (WebAuthn) with the PRF extension: the authenticator returns a secret
// 32-byte value that never leaves your device unless you approve with fingerprint/face/PIN.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { b64, rand, unb64 } from './core'
import { getMeta } from '../db/db'

// Android: WebView has no WebAuthn, so we go through Credential Manager (PasskeyPlugin.kt)
// with the same WebAuthn JSON. rpId must be a domain with assetlinks.json for this app.
interface PasskeyPlugin { create(o: { requestJson: string }): Promise<{ responseJson: string }>; get(o: { requestJson: string }): Promise<{ responseJson: string }> }
const NativePasskey = registerPlugin<PasskeyPlugin>('Passkey')
const native = () => Capacitor.isNativePlatform()
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromB64url = (s: string) => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
export const DEFAULT_PASSKEY_RP_ID = (import.meta.env.VITE_EMBER_PASSKEY_RP_ID as string | undefined) ?? ''
export const getRpId = async () => (await getMeta<string>('rpId')) || DEFAULT_PASSKEY_RP_ID

const buf = (u: Uint8Array) => u.slice().buffer as ArrayBuffer

export function passkeySupported() {
  return native() || (typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials)
}

export async function createPasskey(label = 'Ember', onThisDevice = false, nativeRpId?: string): Promise<{ credId: string; prfSalt: string; prf: Uint8Array }> {
  if (!passkeySupported()) throw new Error('Passkeys are not supported in this browser')
  const prfSalt = rand(32)
  if (native()) {
    const rpId = nativeRpId || await getRpId()
    if (!rpId) throw new Error('Set the passkey domain (rpId) in Settings → Phone setup first')
    const req = {
      rp: { id: rpId, name: 'Ember' }, user: { id: b64url(rand(16)), name: label, displayName: label },
      challenge: b64url(rand(32)), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, timeout: 120000,
      extensions: { prf: { eval: { first: b64url(prfSalt) } } },
    }
    const res = JSON.parse((await NativePasskey.create({ requestJson: JSON.stringify(req) })).responseJson)
    const credId = b64(fromB64url(res.rawId ?? res.id))
    const first = res.clientExtensionResults?.prf?.results?.first
    if (res.clientExtensionResults?.prf?.enabled === false) throw new Error('Passkey provider does not support PRF (use Google Password Manager)')
    const prf = first ? fromB64url(first) : await getPrf(credId, b64(prfSalt), rpId)
    return { credId, prfSalt: b64(prfSalt), prf }
  }
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Ember' },
      user: { id: buf(rand(16)), name: label, displayName: label },
      challenge: buf(rand(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: {
        residentKey: 'required', userVerification: 'required',
        ...(onThisDevice ? { authenticatorAttachment: 'platform' } : {}),
      },
      ...(onThisDevice ? { hints: ['client-device'] } : {}),
      extensions: { prf: { eval: { first: buf(prfSalt) } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null
  if (!cred) throw new Error('Passkey creation was cancelled')
  if (onThisDevice && cred.authenticatorAttachment !== 'platform') throw new Error('Choose a passkey provider on this computer.')
  const ext = cred.getClientExtensionResults() as { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } }
  if (ext.prf?.enabled === false) throw new Error('This passkey provider does not support PRF, which Ember needs to decrypt this vault.')
  const credId = b64(new Uint8Array(cred.rawId))
  let prf: Uint8Array | null = ext.prf?.results?.first ? new Uint8Array(ext.prf.results.first) : null
  if (!prf) prf = (await assertAny([{ credId, prfSalt: b64(prfSalt) }], onThisDevice)).prf
  return { credId, prfSalt: b64(prfSalt), prf }
}

/** Ask the passkey for its PRF secret. allowed = list of {credId, prfSalt}. */
export async function getPrf(credId: string, prfSalt: string, nativeRpId?: string): Promise<Uint8Array> {
  const r = await assertAny([{ credId, prfSalt }], false, nativeRpId)
  return r.prf
}

export async function assertAny(allowed: { credId: string; prfSalt: string }[], onThisDevice = false, nativeRpId?: string): Promise<{ credId: string; prf: Uint8Array }> {
  if (!passkeySupported()) throw new Error('Passkeys are not supported in this browser')
  if (native()) {
    const rpId = nativeRpId || await getRpId()
    const ebc: Record<string, { first: string }> = {}
    for (const a of allowed) ebc[b64url(unb64(a.credId))] = { first: b64url(unb64(a.prfSalt)) }
    const req = {
      rpId, challenge: b64url(rand(32)), userVerification: 'required', timeout: 120000,
      allowCredentials: allowed.map((a) => ({ type: 'public-key', id: b64url(unb64(a.credId)) })),
      extensions: { prf: { evalByCredential: ebc } },
    }
    const res = JSON.parse((await NativePasskey.get({ requestJson: JSON.stringify(req) })).responseJson)
    const first = res.clientExtensionResults?.prf?.results?.first
    if (!first) throw new Error('Passkey did not return a PRF secret (unsupported provider)')
    return { credId: b64(fromB64url(res.rawId ?? res.id)), prf: fromB64url(first) }
  }
  const evalByCredential: Record<string, { first: ArrayBuffer }> = {}
  for (const a of allowed) evalByCredential[toB64url(a.credId)] = { first: buf(unb64(a.prfSalt)) }
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: buf(rand(32)),
      allowCredentials: allowed.map((a) => ({
        type: 'public-key' as const, id: buf(unb64(a.credId)),
        ...(onThisDevice ? { transports: ['internal' as const] } : {}),
      })),
      ...(onThisDevice ? { hints: ['client-device'] } : {}),
      userVerification: 'required',
      extensions: { prf: { evalByCredential } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null
  if (!cred) throw new Error('Passkey check was cancelled')
  const ext = cred.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer } } }
  const first = ext.prf?.results?.first
  if (!first) throw new Error('Passkey did not return a PRF secret (unsupported provider)')
  return { credId: b64(new Uint8Array(cred.rawId)), prf: new Uint8Array(first) }
}

const toB64url = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
