# How Ember is built

Ember is local-first: the app on your device is the source of truth. Everything else (your server, Google Drive, the reminder relay) only ever holds sealed bytes it cannot read.

```
 Phone (Android)                        Browser
 ┌──────────────────────────────┐      ┌──────────────────────────────┐
 │ SolidJS app (Capacitor)      │      │ SolidJS app (same code)      │
 │  ├─ Rust vault (WebAssembly) │      │  ├─ Rust vault (WebAssembly) │
 │  ├─ Gemma 4 via LiteRT-LM    │      │  └─ Gemma 4 via WebGPU       │
 │  └─ Kotlin: SMS, reminders,  │      └──────────────┬───────────────┘
 │     widget, passkeys, Drive  │                     │
 └──────────────┬───────────────┘                     │
                │   sealed, padded batches            │
                └───────────────┬─────────────────────┘
                                ▼
                 Your Ember server (Rust, Cloudflare Worker)
                  web app · passkey domain · encrypted sync
                  phone alerts · copy to your Google Drive
```

The laptop app (in testing) is a third client of the same server. It has no web view: the screens are drawn by GPUI, the logic is `rust/core` on top of the same Rust vault, records are sealed in SQLite, and Gemma runs in a separate process.

## Parts

| Part | Language | Where | What it does |
| --- | --- | --- | --- |
| App | TypeScript, SolidJS | `app/src` | Screens, Add or ask, parsing, reminders, money, sync |
| Vault | Rust → WebAssembly | `rust/vault` | Key wrapping (Argon2id), XChaCha20-Poly1305 for records and attachments, backups, Drive batches, Secure Space, sync version vectors, reminder planning, reading Gemma's replies, post-quantum sealing (X-Wing) and signatures (ML-DSA-65 + Ed25519) |
| Gemma agent | TypeScript | `app/src/ai` | The look-decide-act loop, the answer schema, field checks, app jobs. See [GEMMA-AGENT.md](GEMMA-AGENT.md). |
| Android glue | Kotlin | `app/android/app/src/main/java/app/yaad/plugins` | Gemma (LiteRT-LM, constrained decoding), bank SMS, exact alarms, widget, Quick Settings tile, passkeys, biometrics, background Drive and server sync (signs in through `rust/android`, JNI) |
| Server | Rust (workers-rs) | `server` | Serves the web app, the passkey domain (`assetlinks.json`), signed device sign-in, encrypted sync, locked-inbox drops, phone alerts and the Drive copy |
| Shared core | Rust | `rust/core` | Storage, unlock, sync, locked inbox, parser, reminders and the assistant's rules. Used by the laptop app today; the phone and web app will move onto it part by part |
| Laptop app (not released yet) | Rust, GPUI | `desktop` | Native app: screens, tray, notifications, quick add, Windows Hello, Gemma in its own process. See [DESKTOP.md](DESKTOP.md). |
| Release signing | Rust | `rust/release-sign` | Password-locked release key, `SIGNATURES.json`, download checks |
| Relays | Rust (Axum), Apps Script | `rust/relay`, `push-relay` | Optional: encrypted reminder pushes and Drive wake signals |

## A record's life

1. You type `rahul ko 500 udhaar diye`. The parser (or Gemma) turns it into a record.
2. The vault seals it with your vault key (XChaCha20-Poly1305) and stores it in the device database.
3. Sync packs changed records into a padded batch with a random name and sends it to your Ember server.
4. Your other devices fetch the batch, verify its tag and merge it by version vector.
5. A second or two later the server copies the same sealed bytes to your Google Drive's hidden app folder, if you connected it.
6. Android also writes a daily encrypted backup to `Documents/Ember`.

At no step does anything outside your devices hold the key.

## The AI path

1. `ask()` in `app/src/ai/assistant.ts` turns Hindi script into Roman, then gives Gemma today's facts and the records that match (never vault or secret items).
2. Gemma answers in JSON. On Android, LiteRT-LM constrains the answer to `AGENT_SCHEMA` while it writes.
3. `parseAgentTurn` reads the answer; `planChanges` checks every step against the records shown and `fields.ts`.
4. The app applies the plan with one Undo, runs jobs through `appActions.ts`, and changes settings after checking them.

## Speed and size

- The vault and Gemma's reply reading run in Rust, compiled to WebAssembly.
- Gemma runs on the phone GPU (CPU fallback). An agent answer usually takes a few seconds on E2B.
- The app loads its screens and the model only when they are needed.

## Repository map

| Path | What is there |
| --- | --- |
| `app/` | The app (web and Android) |
| `app/src/ai/` | Gemma agent, assistant, voice |
| `app/src/lib/` | Parsing, reminders, money, bank SMS |
| `app/src/sync/` | Server sync, Drive, backups, Google Calendar, reminder pushes |
| `app/src/crypto/` | The bridge to the Rust vault, passkeys |
| `rust/vault/` | The vault crate |
| `rust/core/` | The shared core: storage, sync, parser, reminders, assistant rules |
| `desktop/` | The laptop app; `desktop/ai` is its Gemma worker |
| `rust/android/` | Post-quantum signing for Android (JNI) |
| `rust/release-sign/` | Release signing tool |
| `rust/relay/` | The optional relay |
| `server/` | Your own Ember server |
| `hosting/` | Templates for hosting your own web copy |
| `docs/` | These pages |
