# Security

Ember keeps a personal vault. This page explains what it protects against and what it cannot.

## What Ember protects

| Threat | Protection |
| --- | --- |
| Someone takes the phone or laptop | All records are encrypted at rest (XChaCha20-Poly1305). Opening the vault needs the device PIN or passkey, and Ember locks after one minute of inactivity. Android blocks screenshots and app backups. |
| Google Drive or the Google account is read | Drive holds only padded, encrypted batches. File names are random. The vault header is authenticated, so a changed header cannot add a passkey. |
| A backup file is copied | Backups hold ciphertext only. A backup is merged only after the vault key verifies its authentication tag. |
| The reminder relay or Firebase is read | Reminder payloads are sealed with the vault key. Notifications show a generic text. |
| A record is changed in transit or in storage | Each record, file and backup is authenticated. Tampered data is rejected and not merged. |
| AI leaks data | Gemma runs on the device. No record is sent to a cloud AI service. Vault and Secure Space items are never given to the model. |

Opening the vault on a new device needs the master password, the Secret Key and a passkey. If those are lost, the Recovery Code still opens the vault.

## What Ember cannot protect

- An unlocked phone in someone else's hands, or malware with control of an unlocked device.
- A master password or Recovery Code that someone else has seen. Keep the Recovery Kit on paper, at home.
- A lost Recovery Code combined with a lost master password, Secret Key or passkey. Nobody, including the developer, can recover the vault then.
- Metadata: Google can see when and how much encrypted data is synced. The relay can see when reminders are due.
- Entries you choose to sync to Google Calendar. Their titles and times are visible to Google.

## Recovery drill

Once a month, export an encrypted backup (Settings → Backup) and store it away from the phone. Before each release, a browser test restores such a backup on a fresh device that has only the Recovery Code.

## Reporting a problem

Open a private security advisory on GitHub (Security → Report a vulnerability). Please do not open a public issue for security problems.
