// Google OAuth access tokens. Web: Google Identity Services token client.
// Android: native AuthorizationClient (GoogleAuthPlugin.kt). Tokens live only in memory.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { useVault } from '../store/vault'
import { getMeta } from '../db/db'

// Client ID is not secret; kept in plain local meta so a new device can bootstrap before unlock.
// Web OAuth client (public identifier, not a secret). Android uses package name + signing SHA-1 instead.
const DEFAULT_WEB_CLIENT_ID = import.meta.env.VITE_EMBER_GOOGLE_CLIENT_ID as string | undefined
export const getClientId = async () => (await getMeta<string>('googleClientId')) || DEFAULT_WEB_CLIENT_ID

export const SCOPES = [
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/userinfo.email',
]

interface GoogleAuthPlugin {
  authorize(o: { scopes: string[]; interactive: boolean }): Promise<{ accessToken: string }>
  enableBackgroundDrive(o: { account: string }): Promise<void>
  readBackgroundDriveFile(o: { account: string; id: string; modified: string }): Promise<{ body?: string }>
}
const NativeGoogle = registerPlugin<GoogleAuthPlugin>('GoogleAuth')

let token: { value: string; exp: number; email?: string } | null = null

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

export async function getToken(interactive = true): Promise<string> {
  if (token && token.exp > Date.now() + 60000) return token.value
  const settings = useVault.getState().settings
  if (Capacitor.isNativePlatform()) {
    const r = await NativeGoogle.authorize({ scopes: SCOPES, interactive })
    await rememberToken(r.accessToken, 50 * 60)
    return r.accessToken
  }
  const clientId = await getClientId()
  if (!clientId) throw new Error('Add your Google OAuth Client ID in Settings first')
  if (!interactive) throw new Error('Google sign-in needed')
  await loadGis()
  return new Promise((resolve, reject) => {
    const client = window.google!.accounts.oauth2.initTokenClient({
      client_id: clientId, scope: SCOPES.join(' '), login_hint: settings.googleEmail,
      callback: async (r: { access_token?: string; expires_in?: number; error?: string }) => {
        if (!r.access_token) return reject(new Error(r.error || 'Google sign-in failed'))
        await rememberToken(r.access_token, r.expires_in ?? 3600)
        resolve(r.access_token)
      },
      error_callback: (e: { message?: string }) => reject(new Error(e.message || 'Google sign-in cancelled')),
    })
    client.requestAccessToken()
  })
}

async function rememberToken(value: string, expiresIn: number) {
  const current = { value, exp: Date.now() + expiresIn * 1000, email: undefined as string | undefined }
  token = current
  try {
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${value}` } })
    if (!response.ok) return
    const { email } = await response.json() as { email?: string }
    current.email = email
    const vault = useVault.getState()
    if (token === current && email && vault.status === 'unlocked' && email !== vault.settings.googleEmail) await vault.updateSettings({ googleEmail: email })
  } catch { /* account label can be fetched after the next sign-in */ }
}

export async function gfetch(url: string, init: RequestInit = {}, interactive = true): Promise<Response> {
  const t = await getToken(interactive)
  const r = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${t}` } })
  if (r.status === 401) { token = null; throw new Error('Google session expired — sync again') }
  if (!r.ok) throw new Error(`Google API ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return r
}

export const signedIn = () => !!token && token.exp > Date.now()
export const signedInEmail = () => token?.email
export const signOut = () => { token = null }

export async function enableBackgroundDrive() {
  const account = signedInEmail()
  if (Capacitor.isNativePlatform() && account) await NativeGoogle.enableBackgroundDrive({ account })
}

export async function cachedBackgroundDriveFile(id: string, modified: string) {
  const account = signedInEmail()
  if (!Capacitor.isNativePlatform() || !account) return
  return (await NativeGoogle.readBackgroundDriveFile({ account, id, modified })).body
}
