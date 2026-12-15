# Encryption

Everything in Ember is encrypted on your device, with keys only your devices hold. This page describes exactly how. The code is in `rust/vault` (compiled to WebAssembly for the web and Android apps) and `app/src/crypto`.

## Primitives

| Use | Algorithm | Library |
| --- | --- | --- |
| Records, files, wrapped keys, batches | XChaCha20-Poly1305, 24-byte random nonce | RustCrypto `chacha20poly1305` |
| Password and PIN stretching | Argon2id v1.3 | RustCrypto `argon2` |
| Key derivation and domain separation | BLAKE2b-256 (keyed) | RustCrypto `blake2` |
| Backup authentication | HMAC-SHA-512, truncated to 32 bytes | RustCrypto `hmac`, `sha2` |
| Reminder pushes | AES-256-GCM, 12-byte random nonce | RustCrypto `aes-gcm` (Kotlin opens it with `AES/GCM/NoPadding`) |
| Passkeys | WebAuthn with the PRF extension | Android Credential Manager, browser WebAuthn |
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

On a device that is already set up, the PIN (or biometrics) unlocks a device-only wrap: Argon2id of the PIN mixed with a device factor. That wrap never syncs and never leaves the device.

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
| Auto-lock | after one minute of inactivity |

## Where to look in the code

| File | What is there |
| --- | --- |
| `rust/vault/src/lib.rs` | Seal and open, Argon2id, KEK, unlock, recovery, PIN |
| `rust/vault/src/space.rs` | Secure Space |
| `rust/vault/src/drive.rs` | Batches and padding |
| `rust/vault/src/backup.rs` | Backup authentication, Recovery Kit codes |
| `rust/vault/src/push.rs` | Reminder pushes |
| `app/src/crypto/core.ts` | Creating a vault, adding passkeys, the WebAssembly bridge |
| `app/src/crypto/passkey.ts` | WebAuthn PRF |
| `app/src/sync/drive.ts` | Header authentication |

See also [SECURITY.md](../SECURITY.md) (what this protects against and what it cannot) and [SYSTEM-DESIGN.md](SYSTEM-DESIGN.md).
