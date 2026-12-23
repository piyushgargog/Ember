# Where Ember is, and where it is going

Last updated: 24 December 2026.

Ember has one goal: your whole everyday life in one place that only you can open, with an AI that does the work and never leaves your devices.

## What sets Ember apart today

| | How Ember does it |
| --- | --- |
| **The AI acts** | Gemma finds the record, changes it, and offers one Undo. It is not a chat window beside your notes |
| **The AI is offline** | It runs on your phone, laptop or browser. No record goes to a cloud AI, and there is no AI bill |
| **Speak the way you speak** | English, Hindi and Hinglish, typed or spoken. The app itself is in plain English |
| **More than notes** | Tasks, reminders that keep nudging, bills, spending from bank SMS and bank email, who owes whom, medicines, dates, document expiry, where things are, and a vault |
| **Your own server** | A small encrypted server in your own free Cloudflare account. The developer runs nothing and sees nothing |
| **Ready for quantum computers** | Device sign-in, the locked inbox and release files use hybrid post-quantum cryptography, checked against a second implementation |

## Where each part stands

| Part | Status |
| --- | --- |
| Android app | Released: [0.1.7.2](https://github.com/piyushgargog/Ember/releases/latest) |
| Web app and your own server | Released |
| Laptop app for Windows | Built and in testing, not released. See [DESKTOP.md](DESKTOP.md) |
| Laptop app for Linux and Mac | Both build and pass their tests. Linux has reminders, the tray icon and quick add; a `.deb` package can be built; it still needs a test on a real desktop. All of these are missing on Mac |

## What comes next, in this order

1. **Windows app, first release.** The setup file and signed updates are ready, and it has opened a real vault: every record was the same as on the phone.
2. **Linux, then Mac.** A Mac build will not be called stable before it has been tested on a real Mac.
3. **One core everywhere.** The laptop app already runs on a shared Rust core (`rust/core`): storage, sync, parser, reminders and the assistant's rules. The phone and web app will move onto it part by part, so that a new rule is written once.

## What will not change

- No cloud AI for your records, no ads, no analytics.
- The AI never sees the vault, Secure Space or secret items, and never deletes without your yes.
- Your data stays in a format you can back up, export and restore yourself.

This is a plan, not a promise: the order can change, and nothing here has a date.
