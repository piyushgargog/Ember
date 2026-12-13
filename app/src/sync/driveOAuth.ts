import { Capacitor } from '@capacitor/core'
import { delMeta, getMeta, setMeta } from '../db/db'

const relay = import.meta.env.VITE_EMBER_PUSH_RELAY as string | undefined
const relayPattern = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/
const META = 'browserDriveSession'
const FLOW = 'browserDriveAuthorization'
const scope = 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.email'
const context = new TextEncoder().encode('ember/browser-drive-session/v1')
type Flow = { state: string; verifier: string; session: string; origin: string; createdAt: number }
type Envelope = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; body: ArrayBuffer }
export type DriveAccess = { accessToken: string; expiresAt: number; account: string }

export class DriveReconnectError extends Error {
  constructor() { super('Reconnect background Drive in Settings.') }
}

export const backgroundDriveAvailable = () => !Capacitor.isNativePlatform() && relayPattern.test(relay ?? '')
export const hasBackgroundDrive = async () => backgroundDriveAvailable() && !!(await getMeta<Envelope>(META))

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const randomSecret = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

async function request<T>(action: string, params: object = {}) {
  if (!relay || !backgroundDriveAvailable()) throw new Error('Background Drive is unavailable for this deployment.')
  const response = await fetch(relay, {
    method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, referrerPolicy: 'no-referrer',
    credentials: 'omit', signal: AbortSignal.timeout(20_000), body: JSON.stringify({ action, ...params }),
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
  const config = await request<{ clientId: string; redirectUri: string }>('drive-config')
  const here = new URL(location.href)
  here.search = ''; here.hash = ''
  if (config.redirectUri !== here.href || !/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(config.clientId)) throw new Error('The configured Drive redirect URI does not match this Ember site.')
  const flow = { state: randomSecret(), verifier: randomSecret(), session: await readSession() ?? randomSecret(), origin: here.href, createdAt: Date.now() }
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

async function saveSession(session: string) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const clear = new TextEncoder().encode(session)
  try {
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context }, key, clear)
    await setMeta(META, { key, iv, body } satisfies Envelope)
  } finally { clear.fill(0) }
}

async function readSession() {
  const saved = await getMeta<Envelope>(META)
  if (!saved) return
  const clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv, additionalData: context }, saved.key, saved.body))
  try { return new TextDecoder().decode(clear) } finally { clear.fill(0) }
}

let callback: Promise<DriveAccess | undefined> | undefined

export function finishBackgroundDrive(): Promise<DriveAccess | undefined> {
  if (!backgroundDriveAvailable()) return Promise.resolve(undefined)
  callback ??= finishAuthorization()
  return callback
}

async function finishAuthorization() {
  const url = new URL(location.href)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const raw = sessionStorage.getItem(FLOW)
  if (!raw || !state || (!code && !url.searchParams.has('error'))) return
  sessionStorage.removeItem(FLOW)
  url.search = ''; url.hash = ''
  history.replaceState(null, '', url.href)
  const flow = JSON.parse(raw) as Flow
  if (state !== flow.state || url.href !== flow.origin || Math.abs(Date.now() - flow.createdAt) > 15 * 60_000) throw new Error('The Google sign-in request expired. Connect again from Settings.')
  if (!code) throw new Error('Google background authorization was cancelled.')
  const result = await request<DriveAccess>('drive-connect', { code, verifier: flow.verifier, session: flow.session })
  await saveSession(flow.session)
  return result
}

export async function refreshBackgroundDrive(renew = false): Promise<DriveAccess | undefined> {
  if (!backgroundDriveAvailable()) return
  const session = await readSession()
  if (!session) return
  return request<DriveAccess>('drive-token', { session, renew })
}

export async function disconnectBackgroundDrive() {
  const session = await readSession()
  if (session) await request('drive-disconnect', { session })
  await delMeta(META)
}
