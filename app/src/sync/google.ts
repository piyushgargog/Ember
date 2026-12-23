import { STANDALONE, STANDALONE_MESSAGE, standaloneApp } from '../lib/build'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { dataKey, useVault } from '../store/vault'
import { getMeta } from '../db/db'
import { finishBackgroundDrive, refreshBackgroundDrive, type DriveAccess } from './driveOAuth'
import { serverGoogleToken, serverLink } from './server'

// Client ID is not secret; kept in plain local meta so a new device can bootstrap before unlock.
// Web OAuth client (public identifier, not a secret). Android uses package name + signing SHA-1 instead.
const DEFAULT_WEB_CLIENT_ID = import.meta.env.VITE_EMBER_GOOGLE_CLIENT_ID as string | undefined
export const getClientId = async () => (await getMeta<string>('googleClientId')) || DEFAULT_WEB_CLIENT_ID

type GoogleService = 'drive' | 'calendar' | 'gmail'
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email'
const SCOPE = { drive: 'drive.appdata', calendar: 'calendar', gmail: 'gmail.readonly' }
const scopesFor = (service: GoogleService) => [`https://www.googleapis.com/auth/${SCOPE[service]}`, EMAIL_SCOPE]

interface GoogleAuthPlugin {
  authorize(o: { scopes: string[]; interactive: boolean }): Promise<{ accessToken: string; granted?: string[] }>
  forgetToken(o: { accessToken: string }): Promise<void>
  enableBackgroundDrive(o: { account: string }): Promise<void>
  readBackgroundDriveFile(o: { account: string; id: string; modified: string }): Promise<{ body?: string }>
  stageBackgroundDriveUpload(o: { account: string; name: string; vault: string; body: string }): Promise<{ staged: boolean }>
  backgroundDriveReceipt(o: { account: string; name: string }): Promise<{ id?: string }>
  acknowledgeBackgroundDriveUpload(o: { account: string; name: string; id: string }): Promise<void>
}
const NativeGoogle = registerPlugin<GoogleAuthPlugin>('GoogleAuth')
export const androidDriveOutbox = {
  stage: ({ account, name, vault, body }: { account: string; name: string; vault: string; body: string }) =>
    NativeGoogle.stageBackgroundDriveUpload({ account, name, vault, body }),
  receipt: (account: string, name: string) => NativeGoogle.backgroundDriveReceipt({ account, name }),
  acknowledge: (account: string, name: string, id: string) => NativeGoogle.acknowledgeBackgroundDriveUpload({ account, name, id }),
}

type Token = { value: string; exp: number; email?: string; background?: boolean }
const tokens: Partial<Record<GoogleService, Token>> = {}
let refresh: Promise<DriveAccess | undefined> | undefined
useVault.subscribe((state) => {
  if (state.status !== 'unlocked' && tokens.drive?.background) delete tokens.drive
})

declare global {
  interface Window { google?: { accounts: { oauth2: { initTokenClient: (o: unknown) => { requestAccessToken: (o?: unknown) => void } } } } }
}

function loadGis(): Promise<void> {
  if (window.google?.accounts) return Promise.resolve()
  return new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = 'https://accounts.google.com/gsi/client'; s.onload = () => res(); s.onerror = () => rej(new Error('Could not load Google sign-in'))
    document.head.appendChild(s)
  })
}

export const completeDriveSignIn = finishBackgroundDrive

async function useBackgroundToken(access: DriveAccess) {
  tokens.drive = { value: access.accessToken, exp: access.expiresAt, email: access.account, background: true }
  await setDriveAccount(access.account)
  return access.accessToken
}

async function renewDriveToken(force = false) {
  if (useVault.getState().status !== 'unlocked') return
  const key = dataKey()
  refresh ??= refreshBackgroundDrive(force).finally(() => { refresh = undefined })
  const access = await refresh
  if (key !== dataKey()) throw new Error('Vault session changed')
  return access ? useBackgroundToken(access) : undefined
}

const NO_GMAIL_BOX = 'Gmail was not allowed. Try again, and on Google\'s page tick the box for reading your email.'

