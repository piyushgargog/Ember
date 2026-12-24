# Security

Ember keeps a personal vault. This page explains what it protects against and what it cannot.

## What Ember protects

| Threat | Protection |
| --- | --- |
| Someone takes the phone or laptop | All records are encrypted at rest (XChaCha20-Poly1305). Opening the vault needs the device PIN or passkey, and the phone and web app lock after one minute of inactivity. Android blocks screenshots and app backups. |
| Someone takes a laptop with the laptop app | Records are sealed in the app's file. It opens with a laptop password plus a random part kept by the system (Windows Credential Manager, the Linux key store or the Mac's Keychain), or with Windows Hello; the password is asked at least every 14 days. Ember locks 5 minutes after its window is closed. |
| Your Ember server or Cloudflare is read | The server stores only sealed, padded files with random names. It never receives the password, Secret Key, passkey, Recovery Code or vault key. Each device signs in with its own hybrid post-quantum key (ML-DSA-65 + Ed25519) for 1-hour sessions; the server stores only public keys and token hashes, and a signature works once. Pairing needs the setup code, and 10 wrong codes (or failed sign-ins) lock it for 15 minutes. Changing the setup code disconnects every device. |
| Google Drive or the Google account is read | Drive holds only padded, encrypted batches and sealed backups, in Ember's hidden app folder (`drive.appdata`, not your files). File names are random or dated. The vault header is authenticated, so a changed header cannot add a passkey. The server's Drive copy is the same sealed bytes it already stores. |
| A future quantum computer records traffic now | The vault is symmetric with 256-bit keys. TLS to your server is `X25519MLKEM768`. The locked inbox uses X-Wing (X25519 + ML-KEM-768); sign-in and release signatures use ML-DSA-65 + Ed25519. Each is hybrid: both halves must be broken. See [Encryption → Post-quantum](docs/ENCRYPTION.md#post-quantum). |
| A changed release is deployed | Releases from 0.1.7.1 carry `SIGNATURES.json`, signed with the release key (ML-DSA-65 + Ed25519, kept password-locked). Deploying checks it before anything is downloaded. |
| Someone sends a fake bank email | Bank email is optional and only in builds with your own Google project. The sender's address must be a known one, and Gmail's own check (DMARC) must say the email is real. The worst a trick could do is a wrong expense, which you can delete; an email never reaches a prompt that can change records. |
| A changed laptop update is offered | The app checks the same `SIGNATURES.json` with the release key built into it, refuses older versions, and checks the file's SHA-256; on Windows it checks once more right before the setup file starts. The first download is yours to check: Ember has no bought Windows or Apple certificate, so the system warns, and `SIGNATURES.json` is the proof ([how](docs/ENCRYPTION.md#verify-a-download)). |
| A backup file is copied | Backups hold ciphertext only. A backup is merged only after the vault key verifies its authentication tag. |
| The reminder relay or Firebase is read | Reminder payloads are sealed with the vault key. Notifications show a generic text. |
| A record is changed in transit or in storage | Each record, file and backup is authenticated. Tampered data is rejected and not merged. |
| AI leaks data | Gemma runs on the device. No record is sent to a cloud AI service. Vault, Secure Space and secret items are never given to the model. |
| AI changes data you did not ask for | On the phone and the laptop, Gemma's answer is constrained while it is written to Ember's JSON schema: only known steps, fields, app jobs and settings can appear. Every answer is checked again in the app, and one that names an unknown setting or job is thrown away whole. Gemma can act only on records the app showed it for this request, under short references, and only on the fields listed in `app/src/ai/fields.ts`; each value is type-checked. Changes apply at once with one **Undo**, and each record must be unchanged since Gemma saw it. Settings it may change are five plain ones (brief times, budget, phone backup, Auto-read SMS); passwords, passkeys, the server and the Google connection are out of reach. Trash waits for your **Confirm**. On its own it only adds or fixes entries from bank messages (never ones you edited) and marks a bill paid from a matching payment, always with Undo. A delete needs your own word "delete". When you ask to change something, Gemma sees only record names, so text inside a record cannot steer the change. The same step on several records you did not name ("bill paid kar do" with two bills) is not done; Ember asks which one. |
| Shared text or a link adds records | In Add or ask, only what you type or speak is saved at once (with Undo). Text shared from another app is placed in the box for you to send. Text shared while Ember is locked also comes back as a draft. Notes written on the lock screen, or sent from another of your devices, are added after unlock with a message and Undo, so someone holding your locked phone, or whoever runs your server, could add a note this way. It gives them no way to read the vault. Deep links open screens but never write. Bank SMS are read only after you turn that on in Settings. |

Opening the vault on a new phone or browser needs the master password, the Secret Key and a passkey. If those are lost, the Recovery Code still opens the vault. A laptop is linked with the server's setup code and the Recovery Code.

## What Ember cannot protect

- An unlocked phone or laptop in someone else's hands, or malware with control of an unlocked device.
- A master password or Recovery Code that someone else has seen. Keep the Recovery Kit on paper, at home.
- A lost Recovery Code combined with a lost master password, Secret Key or passkey. Nobody, including the developer, can recover the vault then.
- Metadata: your server's host (Cloudflare) or Google can see when and how much encrypted data is synced, and from which IP address. The relay can see when reminders are due.
- Someone who knows your setup code can connect a device and delete or replace sealed files on your server. They still cannot read them, and Ember rejects a replaced file. Keep the code private, and keep backups.
- Entries you choose to sync to Google Calendar. Their titles and times are visible to Google.
- Your own hosting. If you run your own web copy, its security depends on your host serving the files unchanged over HTTPS. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md).

## Recovery drill

Android saves an encrypted backup to `Documents/Ember` every day and keeps the last 7. Once a month, also export one (Settings → Backup) and store it away from the phone. Before each release, a browser test restores such a backup on a fresh device that has only the Recovery Code.

## Reporting a problem

Open a private security advisory on GitHub (Security → Report a vulnerability). Please do not open a public issue for security problems.
