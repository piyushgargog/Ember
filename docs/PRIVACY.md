# Privacy and data flow

Ember has no developer servers, no ads, no analytics and no cloud AI. Everything you add is encrypted on your own device before it is stored or sent anywhere, and the keys stay on your devices.

This page lists every place your data can go, and what each place can see.

## Where data goes

| Place | When | What it holds | What it can see |
| --- | --- | --- | --- |
| Your phone or browser | Always | Your records, sealed in the device database | Everything, while unlocked |
| Your laptop, with the laptop app | If you link it | Your records, sealed in an SQLite file | Everything, while unlocked |
| `Documents/Ember` on Android | Every day | The last 7 encrypted backups | Nothing without your keys |
| Your Ember server (your Cloudflare account) | If you paired one | Sealed, padded batches with random names; hashes of device tokens and sessions; public keys; locked-inbox notes sealed to a device | Sizes and times of sync |
| Your Google Drive (hidden app folder) | If you connected Google | The same sealed batches, and dated encrypted backups | Sizes and times |
| Firebase Cloud Messaging | If you turned on phone alerts | Sealed wake-up messages for your phone | When reminders are due |
| Hugging Face | Once, when you download the AI model | Nothing of yours | Your internet address, as for any download |
| GitHub | Once a day, if the laptop app looks for updates; you can turn it off | Nothing of yours | Your internet address, as for any download |
| Google Calendar | Only for entries you choose to sync | Their titles and times | Those titles and times |
| Gmail | Only if you turn on bank email reading (own builds) | Nothing is sent or changed there | Which bank emails Ember opened |
| Gemma (the AI) | When you use Add or ask, or Ember is open | Nothing: it runs on your device | Only the records Ember shows it for one request; never the vault, Secure Space or secret items |

Nothing goes to the developer.

## What stays on the device only

- **Bank SMS.** Read on the phone, only after you turn it on. The result is a normal sealed expense. Ember keeps a hash of the SMS it came from so it can recognise it again. To know money you only moved between your own accounts, it also keeps the names your banks greet you by, sealed in Ember's settings.
- **Bank email.** Only in a build with your own Google project, and only after you turn it on. The phone asks Gmail directly, with read-only access, for emails from known bank, card and UPI senders and the senders you add. Google's permission itself covers all of Gmail, because Google offers no smaller one; Ember never asks for any other email. The email's text is read on the phone and not kept, except the one line about a payment that Ember could not understand: it waits, sealed, until Gemma or you decide. The access token stays on the phone, and your Ember server never gets this permission.
- **Voice.** Speech is turned into text on the phone, offline. On the laptop, Gemma does it; the recording is never written to a file.
- **The AI model and everything it reads.** Gemma runs through LiteRT-LM (Android and laptop) or WebGPU (browser). Its prompts and answers are never sent anywhere.
- **Your PIN and biometric unlock**, and on the laptop its password and Windows Hello.

## What the keys protect

Your master password, Secret Key and passkey together unlock the vault on a new device; the Recovery Code is the backup way in. None of them is ever sent to a server. See [SYSTEM-DESIGN.md](SYSTEM-DESIGN.md#keys) for how the keys fit together and [SECURITY.md](../SECURITY.md) for what Ember protects against and what it cannot.

## Removing your data

- **From a device:** uninstall Ember on Android, delete the site's data in the browser, or uninstall Ember on the laptop and then delete its data folder ([where it is](DESKTOP.md#where-data-is-kept)): uninstalling alone leaves the sealed vault there. Keep a backup or your Recovery Kit first if you want the data back later.
- **From your server:** delete the Worker in your Cloudflare dashboard.
- **From Google:** in Ember, Settings → Disconnect Google, or remove access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions). Ember's hidden Drive data can be deleted from Google Drive → Settings → Manage apps.

The privacy policy each Ember server shows is in `app/public/privacy.html`.
