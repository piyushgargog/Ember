# Ember reminder relay

The relay sends encrypted reminder packets and Drive wake signals to a paired Android device through Firebase Cloud Messaging. It needs no vault key.

1. Enable the Firebase Cloud Messaging API for your project and register the Android app.
2. Copy `Code.gs`, `DriveOAuth.gs` and `appsscript.json` into a Google Apps Script project.
3. In Apps Script project settings, set `FIREBASE_PROJECT_ID` to your project ID. Generate a private pairing code from 32 random bytes encoded as base64url without padding. Set `ACTIVATION_SHA256` to the base64url SHA-256 hash of that code, without padding.
4. Run `authorizeRelay` as the project owner and review the requested permissions. Deploy as a web app that runs as the owner and accepts requests from the client.
5. Put its `/exec` URL in `app/.env.local` as `VITE_EMBER_PUSH_RELAY`. On the phone, sync the vault to Drive and pair from **Settings → Background reminders** using your private code.

The current deployment pairs one Android device per relay. Keep the code outside source control.

## Optional browser Drive authorization

Use your own relay for your Google account. In the Google Cloud Web OAuth client, register the full Ember URL as an authorized redirect URI, including its trailing slash. In Apps Script project settings, save `DRIVE_OAUTH_CLIENT_ID`, `DRIVE_OAUTH_CLIENT_SECRET`, `DRIVE_OAUTH_REDIRECT_URI` and `DRIVE_OAUTH_ALLOWED_EMAIL`. Store the client secret only in Script Properties. Open Ember and select **Settings → Sync & calendar → Connect background Drive** once for each browser profile.

Your relay stores a refresh token for the Google account configured above. Its grant can access Ember's encrypted Drive app folder and the account email. Vault keys remain on each device. After a browser refresh, unlock the vault to apply encrypted updates. Google issues seven-day refresh tokens for external projects in Testing when requesting Drive access.
