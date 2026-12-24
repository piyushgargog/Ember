# FAQ and troubleshooting

## The AI

**Do I need the internet for the AI?**
No. Gemma runs on your phone, on your laptop, or in your browser with WebGPU. Download the model once from **Settings → Offline AI** (laptop: **Settings → Gemma**); after that it works offline.

**Which model should I use?**
Gemma 4 E2B (about 2.6 GB) is the default and runs well on most recent phones. E4B is smarter but slower and bigger.

**Gemma said it did something, but nothing changed.**
Ember shows what actually happened, not what the model said: if nothing changed, the reply says "Nothing was changed" and why. Say the record's name and the change once more, for example `rent ka amount 16000 kar do`.

**Gemma changed the wrong thing.**
Tap **Undo** on its message. Every change it makes comes back with one tap, as long as you haven't edited the record since.

**Can Gemma delete my records?**
Only when you say "delete" (or "hata do", "remove") yourself, and only after you tap **Confirm** on the card.

**Can Gemma see my passwords?**
No. The vault, Secure Space and items marked secret are never given to the model.

**Can I talk to it in Hindi?**
Yes: Hinglish, English and Hindi in Devanagari all work, typed or spoken. The app itself, its notifications and its answers are in English.

**It is slow.**
The first answer after opening Ember loads the model (a few seconds). After that, E2B usually answers in a few seconds on the phone GPU. Simple adds like `kal 5 baje dentist` use the built-in parser and are instant.

**What is "Gemma understood it differently"?**
The built-in parser answered first, then Gemma read the same words and understood something else. Tap the one you meant; until then nothing more changes.

More: [GEMMA-AGENT.md](GEMMA-AGENT.md).

## The laptop app

**Is there an app for my laptop?**
Yes, for Windows, and early ones for Linux (Ubuntu 24.04 or newer, Debian 13) and Macs with an Apple chip: see the [releases page](https://github.com/piyushgargog/Ember/releases/latest). To link it you need your own Ember server, its setup code and your Recovery Code. The Mac app has no reminders yet, so keep them on your phone. See [DESKTOP.md](DESKTOP.md).

**Windows says "unknown publisher". Is the file safe?**
Windows says that about every program without a bought certificate. Choose More info, then Run anyway. To be sure of the file, compare it with the signed `SIGNATURES.json` of the release: [ENCRYPTION.md](ENCRYPTION.md) has the command. Later updates are checked by Ember itself.

**Will it use the same data?**
Yes: the same vault, the same server and the same encryption. It keeps a sealed copy on the laptop, so it also works offline.

**How do I link it?**
Install it and open it. Type your server's address and its setup code, then your Recovery Code, then choose a password for this laptop (10 characters or more). Your phone and browser keep their own locks and passkeys.

**I forgot the laptop's password.**
On its lock screen, choose **Forgot it? Use your Recovery Code**. Nothing on your other devices changes.

**I uninstalled Ember. Is my data still on the laptop?**
Yes, sealed. Uninstalling removes the program only. [DESKTOP.md](DESKTOP.md#where-data-is-kept) says which folder to delete.

**The Mac says Ember cannot be opened.**
Ember has no paid Apple certificate. Open System Settings, Privacy & Security, and choose Open Anyway.

## Reminders

**A reminder didn't ring.**
On Android, allow Ember's notifications and exact alarms, and turn off battery optimisation for Ember (Settings → Apps → Ember → Battery → Unrestricted). For reminders while Ember is fully closed, set up phone alerts on your Ember server ([SELF-HOSTING.md](SELF-HOSTING.md)).

**It rings on the phone and on the laptop.**
On purpose. Turn it off for the laptop under **Settings → This laptop**.

**An interval reminder keeps going.**
That is on purpose: "every 30 min" rings once per slot until you stop it. Open it and tap **Done**, or change its time window.

## Bank SMS

**Spending shows ₹0, but I paid today.**
Turn on **Settings → Bank SMS** and allow SMS access. The same section shows when Ember last checked and what it added. SMS from most Indian banks and UPI apps are read; OTPs, collect requests, failed payments and autopay notices are skipped on purpose.

**An SMS made a wrong entry.**
Edit it. Ember never changes an entry you edited. Gemma also re-checks SMS entries against their SMS and fixes wrong ones on its own.

**I paid my credit card bill, but it is not in Money.**
On purpose: what you spent with the card is already there, so the bill would count it twice. If Ember does not get your card's messages, add the bill by hand.

**Money I sent to my own account is missing.**
Moving money between your own accounts is neither spending nor income. When the same amount arrives within five minutes, Ember puts both entries in Trash. Take them back out if it was something else, and they stay.

## Bank email

**Can Ember read payments that come only by email?**
Yes, on Android, in a build with your own Google project ([setup](SELF-HOSTING.md#bank-email-optional)). Turn on **Settings → Bank email**. The public APK has no Google project, so it does not show this.

**Will a payment be counted twice?**
Ember compares every SMS and email with what is already there: first the payment number (UPI, IMPS or NEFT reference), then the amount, direction, time and name. The same payment by SMS and email, or one you typed yourself, stays one entry, and your own words are kept. Two equal payments stay two. An expense you deleted does not come back.

**It joined or missed something.**
With no payment number in the message, Ember goes by amount and time, so an entry you typed for the same amount within two hours is taken as that payment. Add the other one by hand, or edit the entry: Ember does not change entries you edited.

## Sync and backup

**Is my data backed up?**
Android writes an encrypted backup to `Documents/Ember` every day and keeps the last 7. With your own server and Google connected, your Google Drive also keeps sealed copies. Once a month, export a backup from **Settings → Backup** and keep it off the phone.

**My other device doesn't show a change.**
Both devices must be paired with the same Ember server. Sync runs on its own; open Ember on the other device and give it a few seconds.

**The same record appears twice.**
It was edited on two devices while they were offline. Ember keeps both versions so nothing is lost; delete the one you don't want.

**Can I write something down while Ember is locked?**
Yes. On the unlock screen, tap **Note it now, add after unlock**; text shared into Ember while it is locked goes there too. You can also send a note from your laptop to your phone. The note is sealed at once and added after you unlock, with Undo. Text shared from another app waits in Add or ask for you to check and send.

## Vault and access

**I got a new phone.**
Install Ember, connect it to your server and open your vault with your master password, Secret Key and passkey, or with the Recovery Code from your Recovery Kit. Your data comes back from your server, Google Drive or a backup file.

**I forgot my master password.**
Use the Recovery Code on the Recovery Kit. If both are lost, nobody, including the developer, can open the vault. That is what keeps it private.

**Is Ember safe against quantum computers?**
The vault uses 256-bit symmetric keys, which quantum computers don't break. Where Ember uses public keys (signing in to your server, the locked inbox, release signatures), it uses hybrid post-quantum crypto: a classical algorithm and a lattice algorithm together. This is partly an experiment; see [Encryption → Post-quantum](ENCRYPTION.md#post-quantum).

**I moved my web copy to a new address and my passkeys stopped working.**
Passkeys belong to one web address. Open the vault with the Recovery Code on the new address and add a passkey there.

## Still stuck

Open an issue on GitHub. For anything that touches security, use a private security advisory instead (see [SECURITY.md](../SECURITY.md)).
