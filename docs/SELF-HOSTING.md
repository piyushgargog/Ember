# Run your own private Ember

Ember has no central server, and its makers never see your data. Your vault is encrypted on your device. To use more than one device, you run **your own Ember server**: one click in your own free Cloudflare account. It holds only sealed files and gives your passkey its home address. Nothing is shared with anyone else's setup, including the developer's.

| Option | You get | You need |
| --- | --- | --- |
| **1. Your Ember server + the apps** (recommended) | Phone app, laptop app, Ember in any browser at your own address, encrypted sync between them, passkeys on your own domain | Free Cloudflare and GitHub accounts, about 5 minutes |
| 2. Build everything yourself | Your own web build and APK, your own signing key, optionally Google Drive sync in your own Google project | Node.js, Rust, Android Studio |

## 1. Your Ember server (about 5 minutes, free)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/piyushgargog/Ember/tree/main/server)

1. Click the button above. Sign in to Cloudflare (create a free account if needed) and connect GitHub when it asks. Cloudflare copies the `server/` folder into a new repository in **your** GitHub account and deploys it to **your** Cloudflare account.
2. If Cloudflare asks for a **workers.dev subdomain**, choose one, such as your name; your address becomes `ember.<subdomain>.workers.dev`. On the setup page, for **EMBER_SETUP_CODE** make up a long phrase (12 or more characters), such as `orange-kite-river-7421`. Write it down. Leave **ANDROID_APPS** as it is.
3. Click **Deploy** and wait about two minutes. Your address appears at the end, such as `ember.yourname.workers.dev`. Open it in a browser: you should see Ember.
4. Install the Android app: download `ember-<version>.apk` from the [latest release](https://github.com/piyushgargog/Ember/releases/latest), check its SHA-256 against the release notes (from 0.1.7.1 you can also check its signature, see [Encryption → Verify a download](ENCRYPTION.md#verify-a-download)), and open it on the phone.
5. In the app, choose **Create new vault**, set a master password, then type your server address and setup code. Ember creates your passkey on your own domain.
6. Save the **Recovery Kit** (Secret Key + Recovery Code). Print it or write it down and keep it at home. Without it, nobody can open your vault if you lose the phone or forget the password, including the developer.
7. On a computer, open your address and choose **I already have a vault → From your Ember server**. Type the setup code, then unlock with your Recovery Code (or password + Secret Key + passkey). Both devices now sync through your server.
8. For the laptop app, download the setup file from the [latest release](https://github.com/piyushgargog/Ember/releases/latest) and open it (Windows and macOS warn about an unknown publisher, see [DESKTOP.md](DESKTOP.md)). Type your server address and setup code, then your Recovery Code, then choose a password for this laptop.

Optional: **Settings → Offline AI** downloads Gemma (about 2.6 GB) once, from Hugging Face; the app checks its SHA-256. **Settings → Backup → Daily backup on this phone** (on by default) keeps the last 7 encrypted backups in `Documents/Ember`.

### What your server sees

| It stores | It never gets |
| --- | --- |
| Sealed sync files (random names, padded sizes), the times they change, the device names you type, hashes of device tokens and sessions, public keys, and sealed locked-inbox notes | Your password, Secret Key, passkey, Recovery Code, vault key, or any record in readable form |
| Only if you connect Google (below): your OAuth client and its secret, Google's refresh token, each phone's push address, and which Drive file holds which sealed file | Reminder contents (they arrive already sealed) |

Cloudflare runs the server, so Cloudflare can see the same things plus IP addresses, as any host would. Someone who learns your setup code can connect a device and delete or replace sealed files; they still cannot read them, and a replaced file fails its authentication check. Ten wrong setup codes lock pairing for 15 minutes.

### Look after it

- **Lost a device:** remove it under **Settings → Sync → Connected devices**. To disconnect every device at once, change the `EMBER_SETUP_CODE` secret in Cloudflare (**Workers & Pages → ember → Settings → Variables and Secrets**), then connect your devices again with the new code.
- **Limits:** the free Cloudflare plan allows 100,000 requests a day and 5 GB of storage, far more than one person needs. Ember keeps the server at 900 MB at most.
- **Updates:** the web app version is pinned in `web.json` in your copy of the repository, with its SHA-256. To update, copy the newer `server/web.json` from this repository into yours; Cloudflare redeploys by itself.
- **Delete everything:** delete the `ember` Worker in Cloudflare and the repository in GitHub. Your devices keep their own copies.
- **Your own domain:** in Cloudflare, add a custom domain to the Worker. Passkeys are bound to the address you used when creating the vault, so pick the address before you create the vault. If you change it later, connect the phone to the new address and use **Settings → Your Ember server → Move passkey**; each computer then unlocks once with the Recovery Code and adds a new passkey in **Settings**. You can also move the vault with a backup file (below).
- **Your own APK:** add it to `ANDROID_APPS` in `wrangler.jsonc` as `your.package=AA:BB:…` (your signing certificate's SHA-256), separated from the existing entry by `;`.

### Phone alerts and Google Calendar (optional, about 15 minutes)

Without this, sync still works. Changes reach an open app in about a second, and a closed phone app catches up within 15 minutes. With it, your server wakes the phone right away, reminders set on the web ring on the phone even when Ember is closed, and tasks you mark for Calendar go to your Google Calendar. Your server also keeps a copy of its sealed files in Ember's hidden folder in your Google Drive, a second or two after every change, in the same layout Drive sync uses. If you ever lose the server, a build with your Google project can restore from Drive. The copy is visible only to Ember (Drive's `drive.appdata` access), never among your own files. Everything runs on **your own** Google project, so no one else's keys are involved.

1. In the [Firebase console](https://console.firebase.google.com/), create a project (or pick an existing one). Add an **Android app** with package name `app.ember`, then download **google-services.json**.
2. In the [Google Cloud console](https://console.cloud.google.com/), open the same project. Under **APIs & Services → Library**, turn on **Firebase Cloud Messaging API**, **Google Calendar API** and **Google Drive API**.
3. Under **Google Auth Platform** (formerly *OAuth consent screen*), choose **External** and fill in the app name and your email. Google lets you publish only after **Branding** has:
   - **Application home page:** `https://<your server address>/`
   - **Application privacy policy link:** `https://<your server address>/privacy.html` (your server serves this page)
   - **Authorized domains:** your server's domain, such as `yourname.workers.dev`

   Then open **Audience** and click **Publish app** so it says **In production**. In Testing, Google ends the connection after 7 days. Google then shows "Your app requires verification": you can ignore that for your own account, because verification is only for apps other people use.
4. Under **APIs & Services → Credentials → Create credentials → OAuth client ID**, choose **Web application**. Under **Authorized redirect URIs**, add `https://<your server address>/api/v1/google/callback`. Ember shows this exact address with a copy button. Keep the client ID and client secret.
5. In Ember, open **Settings → Sync → Your Ember server → Phone alerts and Google Calendar → Set up**. Choose the google-services.json file, paste the client ID and client secret, type your setup code, and save. The secret is stored only on your server and never shown again.
6. Click **Connect Google** and sign in. Tick every box (Calendar, phone alerts and Drive). If Google shows an error 500 right after publishing, wait five minutes and try again. Google may say the app is not verified: it is your own app, so choose **Advanced → Go to (your app)**.
7. On the phone, open the same card and tap **Turn on alerts for this phone**.

What this adds to your server: your OAuth client and its secret, which Drive file holds which server file, the refresh token Google gives after you connect, and each phone's push address. Reminders travel encrypted with a key that never leaves your devices. Google and Firebase see only that a sealed message went to your phone. To undo it, use **Disconnect Google**, or **Change setup → Remove**.

## 2. Build everything yourself

### Your own web build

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
| `VITE_EMBER_STANDALONE` | `1` for the public kind of build: sync through an Ember server, no Google sign-in in the Android app. |

Build and check:

```sh
npm test
npm run build
```

The site is now in `app/dist`. Every file in it is static. To serve it from your Ember server instead of the release build, set `EMBER_WEB_DIR` to that folder when you deploy the server (`cd server && EMBER_WEB_DIR=../app/dist npx wrangler deploy`).

### Host the web build elsewhere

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

### Google Drive sync instead of a server (optional)

Drive sync keeps encrypted batches in the hidden app folder of your Drive and lets several browsers or phones share one vault.

1. Open [Google Cloud Console](https://console.cloud.google.com) and create a project.
2. **APIs & Services → Library**: enable **Google Drive API**. Enable **Google Calendar API** only if you want Calendar sync.
3. **OAuth consent screen**: choose *External*, fill in the app name and your email. Add yourself under **Test users**, or publish the app. Ember asks for `drive.appdata` (its own hidden folder, not your files) and `userinfo.email`; Calendar sync adds `calendar`.
4. **Credentials → Create credentials → OAuth client ID → Web application.** Under *Authorized JavaScript origins*, add your Ember address, such as `https://ember.example.com`.
5. Put the client ID in `VITE_EMBER_GOOGLE_CLIENT_ID` and rebuild, or paste it in **Settings → Sync & calendar → Advanced connection settings → Web OAuth Client ID**.
6. In Ember, **Settings → Sync & calendar → Sync Drive** and sign in with your Google account.

Google's "Testing" mode limits sign-in to the test users you added and asks you to sign in again every 7 days. Publishing the consent screen removes both limits.

Drive's app folder belongs to one Google Cloud project, so devices sync only when they use the same project. The release APK syncs only through an Ember server; for Drive on the phone, build your own APK (below).

**Server sync plus Drive backup.** You can use both. Once a build with your Google project is linked to your Ember server, sync goes through the server, and Drive keeps encrypted backups instead: about 20 seconds after each change, Ember updates that day's backup (`ember-backup-YYYY-MM-DD.json` in the same hidden folder) and keeps the newest 30 days. **Settings → Google Drive backup** shows the last backup, backs up on demand, and restores any day. A restore only adds items back; it never deletes anything.

### Bank email (optional)

Many banks and cards tell about payments only by email. An Android build with your own Google project can read those emails on the phone and add the spending.

1. In your Google project, open **APIs & Services → Library** and enable **Gmail API**.
2. Under **Google Auth Platform → Data access**, add the scope `https://www.googleapis.com/auth/gmail.readonly`. Google calls it restricted and warns that the app is not verified. That is expected for your own app; do not share such a build with others.
3. On the phone, turn on **Settings → Bank email** and allow Gmail when Google asks. On Google's page, tick the box for reading your email: without it Google lets you go on, but Ember gets nothing. If your bank is missing, add its address, such as `mybank.com`, under **More senders**.

The first check reads the last 30 days and can take a few minutes, because Google allows only so many requests a minute. After that Ember looks by itself when you unlock it or come back to it, at most every ten minutes.

What Ember reads and keeps is in [PRIVACY.md](PRIVACY.md#what-stays-on-the-device-only).

### Reminder relay (optional)

Ember schedules reminders on each device, so they ring without any relay. A relay only wakes the phone for reminders and changes made on another device while Ember is closed. Two choices:

- **Google Apps Script relay**: free, runs in your Google account. Follow [`push-relay/README.md`](../push-relay/README.md).
- **Rust relay**: for your own server, from source or as a ready Docker image (`ghcr.io/piyushgargog/ember-relay`). Follow [`rust/README.md`](../rust/README.md#relay-setup).

Then set `VITE_EMBER_PUSH_RELAY` and rebuild. A relay never receives a vault key; reminder packets are sealed with your vault key.

### Your own Android build

Sync through your Ember server works in your own APK too: add your package and certificate to `ANDROID_APPS` on the server. For Google Drive or background reminders instead, you also need your own Google project, as below.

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
   npm run build-pq-android   # needs the Android NDK and: cargo install cargo-ndk
   npm run android
   cd android
   ./gradlew assembleRelease -PemberKeystoreProperties=/absolute/path/to/keystore.properties
   ```

   `build-pq-android` builds the post-quantum sign-in library (`libember_pq.so`). Without it the app still works and background sync keeps using the pairing token. On Windows use `gradlew.bat`. The APK is in `app/android/app/build/outputs/apk/release/`.
5. Passkeys on Android: copy [`hosting/assetlinks.example.json`](../hosting/assetlinks.example.json) to `app/dist/.well-known/assetlinks.json` (or your hosting folder), fill in your package ID and the SHA-256 from `keytool -list -v -keystore ember-release.jks`, and deploy. Android then trusts your app for passkeys on your domain.
6. Drive on Android: in the same Google Cloud project, create an **OAuth client ID → Android** with your package ID and the SHA-1 of your signing key. Ember finds it automatically.
7. Background reminders (optional): register the app in Firebase, put `google-services.json` in `app/android/app/`, and set up a relay.

Now your phone and your web Ember share one vault through your own Drive.

## When something goes wrong

| You see | What to do |
| --- | --- |
| **That address is not an Ember server** | Check the address (no `/` at the end needed). Open it in a browser: you should see Ember. If you see a Cloudflare error, the deploy has not finished or failed; open **Workers & Pages → ember → Deployments** in Cloudflare. |
| **This server has no setup code yet** | In Cloudflare, add the secret `EMBER_SETUP_CODE` (12+ characters) to the Worker: **Settings → Variables and Secrets**. |
| **That setup code is not right** | Type it exactly as in Cloudflare. After 10 wrong tries, pairing waits 15 minutes. Forgot it? Set a new one in Cloudflare and connect your devices again. |
| **This device is not connected to this Ember server** | The device was removed, or the setup code changed. **Settings → Sync → Disconnect**, then connect again with the current code. |
| Passkey creation fails on the phone | Open `https://YOUR-ADDRESS/.well-known/assetlinks.json`: it must list `app.ember`. If you changed `ANDROID_APPS`, check the certificate. Use Google Password Manager as the passkey provider. A brand-new address can take a few minutes before Android trusts it. |
| **Your server holds a different Ember vault** | Another vault already synced there. If this device has the vault you want everywhere, choose **Publish this device's vault**; the server keeps the older vault's sealed files. |
| The web page does not open right after deploy | Cloudflare needs a few minutes to issue the HTTPS certificate for a new workers.dev subdomain. Try again shortly. |
| **Your Ember server is full** | The server keeps at most 900 MB. Delete large attachments you no longer need; old sync batches are cleaned up automatically after the next snapshot. |
| **The Gmail API is off in your Google project** | Turn it on in the project whose number the message shows. If you just did, wait five minutes. |
| **Gmail was not allowed** | Turn on Bank email again and tick the box for reading your email on Google's page. |

## Moving a vault

Passkeys and browser storage belong to one address. To move a vault to a new address or a new server:

1. On the old device: **Settings → Backup → Export encrypted backup** saves an encrypted file.
2. On the new device: **I already have a vault → From backup file**.
3. Unlock with the master password, Secret Key and a new passkey, or with the Recovery Code.

## Keep it private

- Never commit your setup code, `.dev.vars`, `.env.production.local`, `google-services.json`, signing keys, `keystore.properties`, OAuth client secrets, relay pairing codes or Recovery Kits. The repository's `.gitignore` already skips the usual ones.
- Keep the Recovery Kit on paper, at home. Keep at least one recent backup off the phone.
- Ember sends nothing to the developer. The only network calls are the ones you set up: your Ember server, your Google Drive or Calendar if you built that in, your relay, and the one-time Gemma download from Hugging Face (the app checks its SHA-256 before use). When Cloudflare deploys your server, it downloads the web app from this project's GitHub release and checks its SHA-256 from `web.json`.
- Read [SECURITY.md](../SECURITY.md) for what Ember protects against and what it cannot.
