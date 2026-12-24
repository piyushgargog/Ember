# Ember app

The web and Android app: SolidJS and TypeScript, packed for Android with Capacitor. Encryption comes from `rust/vault`, compiled to WebAssembly.

- Set up and build: [root README](../README.md#build-from-source)
- How the parts fit together: [ARCHITECTURE.md](../docs/ARCHITECTURE.md)
- Bank SMS and email (`src/lib/sms.ts`, `bankMail.ts`, `payments.ts`, `smsImport.ts`): [SYSTEM-DESIGN.md](../docs/SYSTEM-DESIGN.md#bank-sms)
- The Gemma agent (`src/ai`): [GEMMA-AGENT.md](../docs/GEMMA-AGENT.md)
- Tests: [TESTING.md](../docs/TESTING.md)

Every text the app shows is in English. Hindi and Hinglish belong in what the user types or says, and in the parser. After changing a rule in `src/ai` or `src/lib`, change `rust/core` as well ([DESKTOP.md](../docs/DESKTOP.md#build-and-test)).
