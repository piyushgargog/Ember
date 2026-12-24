# Ember

Ember is a private life organizer for Android, Windows, Mac, Linux and the web. The app is in English; tell it things in English, Hindi or Hinglish, typed or spoken: tasks, reminders, bills, spending, money you lent, notes, birthdays, document expiry dates, medicines and where you kept something. Everything is encrypted on your device before it is stored or synced, and the AI runs offline on your own device. It does not just answer: it finds the record, changes it, and gives you one Undo.

**Get Ember for Android, Windows, Mac or Linux:** [latest release](https://github.com/piyushgargog/Ember/releases/latest) · **Your own server (5 min, free):** [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) · **Gemma agent:** [docs/GEMMA-AGENT.md](docs/GEMMA-AGENT.md) · **Security:** [SECURITY.md](SECURITY.md) · **Where Ember is going:** [docs/ROADMAP.md](docs/ROADMAP.md) · **FAQ:** [docs/FAQ.md](docs/FAQ.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/piyushgargog/Ember/tree/main/server)

Every person runs Ember on their own: the app on the phone and the laptop, plus a small server in their own free Cloudflare account for the web app, passkeys and encrypted sync. Nothing goes through the developer.

## Where Ember stands

| | Today |
| --- | --- |
| **Android and web** | Released: version 0.1.7.3. Spending from bank messages is counted more exactly |
| **Laptop** | First release: a native app in Rust for Windows, and early ones for Linux and Mac. See [docs/DESKTOP.md](docs/DESKTOP.md) |
| **AI** | Gemma 4 acts on your records offline, on the phone, the laptop and in the browser, in English, Hindi and Hinglish |
| **Security** | End-to-end encrypted, your own server, post-quantum sign-in, inbox and release signatures |
| **Next** | Linux and Mac brought up to the Windows app, then one shared Rust core under every version. See [docs/ROADMAP.md](docs/ROADMAP.md) |

## What it does

**Add or ask.** Type or say one line and Ember turns it into the right record:

| You say | Ember adds |
| --- | --- |
| `call mom tomorrow at 6 pm`, or `kal shaam 6 baje mummy ko call karna` | Task, reminder tomorrow 6 pm |
| `remind me to drink water every 30 mins from 8am to 11pm` | Reminder every 30 minutes, 8 am–11 pm, until you stop it |
| `netflix bill 199 every month on 5th` | Monthly bill with a reminder |
| `250 lunch pe kharch hue` | Expense ₹250, Food |
| `lent Rahul 500`, or `rahul ko 500 udhaar diye` | Rahul owes you ₹500, with a reminder in a week |
| `my passport expires on 12 march 2030` | Expiry date with a reminder before it |
| `subah shaam BP ki goli lena` | Medicine at 9 am and 6 pm |

New things are saved at once and the card offers **Undo** and **Edit**.

**Gemma runs the app for you, offline.** Ember carries an on-device AI agent: Gemma 4 reads your records, decides what to do, and does it at once, with one **Undo**. It works in Hinglish, English and Hindi (देवनागरी too), and nothing leaves your device:

- `mark gym done`, or `gym wala task done kar do` → finds the task and marks it done.
- `is hafte ke bill dikhao aur wifi wala paid kar do` → lists the week's bills and marks Wifi paid.
- `rent ka amount 16000 kar do aur 3 din pehle yaad dilana` → changes those two fields of the Rent bill.
- `budget 20000 kar do aur sms check karke money dikhao` → changes the setting, reads bank SMS, opens Money.
- `kal 5 baje dentist aur 300 chai pe kharch` → adds both.
- `mera kitna udhaar baaki hai?` → answers from your records.
- `vitamin d ka time 9 aur raat 9 baje kar do` → medicine times 09:00 and 21:00.
- `groceries note mein eggs bhi jod do` → adds a line to that note; the old text stays.
- `रेंट का अमाउंट 16000 कर दो` → the same change, said in Hindi script.
- `rahul ko 500 nahi 700 diye the` → corrects that amount and adds nothing new.
- `bill paid kar do` with two bills due → asks which one instead of guessing.

On the phone and the laptop, the engine holds Gemma to Ember's answer format while it writes (constrained decoding), so even the small model cannot produce a broken answer. All the steps, examples and limits are in [docs/GEMMA-AGENT.md](docs/GEMMA-AGENT.md).

Gemma can change any everyday field of a task, bill, money entry, note, date, item or medicine; run Ember's jobs (read SMS, backup, Drive backup, Calendar sync, open a screen); and change a few plain settings (brief times, budget, phone backup, Auto-read SMS). It never sees Secure Space, the vault or secret items, and never touches passwords, passkeys, the server or the Google connection. Moving something to Trash always waits for your yes, and only when you said "delete" yourself.

**On its own**, while Ember is open: on the phone, Gemma reads the bank messages the parser couldn't and checks SMS-made entries against their SMS (never ones you edited). On the phone and the laptop, it marks a bill paid when your spending shows that payment, and once a day says what is overdue. Everything it did shows in one message with **Undo**.

**Every day**

- **Today**: the next reminder, the day's timeline, bills, dates, medicines, spending, and documents to renew soon.
- **Calendar**: a month view of tasks, bills, dates, medicines and expiry dates.
- **Money**: spending by category, bills, and who owes whom (**Lent & borrowed**), with part payments (`rahul ne 200 wapas kiye`).
- **Spending that adds up**: one payment counts once, however many messages tell of it. Paying your credit card bill does not count again what you spent with the card, and money moved between your own accounts is neither spent nor income.
- **Subscriptions**: a payment that repeats every month becomes a monthly bill by itself (with Undo).
- **Reminders** keep nudging until you mark them done or snooze them. Interval reminders ring once per slot.
- **Daily brief and weekly review**: plan in the morning, review at night, look back on Sunday.
- **Vault** for logins, cards and ID documents (with expiry dates), and **Secure Space** for passwords and keys behind a second passphrase.
- **Voice** works offline on Android and on the laptop, and understands Hinglish.
- **Locked inbox**: write a note on the lock screen, share text into Ember, or send a note from your laptop to your phone, all without unlocking. It is sealed at once with post-quantum crypto (X25519 + ML-KEM-768) and is added after unlock, with Undo (text shared from other apps waits as a draft).
- **On the laptop**: a native app with an icon beside the clock, quick add from any program (`Ctrl+Alt+E` on Windows), reminders, Windows Hello, and signed updates. What the early Linux and Mac apps lack is in [docs/DESKTOP.md](docs/DESKTOP.md).
- **Android extras**: home-screen widget, long-press shortcuts (Add, Voice, Search), a Quick Settings tile, **Share to Ember** from any app, and bank SMS reading (optional, on device). SMS from the common Indian banks and UPI apps become expenses with the real payee. OTPs, collect requests, failed payments and scheduled autopays are skipped, and Gemma reads the rest by itself. **Settings → Bank SMS** shows when Ember last checked and what it added. A build with your own Google project can also read payment emails from your banks and UPI apps ([setup](docs/SELF-HOSTING.md#bank-email-optional)); a payment that comes by SMS and email, or that you typed yourself, is counted once.

## Your data

The full design is written down: [how encryption works](docs/ENCRYPTION.md), [system design](docs/SYSTEM-DESIGN.md), [where your data goes](docs/PRIVACY.md).

- Records are encrypted with XChaCha20-Poly1305 using a key only your devices hold. Opening the vault on a new phone or browser needs your master password, Secret Key and passkey, or the Recovery Code; a laptop is linked with the Recovery Code.
- **Backups**: Android writes an encrypted backup to `Documents/Ember` every day and keeps 7. **Settings → Backup** exports a file anytime. Today reminds you when no backup has left the device for 30 days. With your own Google project, your Google Drive also keeps sealed copies: your Ember server copies itself there a second or two after every change, and builds with your Google project add a dated backup for each of the last 30 days.
- **Sync** goes through **your own Ember server** (one click, in your own Cloudflare account) as padded, sealed batches with random names. The server never gets a key. Connect your own Google project to the server for phone alerts (reminders ring even when Ember is closed), Google Calendar and the Drive copy. Builds you make yourself can also sync through your own Google Drive's hidden app folder instead of a server.
- **Post-quantum** (an experiment): devices sign in to your server with hybrid ML-DSA-65 + Ed25519 keys, the locked inbox uses X-Wing (X25519 + ML-KEM-768), and releases from 0.1.7.1 are signed the same way. The vault itself is symmetric with 256-bit keys, which quantum computers don't break. See [Encryption → Post-quantum](docs/ENCRYPTION.md#post-quantum).
- **AI**: Gemma 4 runs on the phone (E2B, about 2.6 GB; E4B is optional and smarter but slower), on the laptop (E2B, in its own process) or in the browser with WebGPU. No record goes to a cloud AI.
- Nothing is sent to the developer. There are no analytics.

Save your **Recovery Kit** when you create the vault. If you lose it together with your password or passkey, nobody can open the vault.

## Build from source

You need [Node.js](https://nodejs.org) and [Rust](https://rustup.rs).

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
cd app
npm ci
npm run dev      # local web app
npm test         # unit tests
npm run build    # static site in app/dist
```

Android: install Android Studio, then `npm run android` in `app` and build `app/android` with Gradle (`./gradlew assembleDebug`, or `assembleRelease -PemberKeystoreProperties=<path>` with your own key).

Laptop app: `cargo run --release` in `desktop`. See [docs/DESKTOP.md](docs/DESKTOP.md).

Hosting your own web copy, Google Drive sync, your own APK and the reminder relay are covered step by step in [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Repository

| Path | What is there |
| --- | --- |
| `app/` | SolidJS + TypeScript app (web and Android via Capacitor) |
| `app/src/ai/` | Assistant, the Gemma tool loop (`agent.ts`), voice |
| `app/src/lib/` | Parsing, reminders, money, bank SMS, backups |
| `rust/core/` | The shared core: storage, sync, parser, reminders and the assistant's rules. The laptop app runs on it |
| `desktop/` | The laptop app (Rust, GPUI) and its AI worker |
| `rust/vault/` | Encryption, vault format, backups, Drive batches, post-quantum sealing and signatures (compiled to WebAssembly; also published as the npm package `@piyushgargog/ember-vault`) |
| `rust/android/` | The same signatures for Android's background sync (JNI) |
| `rust/release-sign/` | Signs releases and checks downloads |
| `rust/relay/`, `push-relay/` | Optional reminder relays (the Rust relay is also a Docker image: `ghcr.io/piyushgargog/ember-relay`) |
| `server/` | Your own Ember server in Rust: Cloudflare Worker for the web app, passkey domain (`assetlinks.json`), encrypted sync, phone alerts and the Drive copy |
| `hosting/` | Header and hosting templates for your own web copy |
| `docs/` | [Self-hosting](docs/SELF-HOSTING.md), [Gemma agent](docs/GEMMA-AGENT.md), [encryption](docs/ENCRYPTION.md), [system design](docs/SYSTEM-DESIGN.md), [architecture](docs/ARCHITECTURE.md), [privacy and data flow](docs/PRIVACY.md), [laptop app](docs/DESKTOP.md), [roadmap](docs/ROADMAP.md), [FAQ](docs/FAQ.md), [testing](docs/TESTING.md) |

## License

Copyright (c) 2026 Piyush Garg. All rights reserved.

Ember is not open source. You can read the code, and you can install Ember and run your own server for your own personal, non-commercial use. Anything else, such as sharing changed copies or using the code in another project, needs written permission. See [LICENSE](LICENSE).

Versions up to 0.1.7.1 were published under the Apache License 2.0 and stay available under it. Third-party libraries, fonts and icons keep their own licenses.
