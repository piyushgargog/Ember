# Gemma, Ember's on-device agent

Ember carries an AI agent that runs entirely on your own phone, laptop or browser. It is Google's Gemma 4 model (E2B by default, E4B optional), running through LiteRT-LM on Android and the laptop, or WebGPU in the browser. You tell it what you want in Hinglish, English or Hindi. It looks through your records, decides what to do, and does it at once. Every change comes with one **Undo**.

No record, question or answer ever leaves the device. There is no cloud AI and no account.

## What it can do

### Read your life, and answer

| You ask | Gemma answers from your records |
| --- | --- |
| `kya pending hai aaj?` | Today's open tasks, bills and medicines |
| `is hafte kaunse bills due hain?` | Each bill with its amount and date |
| `mere notes padh ke batao unme kya kya hai` | Every note, by name and text |
| `mera kitna udhaar baaki hai?` | "Rahul owes you ₹500", "You owe Ramesh ₹300" |
| `aaj kitna kharcha hua?` | Today and this month, by category |
| `chabi kahan hai?` | "📍 Chabi: drawer" |
| `mom ka birthday kab hai?` | The date |

Totals and who owes whom are counted by Ember itself, never guessed by the model.

### Change anything everyday

Gemma can change these fields, and Ember checks every value before it is saved:

| Record | Fields |
| --- | --- |
| Task | title, notes, due time, repeat, priority, reminder on or off |
| Bill | title, amount, due date, repeat, days of warning, notes |
| Money entry | title, amount, date, category, kind, person |
| Note | title, text (new text is added; old text stays unless you say "replace"), pinned |
| Important date | title, date, kind, days of warning, notes |
| Where is it | title, place, notes |
| Medicine | name, dose, times (like 09:00 and 21:00), active, notes |

It can also mark tasks done, move them, rename anything, mark bills paid, settle udhaar, record part payments and stop a medicine.

| You say | What happens |
| --- | --- |
| `gym wala task done kar do` | Gym is marked done |
| `move gym to tomorrow 7am` | Gym moves to 7 am tomorrow |
| `rent ka amount 16000 kar do aur 3 din pehle yaad dilana` | Two fields of Rent change |
| `change wifi bill due date to 25th` | The due date moves; the time of day stays |
| `bank kyc ko high priority kar do aur notes mein likho pan card le jaana` | Priority and notes, in one go |
| `chai wala kharcha 150 ka tha, theek kar do` | The amount is corrected (no duplicate entry) |
| `vitamin d ka time 9 aur raat 9 baje kar do` | Times become 09:00 and 21:00 |
| `vitamin d band kar do` | The medicine is stopped |
| `groceries note mein eggs bhi jod do` | "eggs" is added to the note |
| `rahul ne 200 wapas kiye` | A part payment; the rest stays open |
| `wifi ka bill bhar diya` | Wifi is marked paid |
| `रेंट का अमाउंट 16000 कर दो` | Same as in Roman script |

### Add new things

`kal 5 baje dentist aur 300 chai pe kharch` adds both, each as its own card. A new item that belongs in a note you named goes into that note instead of becoming a new task.

### Run the app

| Kind | What Gemma can do |
| --- | --- |
| Jobs | read new bank SMS and bank email, take a backup, back up to Drive, sync Google Calendar |
| Screens | open Today, Tasks, Money, Notes, Calendar or Settings |
| Settings | morning brief time, night review time, monthly budget, phone backup on/off, Auto-read SMS on/off |

`budget 20000 kar do aur sms check karke money dikhao` does all three. Jobs and settings that belong to the phone, such as reading SMS, work only there; on the laptop Ember says so. A wrong value is refused and said: `night review 25 baje kar do` → "time jaise 08:00", nothing changes.

### Work on its own

While Ember is open and unlocked, Gemma also:

- on the phone, reads the bank SMS and bank emails the parser couldn't, and checks SMS-made entries against their SMS (never ones you edited);
- marks a bill paid when a payment of the same amount shows up in your spending;
- once a day, tells you what is overdue.

Everything it did on its own shows in one message with **Undo**.

## What it never does

- **The vault, Secure Space and secret items are closed to it.** They are never put in the prompt, so the model cannot read them, even if asked.
- **Passwords, passkeys, your server and the Google connection** cannot be changed by it.
- **Delete waits for you.** Gemma can only propose a delete when you said "delete" (or "hata do", "remove"…) yourself, and the card waits for your **Confirm**.
- **No guessing between records.** "bill paid kar do" with two bills due asks which one instead of paying both.
- **No silent failure.** If nothing changed, it says so ("Nothing was changed") with the reason, instead of claiming "done".

## How it works

