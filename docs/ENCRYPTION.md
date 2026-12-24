# Encryption

Everything in Ember is encrypted on your device, with keys only your devices hold. This page describes exactly how. The code is in `rust/vault` (compiled to WebAssembly for the web and Android apps, built straight into the laptop app), `rust/core` (the laptop's locks and storage) and `app/src/crypto`.

## Primitives

| Use | Algorithm | Library |
| --- | --- | --- |
| Records, files, wrapped keys, batches | XChaCha20-Poly1305, 24-byte random nonce | RustCrypto `chacha20poly1305` |
| Password and PIN stretching | Argon2id v1.3 | RustCrypto `argon2` |
| Key derivation and domain separation | BLAKE2b-256 (keyed) | RustCrypto `blake2` |
| Backup authentication | HMAC-SHA-512, truncated to 32 bytes | RustCrypto `hmac`, `sha2` |
| Reminder pushes | AES-256-GCM, 12-byte random nonce | RustCrypto `aes-gcm` (Kotlin opens it with `AES/GCM/NoPadding`) |
| Passkeys | WebAuthn with the PRF extension | Android Credential Manager, browser WebAuthn |
| Locked inbox (sealing to a device) | X-Wing hybrid KEM: X25519 + ML-KEM-768 (FIPS 203), then XChaCha20-Poly1305 | libcrux `libcrux-ml-kem`, `libcrux-curve25519`, `libcrux-sha3` (formally verified) |
| Device sign-in, release signatures | Hybrid ML-DSA-65 (FIPS 204) + Ed25519; both must verify | libcrux `libcrux-ml-dsa`, `libcrux-ed25519` |
| Randomness | The OS generator | `getrandom`, `crypto.getRandomValues` |

Key material is held in `Zeroizing` buffers in Rust and filled with zeros in TypeScript after use.

## The keys

```
 master password ── Argon2id(salt 16 B, ops 3, mem 256 MB) ─┐
 Secret Key (20 random bytes, on the Recovery Kit) ─────────┼─ BLAKE2b("tracker/kek/v1") ─▶ KEK
 passkey PRF output (32 bytes, from the authenticator) ─────┘

 KEK                                ─ XChaCha20-Poly1305, AD "dk/<credential id>" ─▶ wraps the data key
 BLAKE2b("tracker/recovery/v1", Recovery Code 32 B) ─ AD "dk/recovery" ───────────▶ wraps the data key
 Argon2id(PIN, ops 3, mem 64 MB) + device factor ─ BLAKE2b("tracker/pin/v1") ─────▶ wraps it on this device only
```

| Key | Size | Where it lives |
| --- | --- | --- |
| **Data key** | 32 bytes, random | Only in memory while unlocked; stored wrapped in the vault header |
| **Secret Key** | 20 bytes, random | On your Recovery Kit and your devices, never on a server |
| **Recovery Code** | 32 bytes, random | On your Recovery Kit only |
| **Passkey PRF** | 32 bytes | Produced by your passkey each time, never stored |
| **KEK** | 32 bytes | Derived for a moment, then wiped |

Secret Key and Recovery Code are written in Crockford Base32 (no I, L, O or U), so they are easy to copy by hand. A mistyped code fails to unlock instead of opening anything else.

### Unlocking on a new device

All three are needed: the master password, the Secret Key and a registered passkey. A password alone, or a stolen Secret Key alone, opens nothing. Each passkey has its own wrapped copy of the data key, so one passkey can be removed without touching the others.

### Recovery

The Recovery Code is the second way to the data key. It is the only thing that can open the vault when the password, Secret Key or passkeys are lost. Nobody else, including the developer, holds a copy.

### Daily unlock

On a phone or browser that is already set up, the PIN (or biometrics) unlocks a device-only wrap: Argon2id of the PIN mixed with a device factor. That wrap never syncs and never leaves the device.

### On a laptop

The laptop app is linked once with the Recovery Code, which opens the data key without changing the vault header or your other devices. After that it uses its own locks, which never leave that laptop:

```
password   Argon2id(password, salt 16 B, ops 3, mem 256 MB) + a random 32-byte part from the system's key store
           ─ AD "ember/desktop/password-lock/v1" ─▶ wraps the data key
Hello      BLAKE2b("ember/desktop/device-lock/v1", hash of a signature by the Windows Hello key)
           ─ AD "ember/desktop/device-lock/v1" ───▶ wraps the data key
```

- The random part and the link to your server are kept in the Windows Credential Manager, the Linux Secret Service or the Mac's Keychain. A copied `vault.db` cannot be guessed at on another computer.
- The laptop password needs at least 10 characters, and is asked for at least every 14 days even with Windows Hello.
- Records lie in SQLite exactly as on the phone: the same sealed bytes under the same data key.

### Secure Space

Secure Space has its own key, from a passphrase of at least 16 characters and the data key:

```
salt  = BLAKE2b("ember/secure-space/salt/v1", data key)
key   = BLAKE2b("ember/secure-space/key/v1", Argon2id(passphrase, salt, ops 3, mem 64 MB) ‖ data key)
entry = XChaCha20-Poly1305(key, AD "ember/secure-space/entry/v1/<id>")
```

So the vault being open does not open Secure Space; it needs its own passphrase every time.

## Sealing data

| What | Key | Associated data | Extra |
| --- | --- | --- | --- |
| A record | Data key | `rec/<id>` | The id binds it to its slot: a sealed record moved to another id fails to open |
| A file (photo, document) | Data key | `file/<id>` | Same |
| A sync or Drive batch | Data key | `drive/v2` | Padded to a multiple of 64 KB before sealing; random file name |
| The vault header copy on Drive | Tag from a key derived from the data key | — | A changed header (say, one that adds a passkey) is never merged |
| A backup file | HMAC-SHA-512 over the whole file, key `BLAKE2b(data key, "ember/backup/v2")` | — | Records stay sealed inside; the file is merged only if its tag verifies |
| A reminder push | `BLAKE2b(data key, "ember/reminder-push/v1")`, AES-256-GCM | `ember/reminder-push/v1` | The server and Firebase only pass it along |

Every sealed item carries its own random 24-byte nonce (12 bytes for AES-GCM), so no nonce is reused under one key. Any change to a sealed item, its nonce or its associated data makes it fail to open; Ember rejects it instead of merging it.

## What servers see

| Holder | Sees | Never sees |
| --- | --- | --- |
| Your Ember server | Sealed batches with random names, their sizes and times, device token hashes | Any key, the password, Secret Key, Recovery Code, record content |
| Your Google Drive | The same sealed batches, sealed backups, the authenticated header | Same |
| Firebase | Sealed reminder pushes | Reminder titles |
| The developer | Nothing | Everything |

## Parameters at a glance

| Setting | Value |
| --- | --- |
| Argon2id for the master password | ops 3, memory 256 MB, 1 lane, 32-byte output, 16-byte random salt |
| Argon2id for the PIN and Secure Space | ops 3, memory 64 MB |
| Accepted range when reading a vault | ops 1–6, memory 1–256 MB |
| Batch padding | 64 KB blocks |
| Laptop password | Argon2id ops 3, memory 256 MB, plus 32 random bytes from the system's key store |
| Auto-lock | phone and web: after one minute of inactivity; laptop: 5 minutes after its window is closed |

## Post-quantum

A large quantum computer would break today's public-key crypto (X25519, Ed25519, RSA), but only weaken 256-bit symmetric keys to about 128 bits, which is still far out of reach. Ember's vault is symmetric (XChaCha20-Poly1305 with 256-bit keys, Argon2id, BLAKE2b), so it needs no change. Where Ember uses public keys, it uses **hybrid** post-quantum crypto: a classical algorithm and a lattice algorithm together, so an attacker must break both.

- **Connection to your server.** Cloudflare's TLS already agrees keys with `X25519MLKEM768`, so the network leg is hybrid post-quantum. (Data is sealed before it leaves the device in any case.)
- **Locked inbox.** Each device has an X-Wing key pair (X25519 + ML-KEM-768, [draft-connolly-cfrg-xwing-kem-06](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/)). Notes written on the lock screen, text shared into Ember while locked, and notes sent from another of your devices are sealed to that key at once. Its 32-byte seed is sealed with the data key (AD `ember/inbox/key/v1`), so a drop opens only after unlock. A drop is `version ‖ X-Wing ciphertext ‖ nonce ‖ XChaCha20-Poly1305 ciphertext`, key = BLAKE2b("ember/inbox/v1", shared secret), and the associated data binds the purpose and the KEM ciphertext. Devices publish their inbox key to your server with a tag `HMAC-SHA-512/256(BLAKE2b("ember/inbox/pk-tag/v1", data key), device id ‖ key)`; other devices keep only keys whose tag checks out, so the server cannot slip in its own key.
- **Device sign-in.** Each device has a hybrid signing key from one 32-byte seed (ML-DSA-65 and Ed25519 keys derived with BLAKE2b domains). It registers the public key once with its old token, then signs `ember-login/v1 ‖ device ‖ time` for a 1-hour session. The server accepts a signature once, within two minutes of its time. The old token is retired only after the first signed sign-in succeeds, so an upgrade that fails never disconnects a device. The Android background sync signs with the same Rust code (`rust/android`, JNI).
- **Release signatures.** Every release from 0.1.7.1 has `SIGNATURES.json`: the SHA-256 and size of each file, signed with the release key (hybrid ML-DSA-65 + Ed25519). The key's seed is kept locked with Argon2id + a password on the developer's computer. Deploying a server checks this signature before anything is downloaded or built, and the laptop app checks it before it offers an update.

Signatures use the FIPS 204 context string `ember/sig/v1/<purpose>` (and the same prefix for Ed25519), so a sign-in signature can never pass as a release signature. libcrux results are checked against a second implementation (`@noble/post-quantum`): the same keys from the same seeds, and each other's ciphertexts and signatures.

### Verify a download

```
cargo run --release -p ember-release-sign -- verify --public server/release-key.pub --sigs SIGNATURES.json ember-0.1.7.3.apk ember-windows-0.1.7.3-setup.exe
```

Run it in `rust/`, with the paths of the files you downloaded.

It prints `OK` per file and refuses a changed file or a signature from any other key.

## Where to look in the code

| File | What is there |
| --- | --- |
| `rust/vault/src/lib.rs` | Seal and open, Argon2id, KEK, unlock, recovery, PIN |
| `rust/vault/src/space.rs` | Secure Space |
| `rust/vault/src/drive.rs` | Batches and padding |
| `rust/vault/src/backup.rs` | Backup authentication, Recovery Kit codes |
| `rust/vault/src/push.rs` | Reminder pushes |
| `rust/vault/src/pq.rs` | X-Wing sealing, hybrid ML-DSA-65 + Ed25519 signatures |
| `rust/core/src/locks.rs`, `desktop/src/hello.rs` | The laptop's password lock and Windows Hello |
| `rust/core/src/update.rs` | The laptop's check of a new release |
| `rust/android` | The same signatures for Android's background sync (JNI) |
| `rust/release-sign` | Release key, signing and verifying releases |
| `app/src/lib/inbox.ts`, `app/src/sync/inboxSync.ts` | Locked inbox |
| `server/scripts/verify-release.mjs` | Release check before deploy |
| `app/src/crypto/core.ts` | Creating a vault, adding passkeys, the WebAssembly bridge |
| `app/src/crypto/passkey.ts` | WebAuthn PRF |
| `app/src/sync/drive.ts` | Header authentication |

See also [SECURITY.md](../SECURITY.md) (what this protects against and what it cannot) and [SYSTEM-DESIGN.md](SYSTEM-DESIGN.md).
