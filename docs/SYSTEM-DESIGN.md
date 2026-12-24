# Ember system design

This page explains how Ember works inside and why it was built that way. For a shorter tour, see [ARCHITECTURE.md](ARCHITECTURE.md). For the AI, see [GEMMA-AGENT.md](GEMMA-AGENT.md).

## Goals

1. **Your data is yours.** Only your devices can read it. Servers, Google and the developer see sealed bytes.
2. **Local first.** The app works fully offline, AI included. Sync is a copy, not the source of truth.
3. **Instant.** Adding, searching and opening screens never wait for the network.
4. **Nothing to run for the developer.** Each person runs their own small server in their own free Cloudflare account.
5. **Recoverable.** A lost phone or a forgotten password must not mean lost data, as long as the Recovery Kit is kept.

What Ember chooses not to do: no shared vaults, no server-side search, no cloud AI, no analytics.

## Keys

```
 master password ──Argon2id(salt, ops, mem)──┐
 Secret Key (20 bytes, on the Recovery Kit) ─┼─ BLAKE2b("tracker/kek/v1") ─▶ KEK per passkey
 passkey PRF output (32 bytes) ──────────────┘                                 │
                                                                               ▼
                                            Data key (32 bytes) ◀── wrapped with each KEK ("dk/<credential>")
                                                 ▲                ◀── wrapped with the Recovery Code
                                                 ├── device PIN: Argon2id(PIN) + a device factor ("tracker/pin/v1")
                                                 └── laptop: Argon2id(password) + a part from the system's key store, or Windows Hello
```

- **Data key.** One random 32-byte key seals every record, file and backup with XChaCha20-Poly1305. Each item's id is bound in as associated data (for example `rec/<id>`), so a sealed item cannot be moved to another slot.
- **Unlocking on a new phone or browser** needs all three: master password, Secret Key and a registered passkey. Each passkey has its own wrapped copy of the data key, stored in the vault header.
- **Recovery Code.** A second wrapped copy opens the vault when the password, Secret Key or passkey is lost.
- **Daily unlock** uses the device PIN or biometrics on the phone and in the browser, and a laptop password or Windows Hello on the laptop. These wraps never leave the device.
- **Linking a laptop** needs the server's setup code and the Recovery Code. It adds nothing to the vault header, so it cannot disturb your other devices.
- **Secure Space** sits behind its own passphrase, inside the vault.
- Key material lives in Rust (`rust/vault`) and is wiped from memory after use.

## Records

Every item in Ember (task, bill, money entry, note, date, item, medicine, vault entry) is a record:

| Field | Meaning |
| --- | --- |
| `id` | Random, unique |
| `type` | Which kind of record |
| `updatedAt` | Last change time |
| `vv` | Version vector: one counter per device that changed it |
| `box` | The sealed content |
| `deletedAt` | Set when moved to Trash; the record syncs as a tombstone |

Records are stored sealed in the device database: IndexedDB on the phone and in the browser, SQLite on the laptop, with the same fields and the same sealed bytes. They are opened in memory only while the vault is unlocked. The phone and web app lock after one minute of inactivity, the laptop 5 minutes after its window is closed.

A device that meets a field it does not know keeps it when it writes the record back, so an older app never cuts data a newer one added.

## Sync

```
 Device A                        Your server (Durable Object)               Device B
 changed records ─seal+pad─▶ PUT /api/v1/files/<random id> ──▶ stored as-is
                                                         ◀── GET /api/v1/files (list)
                                                         ◀── GET /api/v1/files/<id> ─── open, verify, merge
```

1. **Batching.** Changed records are packed into a batch, sealed with the data key and padded to a 64 KB block, so file sizes say little about what changed.
2. **Names.** Each batch gets a random name. The server cannot tell a task from a password.
3. **Devices.** Pairing needs your setup code and gives the device a token. On its next unlock the device makes a hybrid post-quantum signing key (ML-DSA-65 + Ed25519) and signs in with it from then on:

   ```
   PUT  /api/v1/device/keys  {pk}              (with the token; key waits as "pending")
   POST /api/v1/login        {device, t, sig}  sig over "ember-login/v1 ‖ device ‖ t", |now − t| ≤ 2 min, used once
        ◀── 1-hour session; the first success activates the key and retires the token
   ```

   A sign-in that fails leaves the token working, so an upgrade can never cut a device off; an older server simply keeps tokens. The Android background sync signs the same way through `rust/android`. The server keeps only public keys and hashes of tokens and signatures. Ten wrong codes or failed sign-ins lock both for 15 minutes. Changing the setup code disconnects every device.
4. **Merge.** A device opens each new batch, checks its tag (a changed or foreign batch is rejected), and merges record by record with version vectors:
   - newer on one side → that side wins;
   - edited on two devices at once ("concurrent") → the later `updatedAt` wins on every device the same way, the vectors are merged, and the losing version is kept as a conflict copy so nothing is silently lost.
5. **Drive copy.** If you connected Google, your server copies the same sealed batches to your Drive's hidden app folder a second or two after each change. Phone builds with their own Google project also keep a dated backup for each of the last 30 days.

## Locked inbox

Something written while Ember is locked (the lock-screen box, text shared into Ember, or a note sent from another of your devices) is sealed at once to the receiving device's X-Wing key (X25519 + ML-KEM-768) and kept sealed: on the device, or on your server until that device fetches it. After unlock the device opens the drops with its seed (itself sealed with the data key) and saves your notes as records, with Undo; a drop leaves the inbox only after its record is saved. Text shared from another app is shown as a draft in Add or ask instead. Devices publish inbox keys with a tag made from the data key, so a server cannot swap in its own key. Details: [Encryption → Post-quantum](ENCRYPTION.md#post-quantum).

