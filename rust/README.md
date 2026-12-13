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

For the browser preview, install [Dioxus CLI 0.7](https://github.com/DioxusLabs/dioxus/releases) and run `dx serve --platform web` in `rust/app`. Open a synthetic vault in the existing client and serve the preview at the same test origin to exercise its IndexedDB records and registered passkey. The preview also accepts a previously enrolled browser device passphrase together with the master password. It reads the existing encrypted records, creates and edits notes in the existing format, and opens backups using the Recovery Code.

The shared UI targets Android through [Dioxus Mobile](https://dioxuslabs.com/learn/0.7/guides/platforms/mobile/). It requires a JDK, the Android SDK and NDK, and the `aarch64-linux-android` Rust target. Run `dx build --platform android --target aarch64-linux-android --no-default-features --features mobile` from `rust/app` for an ARM64 phone. Use a separate test app ID until upgrade and read access to existing local vaults have been verified.

### Test an Android vault upgrade

Install Dioxus CLI 0.7.10 and the WebAssembly binding generator described above. From `app/`, run `npm run android:rust-preview`. You can set `EMBER_DIOXUS_CLI` to the path to `dx` and `EMBER_WASM_BINDGEN` to the path to `wasm-bindgen` when the programs are outside `PATH`.

The preview starts the Rust UI at `https://localhost/rust-preview/index.html` inside Ember's existing Android host. This preserves the `tracker` IndexedDB origin and lets Rust unlock the vault with the Android Credential Manager passkey. Ember uses the saved passkey domain, with `VITE_EMBER_PASSKEY_RP_ID` as the fallback for older profiles. The preview offers **Open standard Ember** to return to the established app during evaluation.

To test an in-place upgrade on a test phone, use the same application ID, signing identity and WebView profile. Run `assembleRelease` with the existing signing configuration and install the APK over the test app. Run `npm run android` before assembling the standard app again. This rebuild restores its normal start page while keeping the on-device vault.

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

Run a single relay instance for live Drive signals and allow at least 35 seconds for held requests through the HTTPS proxy. A phone publishes a wake only after its encrypted upload reaches Drive. Browser wake responses carry a revision number, and the clients fetch encrypted records separately from Drive. The regular Drive check reconciles missed wakes and transport interruptions.

## Before production cutover

- Preserve browser origin, WebAuthn PRF enrollment, IndexedDB records, model caches and browser-local unlock. Exercise encrypted two-way Drive sync, edit conflicts, tombstones and attachment transfer against the existing client.
- Preserve Android app ID and signing identity for the production update. Verify existing app data, passkeys, biometric PIN, Firebase device pairing, exact alarms, speech and on-device Gemma. Android framework integrations still need platform bindings.
- Port the remaining record editors, search and assistant actions to the shared Rust UI. Test blank and migrated vaults on browser and Android.
- Exercise the replacement relay with a dedicated test Google account and Firebase project. Verify authorization, persisted sessions after restart, locked-device delivery and reconnect behavior before switching traffic.
