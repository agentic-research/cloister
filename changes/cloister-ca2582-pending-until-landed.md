### 2026-12 — A pending attestation is retried until it lands

- The attestation of a state write whose last step failed waited in the trust
  store for five retries, about twenty minutes, and then stayed there. The
  store now tries it until it lands: every ten minutes once the first five
  have failed
  ([ADR-0012](docs/adr/0012-truststore-vs-beadstore.md), amended 2026-12-26).
  A store that starts on a row an earlier version gave up on tries it again.
- On a disclosure page `exhausted` is always `false`. `attempts` says how many
  tries have failed, and `next_retry_at` when the next one is.
- A run of the trust store's alarm, or of the blob store's, that fails sets
  the next one itself. The platform runs an alarm that keeps failing seven
  times and then no more, so the sweep of the nonce ledger, the queue's
  retries and the removal of abandoned uploads could wait for the store's next
  start, or for the next call that set its alarm.