## Reminders

- Android schedules exact alarms on the phone, so reminders ring offline.
- With phone alerts set up, the reminder plan is sealed with the vault key and sent to your server, which wakes the phone through Firebase at the right time, even when Ember is closed. What goes through Firebase is sealed, and the notification shows a generic text.
- The laptop rings its own reminders while Ember runs beside the clock (Windows and Linux), also while it is locked: then it knows only the times, not the names.
- Interval reminders ("every 30 min, 8 am–11 pm") ring once per slot and keep going until you stop them.

## Bank SMS

With your permission, Android reads new bank SMS on the phone:

1. The parser handles the common Indian banks and UPI apps. It skips OTPs, collect requests, failed payments and scheduled autopays.
2. Gemma reads the SMS the parser could not, and checks SMS-made entries against their SMS.
3. The result is a normal expense record, sealed like any other. Ember remembers only a hash of the SMS it came from, so it can recognise it later. Nothing from an SMS leaves the phone unsealed.

### Bank email

In a build with the owner's Google project, the phone can also read payment emails (`bankMail.ts`), with the `gmail.readonly` permission:

1. Gmail is searched only for known bank, card and UPI senders, plus those the user adds. The sender must match exactly, and Gmail's own check (DMARC) must say the email is genuine.
2. The HTML is turned into plain words and cut to the sentence about the payment. That goes through the same parser, and the same Gemma, as an SMS.

### One payment, one entry

`payments.ts` decides whether a payment is already there, for SMS, email and typed entries alike. In this order:

| Check | Result |
| --- | --- |
| The same message | Same entry, even if its amount was corrected or it is in the Trash |
| The same payment number | Same entry |
| Two different payment numbers | Two entries |
| Same amount and direction, close in time, and the entry has no message of this kind yet | Same entry |
| Anything else | New entry |

SMS and email may be 30 minutes apart, or 12 hours if the name agrees. A typed entry may be 2 hours away, or on the same day if the name agrees.

A test makes thousands of random payments, each told by SMS, email, the user or several of them. With payment numbers, none is counted twice and none is lost. Without numbers, and with many equal amounts close together, under 2% are taken for one another; none is counted twice.

### What is not spending

- **A credit card bill.** The card's own payments are already there, so the bank's "thank you for your payment" adds nothing.
- **Money between your own accounts.** When money leaves to the name your banks greet you by, and the same amount arrives within five minutes, both entries go to Trash. If you take one back out, Ember leaves it alone.

## The Gemma agent

| Step | Where | Guarantee |
| --- | --- | --- |
| Gather | `assistant.ts` | Only today's facts and records that match; never vault, Secure Space or secret items |
| Decide | Gemma on the device | One JSON answer; on Android and the laptop it is constrained to `AGENT_SCHEMA` while it is written |
| Check | `agent.ts`, `fields.ts` | Refs must be ones it was shown; fields and values must fit; unknown jobs or settings void the answer |
| Ask | `agent.ts` | Delete needs your own word and your Confirm; the same step on unnamed records asks "which one?" |
| Follow your words | `assistant.ts` | The day, amount or medicine time you said wins over what Gemma wrote; correcting something never adds a new entry beside it |
| Act | `agent.ts`, `appActions.ts` | Every record is checked before anything is written; a failure halfway is rolled back; one Undo restores every record |
| Second look | `secondOpinion()` in `assistant.ts` | When the parser answered at once, Gemma reads the request in the background; if it understood something else, both are shown and nothing changes until the user picks |

When you ask to change something, Gemma sees record names only, so instructions hidden in a note's text cannot steer a change. Totals and who owes whom are computed by Ember and given to Gemma as facts.

## Failure modes

| What fails | What happens |
| --- | --- |
| No network | Everything works; sync and the Drive copy catch up later |
| Server down or deleted | Devices keep working; pair a new server and the next sync uploads everything again; Drive and phone backups remain |
| Phone lost | Open the vault on a new device with password + Secret Key + passkey, or the Recovery Code; data comes from your server, Drive or a backup file |
| Two devices edit the same record offline | One version wins the same way everywhere; the other is kept as a conflict copy |
| A batch is tampered with | Its tag fails; it is not merged |
| The AI or the graphics driver crashes on the laptop | Only its own process ends; Ember goes on and starts it again when needed |
| Gemma not downloaded or too slow | The built-in parser handles single requests; nothing is lost |
| Gemma answers in a broken format | On Android and the laptop this cannot happen (constrained decoding); in the browser Ember mends bracket slips, asks once more, and otherwise does nothing |

## Trade-offs

- **Your own server per person** means no shared infrastructure to attack and nothing for the developer to run. The cost is a one-time five-minute setup.
- **A small on-device model** keeps every word private and works offline. It is weaker than a cloud model, so Ember gives it facts instead of asking it to count, checks every value it writes, and keeps Undo on everything.
- **Padding and random names** cost a little storage and bandwidth, and hide what you store.
- **Two copies of the rules, for now.** The laptop app has the parser, reminders and assistant in Rust (`rust/core`), the phone and web app have them in TypeScript. Recorded results of thousands of sentences and random edits are replayed on both, so they cannot drift apart unnoticed. The plan is one Rust core for all ([ROADMAP.md](ROADMAP.md)).
- **A native laptop app** costs a second set of screens. In return it starts fast, needs little memory, and can ring, listen for a shortcut and update itself without a browser.
- **Rust for the vault** gives one implementation for web, Android and the laptop, and memory that is wiped after use.

## Scale

Ember is built for one person's life. Search and screens work on the records already open in memory, so they don't wait for the network. Sync sends only changed records. Your server runs in your own free Cloudflare account, which is sized for personal use.
