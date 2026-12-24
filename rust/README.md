# Ember Rust crates

`rust/` holds the parts of Ember shared between its clients. The web and Android app in `app/` uses the vault through WebAssembly; the laptop app in `desktop/` uses the core and the vault directly.

| Crate | What it does |
| --- | --- |
| `vault` | Reads and writes Ember's encrypted vault format: key wrapping (Argon2id + XChaCha20-Poly1305), record and attachment encryption, backups, Drive batches, Secure Space entries, sync version vectors, reminder planning and parsing of Gemma's replies. |
| `core` | The shared core: SQLite storage, unlock, server sync, locked inbox, backups, the parser, reminders, the assistant's rules and the check of signed updates. The laptop app runs on it; its tests replay results recorded from the web app. |
| `vault` → `pq` | Post-quantum part of the vault: X-Wing (X25519 + ML-KEM-768) sealing for the locked inbox, and hybrid ML-DSA-65 + Ed25519 signatures for device sign-in and releases. Uses [libcrux](https://github.com/cryspen/libcrux) (formally verified). |
| `android` | `libember_pq.so`: the same signatures for Android's background sync, called from Kotlin through JNI. Built with `npm run build-pq-android` in `app/` (needs the Android NDK and `cargo install cargo-ndk`). |
| `release-sign` | `ember-release-sign`: makes the password-locked release key, signs `SIGNATURES.json` for a release, and verifies downloads. |
| `relay` | Optional self-hosted [Axum](https://github.com/tokio-rs/axum) relay for encrypted reminder pushes, background Drive authorization and live Drive wake signals. It never holds a vault key. |

## Build and test

With a recent stable Rust toolchain, from `rust/`:

```sh
cargo test --locked -p ember-vault -p ember-core -p ember-relay -p ember-release-sign
```

The app builds the WebAssembly module itself. Install the target and the pinned binding generator once:

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
```

Then use `npm ci`, `npm test` and `npm run build` in `app/`. For Android, run `npm run android`, then Gradle `assembleRelease -PemberKeystoreProperties=<absolute-path>` in `app/android`.

## Relay setup

The relay runs on loopback by default. Deploy it behind HTTPS with a persistent, private directory for its encrypted state. Configure the process with:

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

FCM uses [Google Application Default Credentials](https://firebase.google.com/docs/cloud-messaging/send/v1-api). Give the runtime identity permission to send messages to the configured Firebase project. Start the relay with `cargo run --locked -p ember-relay`. A new relay needs an initial phone pairing and Google consent.

### With Docker

Each release publishes the relay as an image, `ghcr.io/piyushgargog/ember-relay` (tags `latest` and the version, such as `0.1.7.3`). It runs as a non-root user, listens on port 8090 and keeps its encrypted state in the `/data` volume. The image holds no key or secret: pass every setting above at run time, and mount Google credentials for FCM:

```sh
docker run -d --name ember-relay -p 127.0.0.1:8090:8090 \
  -v ember-relay-data:/data \
  -v /path/to/service-account.json:/secrets/gcp.json:ro \
  -e GOOGLE_APPLICATION_CREDENTIALS=/secrets/gcp.json \
  --env-file relay.env \
  ghcr.io/piyushgargog/ember-relay:latest
```

`relay.env` holds the other variables (keep it private). Put HTTPS in front, as above. To build the image yourself, run `docker build -f relay/Dockerfile -t ember-relay .` in `rust/`.

### Vault as an npm package

Each release also publishes the vault's WebAssembly build as `@piyushgargog/ember-vault` on GitHub Packages, for anyone who wants Ember's crypto (including the post-quantum part) in their own code. See [`vault/npm/README.md`](vault/npm/README.md).

Set `VITE_EMBER_PUSH_RELAY` to the relay's exact HTTPS URL when building the client. Run a single relay instance for live Drive signals and allow at least 35 seconds for held requests through the HTTPS proxy. The regular Drive check reconciles missed wake signals. Without this relay, Ember uses the Apps Script relay in `push-relay/`, which delivers reminder pushes but no live Drive signals.
