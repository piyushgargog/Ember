# Ember reminder relay

The relay sends encrypted reminder packets and Drive wake signals to a paired Android device through Firebase Cloud Messaging. It needs no vault key.

1. Enable the Firebase Cloud Messaging API for your project and register the Android app.
2. Copy `Code.gs` and `appsscript.json` into a Google Apps Script project.
3. In Apps Script project settings, set `FIREBASE_PROJECT_ID` to your project ID. Generate a private pairing code from 32 random bytes encoded as base64url without padding. Set `ACTIVATION_SHA256` to the base64url SHA-256 hash of that code, without padding.
4. Run `authorizeRelay` as the project owner and review the requested permissions. Deploy as a web app that runs as the owner and accepts requests from the client.
5. Put its `/exec` URL in `app/.env.local` as `VITE_EMBER_PUSH_RELAY`. On the phone, sync the vault to Drive and pair from **Settings → Background reminders** using your private code.

The current deployment pairs one Android device per relay. Keep the code outside source control.