export async function getToken(interactive = true, service: GoogleService = 'drive'): Promise<string> {
  // The public app has no Google project of its own: with your Ember server, Calendar goes through the server's
  // Google connection. Builds that carry the owner's Google project keep signing in directly, as before.
  if (service === 'calendar' && STANDALONE && await serverLink().catch(() => undefined)) {
    const previous = tokens.calendar
    if (previous && previous.exp > Date.now() + 60_000) return previous.value
    const access = await serverGoogleToken()
    tokens.calendar = { value: access.accessToken, exp: access.expiresAt, email: access.email }
    return access.accessToken
  }
  if (standaloneApp()) throw new Error(STANDALONE_MESSAGE)
  const previous = tokens[service]
  if (previous && previous.exp > Date.now() + 60_000) return previous.value
  if (service === 'drive' && !Capacitor.isNativePlatform()) {
    const value = await renewDriveToken()
    if (value) return value
  }
  const settings = useVault.getState().settings
  const scopes = scopesFor(service)
  if (Capacitor.isNativePlatform()) {
    const r = await NativeGoogle.authorize({ scopes, interactive })
    // Google lets the user go on without ticking the box; that token is good for nothing here.
    if (service === 'gmail' && r.granted && !r.granted.includes(scopes[0])) {
      await NativeGoogle.forgetToken({ accessToken: r.accessToken }).catch(() => null)
      throw new Error(NO_GMAIL_BOX)
    }
    await rememberToken(service, r.accessToken, 50 * 60)
    return r.accessToken
  }
  const clientId = await getClientId()
  if (!clientId) throw new Error('Add your Google OAuth Client ID in Settings first')
  if (!interactive) throw new Error('Google sign-in needed')
  await loadGis()
  return new Promise((resolve, reject) => {
    const client = window.google!.accounts.oauth2.initTokenClient({
      client_id: clientId, scope: scopes.join(' '), login_hint: settings.googleEmail, include_granted_scopes: false,
      callback: async (r: { access_token?: string; expires_in?: number; error?: string }) => {
        if (!r.access_token) return reject(new Error(r.error || 'Google sign-in failed'))
        await rememberToken(service, r.access_token, r.expires_in ?? 3600)
        resolve(r.access_token)
      },
      error_callback: (e: { message?: string }) => reject(new Error(e.message || 'Google sign-in cancelled')),
    })
    client.requestAccessToken()
  })
}

async function setDriveAccount(email: string) {
  const vault = useVault.getState()
  if (vault.status === 'unlocked' && email !== vault.settings.googleEmail) await vault.updateSettings({ googleEmail: email })
}

async function rememberToken(service: GoogleService, value: string, expiresIn: number) {
  const current = { value, exp: Date.now() + expiresIn * 1000, email: undefined as string | undefined }
  tokens[service] = current
  try {
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${value}` } })
    if (!response.ok) return
    const { email } = await response.json() as { email?: string }
    current.email = email
    if (service === 'drive' && tokens.drive === current && email) await setDriveAccount(email)
  } catch { /* account label can be fetched after the next sign-in */ }
}

export async function gfetch(url: string, init: RequestInit = {}, interactive = true): Promise<Response> {
  const target = new URL(url)
  const gmail = target.origin === 'https://gmail.googleapis.com' && target.pathname.startsWith('/gmail/v1/')
  if (!gmail && target.origin !== 'https://www.googleapis.com') throw new Error('Invalid Google API endpoint')
  const service = gmail ? 'gmail' : target.pathname.startsWith('/calendar/v3/') ? 'calendar' : 'drive'
  const send = (value: string) => {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${value}`)
    return fetch(url, { ...init, headers, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(45_000) })
  }
  const value = await getToken(interactive, service)
  let r = await send(value)
  if (r.status === 401) {
    const background = tokens[service]?.background
    delete tokens[service]
    const replacement = background ? await renewDriveToken(true) : undefined
    if (replacement) r = await send(replacement)
    if (r.status === 401) { delete tokens[service]; throw new Error('Google session expired — sync again') }
  }
  if (gmail && (r.status === 403 || r.status === 429)) {
    const refusal = await r.json().catch(() => null)
    if (r.status === 429 || tooFast(refusal)) throw new TooFastError()
    // Neither Ember nor Android may use this token again, or a permission given now would count only after an hour.
    const used = tokens.gmail?.value ?? value
    delete tokens.gmail
    if (Capacitor.isNativePlatform()) await NativeGoogle.forgetToken({ accessToken: used }).catch(() => null)
    throw new Error(gmailRefusal(refusal))
  }
  if (!r.ok) throw new Error(`Google API ${r.status}`)
  return r
}

/** Google allows only so many requests a minute. Wait and ask again. */
export class TooFastError extends Error {
  constructor() { super('Google asks Ember to read more slowly. It goes on from here at the next check.') }
}
export const tooFast = (body: unknown) => /rate_?limit|quota exceeded/i.test(JSON.stringify(body ?? ''))

/** Why Google refused, in words that say what to do. */
export function gmailRefusal(body: unknown): string {
  const error = (body as { error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } } | null)?.error
  const reasons = [...(error?.details ?? []), ...(error?.errors ?? [])].map((x) => x.reason ?? '').join(' ')
  if (/SCOPE_INSUFFICIENT|insufficientPermissions/.test(reasons)) return NO_GMAIL_BOX
  if (/SERVICE_DISABLED|accessNotConfigured/.test(reasons)) {
    const project = error?.message?.match(/project (\d+)/)?.[1]
    return `The Gmail API is off in your Google project${project ? ` ${project}` : ''}. Turn it on there. If you just did, wait five minutes and try again.`
  }
  return `Google did not allow reading Gmail: ${error?.message?.slice(0, 200) ?? 'no reason given'}`
}

export const signedIn = (service: GoogleService = 'drive') => (tokens[service]?.exp ?? 0) > Date.now()
export const signedInEmail = () => tokens.drive?.email
export const clearDriveAccess = () => { delete tokens.drive }

export async function enableBackgroundDrive() {
  const account = signedInEmail()
  if (Capacitor.isNativePlatform() && account) await NativeGoogle.enableBackgroundDrive({ account })
}

export async function cachedBackgroundDriveFile(id: string, modified: string) {
  const account = signedInEmail()
  if (!Capacitor.isNativePlatform() || !account) return
  return (await NativeGoogle.readBackgroundDriveFile({ account, id, modified })).body
}
