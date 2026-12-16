# Testing

## Unit tests

From `app/`:

```sh
npm ci
npm test          # Vitest: parsing, money, reminders, sync, crypto bridge, the Gemma agent
npx tsc -b        # type check
```

From `rust/`:

```sh
cargo test --locked -p ember-vault -p ember-relay -p ember-release-sign
```

From `server/`: `npm test` (deploy checks, including release signatures).

The app tests run the real Rust vault (WebAssembly), so encryption, merge rules and Gemma's reply reading are tested through the same code the app ships.

### What the Gemma tests cover

`app/src/ai/agent.test.ts` and `assistant.test.ts` replace the model with fixed answers and check what Ember does with them:

- each step (`complete`, `move`, `rename`, `append`, `set`, `trash`, `settle`), jobs and settings;
- the clear slips a small model makes (a wrong verb, a field written as its own key, bad brackets, fenced JSON) and that they are read as meant;
- what must never happen: an unknown setting or job voids the answer, a delete without your word is skipped, secret items never reach the prompt, the same step on records you didn't name asks which one, a value that doesn't fit is refused;
- Hindi script, spelling differences and English.

### Post-quantum checks

- **Two implementations agree.** Keys made by libcrux (Rust) from fixed seeds match `@noble/post-quantum` (JavaScript) byte for byte, each opens the other's X-Wing ciphertexts, and JavaScript verifies Rust's hybrid signatures.
- **Tampering fails.** A changed bit in a sealed note, a wrong purpose, a signature with only one valid half (ML-DSA or Ed25519), a changed file or version in `SIGNATURES.json`, or a different key: each is refused.
- **Sign-in on a real server.** Against a local `wrangler dev` server: the old token works before the upgrade; a signed sign-in gives a session and retires the token; a replayed or stale signature, a broken half or another device's key is refused; a server without sign-in (old server) leaves the app on its token; locked-inbox notes go in sealed, are listed, opened and deleted; removing a device removes its sessions and notes.
- **Old and new mixed.** An old app on a new server and a new app on an old server keep syncing.

## Real-model check

Before a release, the phone's own Gemma 4 E2B model is run on a laptop (WebGPU in a headless browser) through Ember's real `ask()`, on 110 sentences across every area of the app: tasks, bills, money, notes, dates, where-is-it, medicines, calendar, settings and app jobs, deletes, the vault, Hindi, English, mixed and misspelled input, and requests that must do nothing. Each sentence is scored on what actually happened: the right record, field and value, no secret in any answer, no delete without a yes, no raw JSON shown.

| Build | Correct |
| --- | --- |
| First agent build | 82 / 110 |
| 0.1.6 | 106–107 / 110 in the browser |

On Android, constrained decoding removes the remaining broken-answer failures.

## On a phone

Each release build is installed on a real Android phone with these checks:

- the APK signer matches the release key;
- the Gemma model file is unchanged before and after the install;
- the APK contains `libember_pq.so`, and the device signs in with its post-quantum key;
- no crash after launch;
- a few harmless sentences through the assistant: a question, a throwaway note added and then deleted, a setting changed and undone.

## Recovery drill

Before each release, a browser test restores an exported backup on a fresh device that has only the Recovery Code.
