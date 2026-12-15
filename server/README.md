# Your Ember server

This is your own Ember server. It runs as one Cloudflare Worker in **your** Cloudflare account, and nobody else's setup is involved, including the developer's. It does three things:

| It gives you | How |
| --- | --- |
| Ember in any browser at your own address | Serves the Ember web app |
| A home for your passkey | Publishes `/.well-known/assetlinks.json`, which tells Android that the Ember app may create passkeys for your address |
| Encrypted sync between your devices | Stores sealed files in a Durable Object (SQLite) |

Your devices seal every file before upload. The server never gets your password, Secret Key, passkey, Recovery Code or vault key.

## Set it up

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/piyushgargog/Ember/tree/main/server)

1. Click the button. Sign in to Cloudflare (a free account is enough) and connect GitHub when it asks. Cloudflare copies this folder into a new repository in your GitHub account and deploys it to your Cloudflare account.
2. If Cloudflare asks for a **workers.dev subdomain**, choose one, such as your name. Your address becomes `ember.<subdomain>.workers.dev`.
3. For **EMBER_SETUP_CODE**, make up a long phrase (12 or more characters), such as `orange-kite-river-7421`, and write it down. Leave **ANDROID_APPS** as it is.
4. Click **Deploy** and wait about two minutes. Open your address: you should see Ember.
5. On your phone, install the Ember app from the [latest release](https://github.com/piyushgargog/Ember/releases/latest). Choose **Create new vault**, then type your address and the setup code.

The full guide, with the web app, more devices and moving a vault, is [docs/SELF-HOSTING.md](https://github.com/piyushgargog/Ember/blob/main/docs/SELF-HOSTING.md).

## Settings

| Name | Kind | What it does |
| --- | --- | --- |
| `EMBER_SETUP_CODE` | Secret | Connects a new device. 12 or more characters. Changing it disconnects every device. |
| `ANDROID_APPS` | Variable in `wrangler.jsonc` | Apps that may create passkeys for this address: `package=SHA-256 certificate`, separated by `;`. The default is the Ember app from GitHub Releases. Add your own build here if you make one. |

To change the setup code: Cloudflare dashboard → **Workers & Pages → ember → Settings → Variables and Secrets → EMBER_SETUP_CODE → Edit**. Then connect each device again with the new code.

## What is stored

| Stored | Never stored |
| --- | --- |
| Sealed sync files (random names, sizes padded to 64 KB steps) and when they changed | Keys, passwords, passkeys, Recovery Codes, readable records |
| Each device's name and a SHA-256 hash of its token | The device tokens themselves |
| Times of wrong setup-code attempts (kept 15 minutes) | Your setup code |

Cloudflare runs the Worker, so it can see what any host sees: IP addresses, request times and sizes. Workers logs (observability) are off in `wrangler.jsonc`.

## Protections

- Every API call needs a device token. Tokens come only from pairing with the setup code.
- Ten wrong setup codes lock pairing for 15 minutes.
- Removing a device in **Settings → Sync** revokes its token at once. Changing the setup code revokes every token.
- A new upload never overwrites an existing file. Devices check the vault header's version before replacing it.
- Pages get strict headers: no framing, no referrer, HSTS, `nosniff`.
- The API accepts at most 64 MB per file and 900 MB in total.

## Update

`web.json` names the Ember web version and its SHA-256. At deploy time, `scripts/fetch-web.mjs` downloads that release from GitHub and refuses it if the SHA-256 differs. To update, copy the newer `server/web.json` (and any changed files) from [the Ember repository](https://github.com/piyushgargog/Ember/tree/main/server) into your copy. Cloudflare redeploys on each push to your repository.

To serve your own web build instead, deploy from your computer:

```sh
npm install
EMBER_WEB_DIR=../app/dist npx wrangler deploy
```

## Delete everything

Delete the `ember` Worker in the Cloudflare dashboard (this deletes its stored files), then the repository in GitHub. Your devices keep their own copies of the vault.

## Run it locally

```sh
npm install
echo "EMBER_SETUP_CODE=local-test-code-123" > .dev.vars
EMBER_WEB_DIR=../app/dist npx wrangler dev
npm test   # needs ../app/dist (cd ../app && npm run build)
```

`.dev.vars` is ignored by git. Never commit a real setup code.
