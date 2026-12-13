# Ember Rust rewrite

This checkout is the rewrite branch. The existing app remains the production client while the new client is tested against its encrypted formats and device integrations. The normal web and Android entry points in `app/` now use the shared Rust vault engine through WebAssembly for key wrapping, record and attachment encryption, backup authentication, Drive conflict handling, reminder planning and Gemma model checksums. WebAuthn, Android Credential Manager, WorkManager and Gemma's device runtimes still use their platform adapters.

## Run the current Rust code

From `rust/`, with a recent stable Rust toolchain:

```sh
cargo test --locked -p ember-vault -p ember-relay
rustup target add wasm32-unknown-unknown
cargo check --locked -p ember-app --target wasm32-unknown-unknown
```

For the compatibility client in `app/`, install the WebAssembly binding generator with `cargo install --locked wasm-bindgen-cli --version 0.2.130`. Then use `npm ci`, `npm test` and `npm run build` as usual. For an existing Android checkout with an Android SDK and locally managed signing file, run `npm run android` and Gradle `assembleRelease -PemberKeystoreProperties=<absolute-path>`. The candidate retains the existing app ID and on-device cache paths.

For the browser preview, install [Dioxus CLI 0.7](https://github.com/DioxusLabs/dioxus/releases) and run `dx serve --platform web` in `rust/app`. Open a synthetic vault in the existing client and serve the preview at the same test origin to exercise IndexedDB and the vault's registered passkey. The preview reads the original encrypted records in a read-only transaction and opens them locally after the master password and passkey check. It also opens backups using the Recovery Code.

The shared UI targets Android through [Dioxus Mobile](https://dioxuslabs.com/learn/0.7/guides/platforms/mobile/). It requires a JDK, the Android SDK and NDK, and the `aarch64-linux-android` Rust target. Run `dx build --platform android --target aarch64-linux-android --no-default-features --features mobile` from `rust/app` for an ARM64 phone. Use a separate test app ID until upgrade and read access to existing local vaults have been verified.

## Relay setup

The [Axum](https://github.com/tokio-rs/axum) relay implements the existing reminder packet and Drive authorization actions. It runs on loopback by default. Deploy behind HTTPS with a persistent, private directory for its encrypted state. Configure the process with:

| Variable | Value |
| --- | --- |
| `EMBER_RELAY_STATE` | Path to an encrypted state file in a private, writable directory |
| `EMBER_RELAY_STORAGE_KEY` | 32 independently generated random bytes, encoded as unpadded base64url |
| `EMBER_RELAY_LISTEN` | Socket address, defaults to `127.0.0.1:8090` |
| `EMBER_RELAY_ANDROID_ORIGIN` | Optional Android WebView origin, `https://localhost` |
| `EMBER_FIREBASE_PROJECT` | Firebase project ID |
| `EMBER_ACTIVATION_SHA256` | SHA-256 digest of the pairing code, encoded as unpadded base64url |
| `EMBER_DRIVE_CLIENT_ID` | Google Web OAuth client ID |
| `EMBER_DRIVE_CLIENT_SECRET` | Web OAuth secret from your host's secret store |
| `EMBER_DRIVE_REDIRECT_URI` | Registered full HTTPS Ember URL |
| `EMBER_DRIVE_ALLOWED_EMAIL` | Google account authorized for background Drive sync |

FCM uses [Google Application Default Credentials](https://firebase.google.com/docs/cloud-messaging/send/v1-api). Give the runtime identity permission to send messages to the configured Firebase project. Start the relay with `cargo run --locked -p ember-relay`. A new relay needs an initial phone pairing and Google consent. It receives encrypted reminder packets and Drive OAuth credentials and has no vault key.

Set `VITE_EMBER_PUSH_RELAY` to the exact HTTPS URL of the relay when building the client. Browser OAuth capabilities issued by the Apps Script relay remain scoped to their old storage entry. The client starts a fresh connection for an Axum URL.

## Before production cutover

- Preserve browser origin, WebAuthn PRF enrollment, IndexedDB records, model caches and browser-local unlock. Exercise encrypted two-way Drive sync, edit conflicts, tombstones and attachment transfer against the existing client.
- Preserve Android app ID and signing identity for the production update. Verify existing app data, passkeys, biometric PIN, Firebase device pairing, exact alarms, speech and on-device Gemma. Android framework integrations still need platform bindings.
- Port the remaining record editors, search and assistant actions to the shared Rust UI. Test blank and migrated vaults on browser and Android.
- Exercise the replacement relay with a dedicated test Google account and Firebase project. Verify authorization, persisted sessions after restart, locked-device delivery and reconnect behavior before switching traffic.
