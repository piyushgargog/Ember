# Ember

Ember is a private life organizer for web and Android. Capture tasks, notes, expenses, bills, medicines and saved places in Hinglish or English. Records are encrypted before local storage or Google Drive sync.

## Start on the web

Install recent Node.js and Rust releases. From the repository root, set up the WebAssembly toolchain and start Ember.

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
cd app
npm ci
npm run dev
```

Open the URL printed by Vite. Create a vault with a PRF-capable passkey and save the Recovery Kit. Local capture, search and offline rules work without Google Drive or an AI model. Settings offers optional model downloads.

```sh
npm test
npm run build
```

The release site is generated in `app/dist`. Serve a deployed vault from HTTPS on a dedicated origin. Keep a Recovery Kit before moving a vault to another origin because browser storage and passkeys depend on the origin or relying party.

## Everyday use

- **Today** shows the next reminder first, then the day's timeline, bills, dates, medicines and spending.
- **Add or ask** turns Hinglish or English into a task, expense, note or reminder. Ember shows a card before saving anything. Gemma runs on the device, and offline rules work without a model.
- **Share to Ember** (Android): share text or a link from any app. It opens in Add or ask for review.
- **Home-screen widget** (Android) shows when the next reminder rings, never its title.
- **Daily brief and weekly review**: plan the day, review it at night, and review the week on Sunday.

## Backups and recovery

Settings → Backup exports an encrypted file. Keep a copy off the device. On a new device, choose **I already have a vault → From backup file**, then unlock with your password, Secret Key and passkey, or with the Recovery Code. Ember reminds you on Today when no backup has left the device for 30 days. See [SECURITY.md](SECURITY.md) for what Ember protects against.

## Secure Space

Open **Vault → Secure Space** to store passwords, environment variables, and private key-value pairs. Each entry's name and value are encrypted inside the vault using a separate passphrase. Use the same passphrase on devices that share the vault. Ember's Recovery Kit restores the vault and the encrypted entries. Keep the Secure Space passphrase separately to reopen those entries.

## Build for Android

With Android Studio, Android SDK 37 and a JDK compatible with the Gradle wrapper installed, run `npm run android` from `app`. Then open `app/android` in Android Studio and run the debug app. To create a debug APK from the terminal, run `./gradlew assembleDebug` in `app/android`. On Windows use `gradlew.bat assembleDebug`.

Host Digital Asset Links for the package and signing certificate at your passkey domain. Set `VITE_EMBER_PASSKEY_RP_ID` before building, or enter the domain in Ember's setup. Use the debug SHA-256 certificate from `gradlew signingReport` for debug builds. [Android passkey setup](https://developer.android.com/identity/passkeys/architecture)

## Optional connections

| Feature | Setup |
| --- | --- |
| Google Drive and Calendar | Create your own Google Cloud project and enable the APIs you plan to use. Register the web origin and Android signing identity. Copy `app/.env.example` to `app/.env.local` and set the Web OAuth client ID. Drive stores Ember ciphertext in the app-specific folder. Calendar sends the details of entries you choose to sync to Google Calendar. |
| Android reminder push | Register the app in your Firebase project and put `google-services.json` in `app/android/app/`. Deploy [`push-relay`](push-relay/README.md) and set `VITE_EMBER_PUSH_RELAY`. |
| Offline AI | Download Gemma from Ember Settings when you want model-assisted chat. Offline rules cover quick capture and supported task edits without a model download. |

Keep signing keys, OAuth secrets, Firebase deployment files, pairing codes, Recovery Kits, and model downloads in local storage. The examples contain public configuration names only.
