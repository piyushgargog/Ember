import { Capacitor } from '@capacitor/core'
import { db, delMeta, getMeta, setMeta } from '../db/db'
import { openJSON, sealJSON, type Box } from '../crypto/core'
import { dataKey, useVault } from '../store/vault'
import { defaultRelay as relay, isAppsScriptRelay } from './relayEndpoint'

const suffix = relay && !isAppsScriptRelay(relay) ? ':' + relay : ''
const META = 'browserDriveSession' + suffix
const FLOW = 'browserDriveAuthorization' + suffix
const scope = 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.email'
const context = new TextEncoder().encode('ember/browser-drive-session/v1')
const sessionContext = 'ember/browser-drive-session/v2'
type LegacyEnvelope = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; body: ArrayBuffer }
type VaultEnvelope = { v: 2; box: Box }
type Envelope = LegacyEnvelope | VaultEnvelope
type Flow = { state: string; verifier: string; session: string; sealedSession: VaultEnvelope; origin: string; createdAt: number }
export type DriveAccess = { accessToken: string; expiresAt: number; account: string }

export class DriveReconnectError extends Error {
  constructor() { super('Reconnect background Drive in Settings.') }
}

export const backgroundDriveAvailable = () => !Capacitor.isNativePlatform() && !!relay
export const hasBackgroundDrive = async () => backgroundDriveAvailable() && !!(await getMeta<Envelope>(META))

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const randomSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

async function request<T>(action: string, params: object = {}) {
  if (!relay || !backgroundDriveAvailable()) throw new Error('Background Drive is unavailable for this deployment.')
  const response = await fetch(relay, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, referrerPolicy: 'no-referrer',
    credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(20_000), body: JSON.stringify({ action, ...params }),
    redirect: isAppsScriptRelay(relay) ? 'follow' : 'error',
  })
  if (!response.ok) throw new Error('Could not contact background Drive.')
  const result = await response.json() as T & { ok?: boolean; error?: string }
  if (result.ok !== true) {
    if (result.error === 'drive-consent-needed') throw new DriveReconnectError()
    if (result.error === 'drive-account-unverified') throw new Error('Select the Google account configured for this Ember deployment.')
    if (result.error === 'drive-not-configured') throw new Error('Background Drive has not been configured on this Ember relay.')
    throw new Error('Background Drive is temporarily unavailable.')
  }
  return result
}

export async function beginBackgroundDrive(email?: string) {
  const key = dataKey()
  const config = await request<{ clientId: string; redirectUri: string }>('drive-config')
  const here = new URL(location.href)
  here.search = ''; here.hash = ''
  if (config.redirectUri !== here.href || !/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(config.clientId)) throw new Error('The configured Drive redirect URI does not match this Ember site.')
  const session = await readSession(key).catch((error) => {
    if (!(error instanceof DriveReconnectError)) throw error
  }) ?? randomSecret()
  if (key !== dataKey()) throw new Error('Unlock Ember before connecting background Drive.')
  const flow: Flow = { state: randomSecret(), verifier: randomSecret(), session, sealedSession: sealSession(key, session), origin: here.href, createdAt: Date.now() }
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier))))
  sessionStorage.setItem(FLOW, JSON.stringify(flow))
  const query = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code', scope,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state: flow.state,
    code_challenge: challenge, code_challenge_method: 'S256',
  })
  if (email) query.set('login_hint', email)
  location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${query}`)
}

function sealSession(key: Uint8Array, session: string): VaultEnvelope {
  return { v: 2, box: sealJSON(key, session, sessionContext) }
}

async function readSession(key: Uint8Array): Promise<string | undefined> {
  const saved = await getMeta<Envelope>(META)
  if (!saved) return
  if (key !== dataKey()) throw new Error('Vault session changed')
  if ('v' in saved) {
    try { return openJSON<string>(key, saved.box, sessionContext) } catch { throw new DriveReconnectError() }
  }
  // Migrate an already connected browser on its next unlock, without new consent.
  const clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv, additionalData: context }, saved.key, saved.body))
  try {
    const session = new TextDecoder().decode(clear)
    await db.transaction('rw', db.meta, async () => {
      const current = await getMeta<Envelope>(META)
      if (!current || 'v' in current || String(current.iv) !== String(saved.iv)) return
      if (key !== dataKey()) throw new Error('Vault session changed')
      await setMeta(META, sealSession(key, session))
    })
    if (key !== dataKey()) throw new Error('Vault session changed')
    return session
  } finally { clear.fill(0) }
}

let callback: Promise<boolean> | undefined

export function finishBackgroundDrive(): Promise<boolean> {
  if (!backgroundDriveAvailable()) return Promise.resolve(false)
  callback ??= finishAuthorization()
  return callback
}

async function finishAuthorization() {
  const url = new URL(location.href)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const raw = sessionStorage.getItem(FLOW)
  if (!raw || !state || (!code && !url.searchParams.has('error'))) return false
  sessionStorage.removeItem(FLOW)
  url.search = ''; url.hash = ''
  history.replaceState(null, '', url.href)
  const flow = JSON.parse(raw) as Flow
  if (state !== flow.state || url.href !== flow.origin || flow.sealedSession?.v !== 2 || Math.abs(Date.now() - flow.createdAt) > 15 * 60_000) throw new Error('The Google sign-in request expired. Connect again from Settings.')
  if (!code) throw new Error('Google background authorization was cancelled.')
  await request('drive-connect', { code, verifier: flow.verifier, session: flow.session, vaultBound: true })
  await setMeta(META, flow.sealedSession)
  return true
}

export async function refreshBackgroundDrive(renew = false): Promise<DriveAccess | undefined> {
  if (!backgroundDriveAvailable() || useVault.getState().status !== 'unlocked') return
  const key = dataKey()
  const session = await readSession(key)
  if (!session) return
  if (key !== dataKey()) throw new Error('Vault session changed')
  const access = await request<DriveAccess>('drive-token', { session, renew })
  if (key !== dataKey()) throw new Error('Vault session changed')
  return access
}

export async function disconnectBackgroundDrive() {
  const session = await readSession(dataKey())
  if (session) await request('drive-disconnect', { session })
  await delMeta(META)
}
