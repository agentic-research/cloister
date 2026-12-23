### 2026-12 — The timing rail reads each constant as the program does, and holds what each check defends

- `lint:timing` (`lint/timing-invariants.mjs`) imports cloister's constants
  from the modules that declare them, in place of matching their text and
  evaluating it with `Function()`. It parses notme's file with TypeScript's
  parser and evaluates only arithmetic on numerals
  (`lint/lib/numeric-constant.mjs`), so a checkout's code is never run.
- It holds two invariants, each derived from what a check defends: the nonce
  ledger keeps a nonce at least twice the lease's skew bound
  (`SEEN_NONCES_RETENTION_MS`, now declared beside the ledger in
  `src/storage/seen-nonces.ts`), and the gateway's maximum CA bundle age is
  notme's. The ratio of the skew bound to a certificate's lifetime, the
  refresh interval's margin under notme's maximum age and the floor under the
  retry backoff are no longer checked: none follows from what a check
  defends, and a bundle's age is now read from the bundle.
- notme's value is a record. It is held to notme's file where a notme
  checkout (`NOTME_REPO`, else the directory beside this repository) has
  history that reaches the recorded commit, read at the commit checked out
  there and never from its working tree; elsewhere that half is reported
  UNKNOWN. `lint/lib/recorded-checkout.mjs` reads a checkout so, for this
  rail and for `lint:smell-rule-kinship`.
- Threat model §6.2 and §11 row M.4.
