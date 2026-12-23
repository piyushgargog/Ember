# Ember for laptops

A native app written in Rust. It is not released yet. It is made for Windows first. It also builds and passes its tests on Linux, but notifications, the icon beside the clock, quick add and updates exist only on Windows so far. macOS comes after that.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| Core | `rust/core` | Storage, sync, locks, backup, the parser, reminders and the assistant's rules. The same behaviour as the phone and web app, checked against recorded results |
| App | `desktop/src` | Screens (GPUI), tray icon, notifications, quick add, Windows Hello |
| AI | `desktop/ai` | Gemma through LiteRT-LM, in a separate process (`ember --ai-worker`), so a crash of the AI or the graphics driver never takes Ember with it |

## Where data is kept

- `%LOCALAPPDATA%\Ember\vault.db`: an SQLite file. Every record in it is sealed with your vault key.
- Windows Credential Manager: the link to your server and a random part that your laptop password needs. The password alone does not open a copied file.
- `reminders.json`: times and keyed hashes for the next ten days, so reminders ring while Ember is locked. No names. `reminders-state.json` remembers what has rung.
- `laptop.json`: the switches under Settings, This laptop.

## Locks

- The first link needs your server's setup code and your Recovery Code. This does not change the vault's keys or your other devices' passkeys.
- After that: a password for this laptop, or Windows Hello. The password is asked at least every 14 days.
- Closing the window leaves Ember beside the clock. After 5 minutes it locks, and notifications that show a name are removed.

## Reminders

- They ring on the laptop and on the phone. Settings, This laptop turns them off here.
- Unlocked, a notification shows the name, with Done and In 15 minutes. Locked, it says only "Ember reminder".
- Ember must be running. "Start with Windows" starts it without a window.
- A locked laptop does not know what was marked done on the phone, so it may ring for it once more.

## What Ember does on its own

- After an unlock and the first sync, it marks a bill as paid when a payment from the last 10 days has the same amount and name. If only the amount matches, Gemma decides. You see what was marked, with Undo.
- Once a day it says what is overdue. It never deletes anything.
- Under the day on Today: Plan my day, Review today, Review my week. Gemma writes them on this laptop; without Gemma you get a plain list.

## Quick add

`Ctrl+Alt+E` opens a small line from any program. Enter saves it. While Ember is locked, the line is sealed with the laptop's own inbox key and becomes a task, note or expense at the next unlock.

## Speaking

- The microphone in Add or ask listens for up to 29 seconds. Press it again to finish.
- Gemma writes the words down on this laptop, in English or Hinglish. They land in the bar, so you can correct them before Enter.
- The microphone can need a moment to wake up. Ember says "Listening" only once sound arrives.
- The recording is kept in memory only, never in a file, and goes only to Ember's own AI process. Locking stops it.
- Without the Gemma file there is no microphone button.

## Setup and updates

- The setup file installs Ember for one user, in `%LOCALAPPDATA%\Programs\Ember`, without an administrator password. Uninstalling removes the program and leaves the sealed vault.
- Once a day Ember reads `SIGNATURES.json` of the latest release on GitHub. GitHub sees your internet address, as for any download; nothing about you is sent. Settings, This laptop turns it off.
- A new version is offered only if the signature fits the release key built into Ember (both ML-DSA-65 and Ed25519), its number is higher than yours, and it has a setup file for this computer. An older release is refused even when it is signed.
- It is downloaded only when you press Install. Size and SHA-256 are checked after the download and again before it starts. Ember then locks, closes, and comes back as the new version.

To build the setup file you need Node.js, [NSIS](https://nsis.sourceforge.io) and the LiteRT-LM library:

```
node desktop/installer/build.mjs --engine <folder with litert-lm.dll>
```

## Build and test

You need Rust and, on Windows, the Visual Studio C++ build tools.

```
cd desktop
cargo test -p ember-desktop
cargo run --release
cargo run -- --demo      # made-up records, nothing is saved
```

Core tests: `cargo test` in `rust/core`. They replay results recorded from the web app. After changing the assistant's rules in `app/src/ai`, change `rust/core/src/ai` as well and record again:

```
cd app
EMBER_WRITE_FIXTURES=1 npx vitest run --configLoader runner src/ai/agentParity.test.ts
```

For development only:

| Variable | Effect |
| --- | --- |
| `EMBER_PROFILE` | A second, separate Ember: its own folder and credentials |
| `EMBER_ALLOW_WRITE` | Without it, this version never writes to a server that is not on this computer |
| `EMBER_AI_MODEL`, `EMBER_AI_LIB`, `EMBER_AI_CACHE` | Where the model, LiteRT-LM and its cache are |
| `EMBER_LOCK_AFTER` | Seconds until a closed Ember locks (debug builds) |

## Measured

On the development laptop, release build, 24 December 2026: the program is 37.5 MB, the window opens in 0.3 to 0.9 seconds (1.6 the first time), and it uses 55 to 67 MB of memory without Gemma.
