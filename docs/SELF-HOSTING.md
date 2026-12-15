# Run your own private Ember

Ember has no server that holds your data. Your vault is encrypted on your device. Copies go only to places you choose: a backup file, your phone's Documents folder, or your own Google Drive. This guide covers three ways to use Ember, from easiest to most independent.

| Option | You get | You need |
| --- | --- | --- |
| A. Android app from Releases | Everything on the phone, offline Gemma, reminders, daily phone backups, backup files. No sync, no connection to the developer | An Android 8+ phone |
| B. Your own web Ember | Ember in any desktop browser, at your own address, with optional sync through your own Google Drive | A free static host, Node.js, Rust, optionally a Google Cloud project |
| C. Your own Android build | Option B plus a phone app that syncs with your web Ember through your Drive | Option B, Android Studio and your own signing key |

## A. Android app (no setup)

1. Download `ember-<version>.apk` from the [latest release](https://github.com/piyushgargog/Ember/releases/latest).
2. Check the file: the release notes list its SHA-256 and its signing certificate. On a computer, `sha256sum ember-<version>.apk` must print the same hash.
3. Open the APK on the phone and allow the install.
4. In Ember, choose **Create new vault**. Set a master password and create the passkey.
5. Save the **Recovery Kit** (Recovery Code + Secret Key). Print it or write it down and keep it at home. Without it, nobody can open your vault if you lose the phone or forget the password, including the developer.
6. Optional: **Settings → Offline AI** downloads Gemma (about 2.6 GB) once. After that, the assistant works with no internet.
7. **Settings → Backup → Daily backup on this phone** (on by default) writes an encrypted backup to `Documents/Ember` every day and keeps the last 7.

Nothing else is needed. Your data stays on your phone.

The release app is built **standalone**: it never signs in to the developer's Google project (no Drive sync, no Calendar) and never contacts the developer's reminder relay. Nothing about you or your vault reaches the developer. For sync between devices, run your own copy (options B and C).

**Passkey domain.** A passkey is tied to a domain name. The release app suggests the developer's domain, which only publishes a small `assetlinks.json` file that tells Android this app may use passkeys there; no vault data ever goes to it. To be fully independent, use your own domain instead: host [`hosting/assetlinks.example.json`](../hosting/assetlinks.example.json) at `https://YOUR-DOMAIN/.well-known/assetlinks.json` with package `app.ember` and the release app's signing certificate (listed in the release notes), then type `YOUR-DOMAIN` in **Passkey domain** while creating the vault. You need a domain only for creating or adding passkeys; daily unlock uses the phone PIN or fingerprint, and the Recovery Code always works without any domain.

## B. Your own web Ember

### 1. Build it

Install [Node.js](https://nodejs.org) (a current release) and [Rust](https://rustup.rs). Then:

```sh
git clone https://github.com/piyushgargog/Ember.git
cd Ember
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
cd app
npm ci
cp .env.example .env.production.local
```

Edit `app/.env.production.local`. Every value is optional:

| Setting | What to put |
| --- | --- |
| `VITE_EMBER_PASSKEY_RP_ID` | The domain Ember will live on, such as `ember.example.com`. Passkeys are bound to it. Leave it empty to type the domain during setup. |
| `VITE_EMBER_GOOGLE_CLIENT_ID` | Your Web OAuth client ID from step 3, for Drive sync and Calendar. Leave empty for local-only use. You can also paste it later in **Settings → Sync & calendar → Advanced connection settings**. |
| `VITE_EMBER_PUSH_RELAY` | Your relay's URL, only if you run one (see below). |
| `VITE_EMBER_ENABLE_SITE_MIGRATION` | Leave empty. |

Build and check:

```sh
npm test
npm run build
```

The site is now in `app/dist`. Every file in it is static. There is no server code.

### 2. Host it

Use a host that serves HTTPS and lets you set response headers. The headers stop other sites from framing Ember and keep the browser strict.

**Firebase Hosting** (free tier is enough):

```sh
npm install -g firebase-tools
firebase login
cd hosting
firebase deploy --only hosting --project YOUR-FIREBASE-PROJECT
```

[`hosting/firebase.json`](../hosting/firebase.json) already serves `app/dist` with the right headers.

**Cloudflare Pages or Netlify:** copy [`hosting/_headers`](../hosting/_headers) into `app/dist`, then upload `app/dist` (Cloudflare: `npx wrangler pages deploy app/dist`).

Avoid hosts that cannot set headers, such as plain GitHub Pages, for a vault you rely on.

Open your address, choose **Create new vault**, and save the Recovery Kit. You need a passkey that supports the PRF extension. A recent Chrome, Edge or Brave with Google Password Manager, or a hardware security key, works.

### 3. Google Drive sync (optional)

Drive sync keeps encrypted batches in the hidden app folder of your Drive and lets several browsers or phones share one vault.

1. Open [Google Cloud Console](https://console.cloud.google.com) and create a project.
2. **APIs & Services → Library**: enable **Google Drive API**. Enable **Google Calendar API** only if you want Calendar sync.
3. **OAuth consent screen**: choose *External*, fill in the app name and your email. Add yourself under **Test users**, or publish the app. Ember asks for `drive.appdata` (its own hidden folder, not your files) and `userinfo.email`; Calendar sync adds `calendar`.
4. **Credentials → Create credentials → OAuth client ID → Web application.** Under *Authorized JavaScript origins*, add your Ember address, such as `https://ember.example.com`.
5. Put the client ID in `VITE_EMBER_GOOGLE_CLIENT_ID` and rebuild, or paste it in **Settings → Sync & calendar → Advanced connection settings → Web OAuth Client ID**.
6. In Ember, **Settings → Sync & calendar → Sync Drive** and sign in with your Google account.

Google's "Testing" mode limits sign-in to the test users you added and asks you to sign in again every 7 days. Publishing the consent screen removes both limits.

Drive's app folder belongs to one Google Cloud project, so devices sync only when they use the same project. The release APK has no Drive sync; to sync your phone with your web Ember, build your own APK (option C). To move a vault once, use a backup file (below).

### Reminder relay (optional)

Ember schedules reminders on the device. A relay only wakes the phone for reminders and changes made on another device while Ember is closed. Two choices:

- **Google Apps Script relay**: free, runs in your Google account. Follow [`push-relay/README.md`](../push-relay/README.md).
- **Rust relay**: for your own server. Follow [`rust/README.md`](../rust/README.md#relay-setup).

Then set `VITE_EMBER_PUSH_RELAY` and rebuild. A relay never receives a vault key; reminder packets are sealed with your vault key.

## C. Your own Android build

Needs option B first (your domain and, for sync, your Google project).

1. Install Android Studio with the Android SDK and a JDK.
2. Change `applicationId` in `app/android/app/build.gradle` to your own, such as `com.yourname.ember`.
3. Create a signing key once and keep it off the internet:

   ```sh
   keytool -genkeypair -v -keystore ember-release.jks -keyalg RSA -keysize 4096 -validity 10000 -alias ember
   ```

   Write a `keystore.properties` file next to it with `storeFile`, `storePassword`, `keyAlias` and `keyPassword`.
4. Build:

   ```sh
   cd app
   npm run android
   cd android
   ./gradlew assembleRelease -PemberKeystoreProperties=/absolute/path/to/keystore.properties
   ```

   On Windows use `gradlew.bat`. The APK is in `app/android/app/build/outputs/apk/release/`.
5. Passkeys on Android: copy [`hosting/assetlinks.example.json`](../hosting/assetlinks.example.json) to `app/dist/.well-known/assetlinks.json` (or your hosting folder), fill in your package ID and the SHA-256 from `keytool -list -v -keystore ember-release.jks`, and deploy. Android then trusts your app for passkeys on your domain.
6. Drive on Android: in the same Google Cloud project, create an **OAuth client ID → Android** with your package ID and the SHA-1 of your signing key. Ember finds it automatically.
7. Background reminders (optional): register the app in Firebase, put `google-services.json` in `app/android/app/`, and set up a relay.

Now your phone and your web Ember share one vault through your own Drive.

## Moving a vault

Passkeys and browser storage belong to one address. To move a vault to a new address, a new phone, or between the release APK and your own web Ember:

1. On the old device: **Settings → Backup → Export encrypted backup** saves an encrypted file.
2. On the new device: **I already have a vault → From backup file**.
3. Unlock with the master password, Secret Key and a new passkey, or with the Recovery Code.

## Keep it private

- Never commit `.env.production.local`, `google-services.json`, signing keys, `keystore.properties`, OAuth client secrets, relay pairing codes or Recovery Kits. The repository's `.gitignore` already skips the usual ones.
- Keep the Recovery Kit on paper, at home. Keep at least one recent backup off the phone.
- Ember sends nothing to the developer. The only network calls are the ones you set up: your host, your Google Drive or Calendar, your relay, and the one-time Gemma download from Hugging Face (the app checks its SHA-256 before use).
- Read [SECURITY.md](../SECURITY.md) for what Ember protects against and what it cannot.
