# Ember for laptops

A native app written in Rust. The first release is 0.1.7.3: a setup file for Windows, an early `.deb` for Linux and an early `.dmg` for Macs with an Apple chip, on the [releases page](https://github.com/piyushgargog/Ember/releases/latest). Windows says "unknown publisher" when you open the setup file, because it carries Ember's own release signature and not a bought Windows certificate: choose More info, then Run anyway. It is made for Windows first. On Linux it has the same parts, except that an update is downloaded and checked by Ember but installed by you; it was tested on Ubuntu 24.04 with a stand-in for the desktop, not yet on a real Linux desktop. On macOS it has no reminders, icon beside the clock, quick add or Touch ID yet: closing the window ends Ember.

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

## On Linux

- Files are in `~/.local/share/Ember`. The secrets are in the desktop's key store (Secret Service: GNOME Keyring or KWallet). It must be running and unlocked.
- Notifications work on every desktop that follows freedesktop.org. Locked, they do not say what they are about, and locking takes the open ones away.
- The icon needs a panel that shows such icons: KDE, Ubuntu and most others do, plain GNOME needs the AppIndicator extension. Without one, closing the window ends Ember.
- Quick add: in your desktop's keyboard settings, give a shortcut the command `ember --quick-add`. It works on Wayland and X11 alike, because the desktop owns the shortcut.
- Gemma runs on the processor or, with a Vulkan driver, on the graphics card. Only the processor has been tried: a short answer took about 3 seconds, the first one about 9.
- The package is a `.deb` for x86-64 (Ubuntu 24.04 or newer, Debian 13). Removing it leaves the sealed vault. An update is saved to Downloads after its signature and SHA-256 were checked, and Settings shows the command that installs it.
- "Start when you sign in" writes `~/.config/autostart/ember.desktop`.

## On a Mac

- For Macs with an Apple chip (M1 or newer), macOS 12 or newer. Open the `.dmg` and drag Ember to Applications.
- Ember has no paid Apple certificate, so macOS stops it the first time. Open System Settings, Privacy & Security, and choose Open Anyway.
- Files are in `~/Library/Application Support/Ember`, the secrets in the Keychain.
- An update is saved to Downloads after its signature and SHA-256 were checked; you replace the app yourself.
- Nobody has used it on a real Mac yet. Gemma has not been tried there.

## Setup and updates

- The setup file installs Ember for one user, in `%LOCALAPPDATA%\Programs\Ember`, without an administrator password. Uninstalling removes the program and leaves the sealed vault.
- Once a day Ember reads `SIGNATURES.json` of the latest release on GitHub. GitHub sees your internet address, as for any download; nothing about you is sent. Settings, This laptop turns it off.
- A new version is offered only if the signature fits the release key built into Ember (both ML-DSA-65 and Ed25519), its number is higher than yours, and it has a setup file for this computer. An older release is refused even when it is signed.
- It is downloaded only when you press Install. Size and SHA-256 are checked after the download and again before it starts. Ember then locks, closes, and comes back as the new version.

To build the setup file you need Node.js, [NSIS](https://nsis.sourceforge.io) and the LiteRT-LM library:

```
node desktop/installer/build.mjs --engine <folder with litert-lm.dll>
```

For the Linux package you need Node.js, `dpkg-deb` and Google's library from the PyPI package `litert-lm-api` (`liblitert-lm.so`), with its license in the same folder. Build on the oldest system it should run on:

```
node desktop/installer/build-linux.mjs --engine <folder with liblitert-lm.so and LICENSE>
```

For the Mac app you need a Mac with an Apple chip, Node.js, Xcode's command line tools and `liblitert-lm.dylib` from the same PyPI package:

```
node desktop/installer/build-mac.mjs --engine <folder with liblitert-lm.dylib and LICENSE>
```

GitHub does this for every pull request from a branch named `release-…`.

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
| `EMBER_AI_MODEL`, `EMBER_AI_LIB`, `EMBER_AI_CACHE` | Where the model, LiteRT-LM and its cache are |
| `EMBER_LOCK_AFTER` | Seconds until a closed Ember locks (debug builds) |

## Measured

On the development laptop, release build, 24 December 2026: the program is 37.5 MB, the window opens in 0.3 to 0.9 seconds (1.6 the first time), and it uses 55 to 67 MB of memory without Gemma.
