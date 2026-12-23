# @piyushgargog/ember-vault

The encryption core of [Ember](https://github.com/piyushgargog/Ember), written in Rust and compiled to WebAssembly. It is the same code the Ember app ships.

- XChaCha20-Poly1305 sealing with associated data, Argon2id key wrapping, BLAKE2b key derivation
- Locked-inbox sealing with **X-Wing** (X25519 + ML-KEM-768, draft-connolly-cfrg-xwing-kem-06)
- Hybrid **ML-DSA-65 + Ed25519** signatures (both halves must verify), via [libcrux](https://github.com/cryspen/libcrux)

How each piece is used, and why, is in [docs/ENCRYPTION.md](https://github.com/piyushgargog/Ember/blob/main/docs/ENCRYPTION.md).

## Install

The package is on GitHub Packages. Add this line to `.npmrc` (GitHub asks for a token with `read:packages`, even for public packages):

```
@piyushgargog:registry=https://npm.pkg.github.com
```

then `npm install @piyushgargog/ember-vault`.

## Use

```js
import init, { pq_sign_public, pq_sign, pq_verify } from '@piyushgargog/ember-vault'

await init() // in Node: await init({ module_or_path: readFileSync(new URL(import.meta.resolve('@piyushgargog/ember-vault/ember_vault_bg.wasm'))) })
const seed = crypto.getRandomValues(new Uint8Array(32))
const message = new TextEncoder().encode('hello')
const sig = pq_sign(seed, 'example', message)
pq_verify(pq_sign_public(seed), 'example', message, sig) // true
```

The exported functions and their types are in `ember_vault.d.ts`. This is an experimental project's crypto: review it before you rely on it.

Copyright (c) 2026 Piyush Garg. All rights reserved. See `LICENSE` in this package.