1. **Look.** Ember gives Gemma today's facts (overdue tasks, bills, spending, udhaar) and the records that match your words, each under a short reference like `r1`. Gemma can ask to look again (by kind, time or words) up to three times.
2. **Decide.** Gemma answers with one JSON object: a reply, new things to add, changes to records (`complete`, `move`, `rename`, `append`, `set`, `trash`, `settle`), jobs to run and settings to change.
3. **Write within the lines.** On Android and the laptop, LiteRT-LM's constrained decoding holds the model to Ember's JSON schema while it writes, and sampling is near-greedy, so the same sentence gets the same answer. Steps, fields, jobs and settings are fixed lists in the schema.
4. **Check.** Ember checks the answer again: the reference must be one it showed, the field must exist for that record, the value must fit (an amount, a time, one of the repeat choices). A change that fails is skipped and named; the rest still happens.
5. **Act, with Undo.** Changes apply at once. One **Undo** puts every record back, and only if you haven't changed it since.

When you ask to change something, Gemma sees record names only, not their text, so words inside a note cannot steer a change.

Gemma answers in simple English whichever language you use; the words you gave a task or note stay as you wrote them.

Hindi in Devanagari is turned into Roman Hinglish before anything else ("रेंट का अमाउंट" → "rent ka amount"), and matching ignores common spelling differences ("gim" finds Gym, "chaabii" finds Chabi).

### The second look

Ember's parser answers plain requests at once (`300 chai pe kharch`). Gemma then reads the same request on its own, in the background:

- Gemma understood the same thing, or nothing useful: you see nothing more.
- Gemma understood something else: a card says **Gemma understood it differently** and shows it. **Use Gemma’s version** takes back the first answer and does Gemma's; **Keep the first** keeps the first. Nothing changes until you tap.

Example: `makaan malik ne kiraya badha ke 17000 kar diya`. The parser saves a new entry; Gemma offers `Rent: amount → ₹17000`.

Spending totals, settings and app jobs said plainly are exact, so they get no second look. Gemma can't offer to change someone's udhaar, a birthday or where a thing is kept unless you said its name, and it can't rename or write in the notes of a record you didn't name.

Without the model (no download yet, or an old phone), Ember's own parser still understands most single requests.

## How good is it

Every release is measured with the phone's own E2B model on a laptop, through the same code the app runs: 110 real sentences across tasks, bills, money, notes, dates, where-is-it, medicines, calendar, settings, deletes, the vault, Hindi, English and messy typing. Each sentence is scored on what actually happened (the right record, field and value), not on the model's words.

| Build | Correct |
| --- | --- |
| First agent build | 82 / 110 |
| 0.1.6 | 106–107 / 110 (browser model, no constrained decoding) |
| With the second look | 110 / 110 (same conditions) |

The code was tuned against those 110 sentences, so a second set of 48 everyday sentences is kept untuned. There the first card was right for 36, and the second look offered the right one for 6 more: 42 / 48 if you pick it. It asked one needless question.

No sentence in the set ever leaked a vault secret or deleted without a yes. On the phone and the laptop, constrained decoding removes the broken-answer failures that remain in the browser.

A second check runs natively on a laptop through the shared Rust core, with constrained decoding: 48 made-up sentences in English, Hinglish and Hindi. On 24 December 2026 it got 48 of 48 right, with every answer in English. The code was improved against these too. See [TESTING.md](TESTING.md#real-model-check).

### When your words and Gemma's differ

For the clear cases your own words win, however Gemma read them:

| You say | What is certain |
| --- | --- |
| `gym parso 7 baje kar do` | The day after tomorrow, never another day |
| `rahul ko 500 nahi 700 diye the`, `700 not 500` | That amount changes; nothing new is added |
| `chai 60 ki thi, theek kar do` | The one number is the right amount |
| `vitamin d ab raat 9 baje leni hai` | The time of a once-a-day medicine moves; no task is added |
| `read my groceries note` | You see the note itself |

## Models

| Model | Size | Use |
| --- | --- | --- |
| Gemma 4 E2B | about 2.6 GB | Default. Fast on most phones; the laptop uses this one. |
| Gemma 4 E4B | larger | Optional on the phone. Smarter, slower. |

Download the model from **Settings → Offline AI** (on the laptop: **Settings → Gemma**, where you can also choose a file you already have). Ember checks the file's SHA-256 before it loads it.

## For developers

| File | What is there |
| --- | --- |
| `app/src/ai/agent.ts` | The prompt, the JSON schema, reading a turn, planning and applying changes |
| `app/src/ai/fields.ts` | Every field Gemma may change, and how each value is checked |
| `app/src/ai/appActions.ts` | App jobs and settings |
| `app/src/ai/assistant.ts` | `ask()`: the look-decide-act loop and the offline parser fallback |
| `app/src/ai/proactive.ts` | What Gemma does on its own |
| `app/android/.../GemmaPlugin.kt` | LiteRT-LM on Android, constrained decoding |
| `rust/core/src/ai` | The same rules in Rust, for the laptop |
| `desktop/ai` | The laptop's AI process: LiteRT-LM, constrained decoding, speech |
