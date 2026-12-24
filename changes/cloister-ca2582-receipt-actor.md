### 2026-12 — A gateway's receipts name the actor it publishes

- A receipt names the actor the gateway's discovery index does, by the
  fingerprint `[gateway.actor].fingerprint` gives, or `INTERLACE_ACTOR_FP`
  where the declaration gives none, whichever key signs it. A peer that takes
  the actor, its epoch and that epoch's key from what the gateway publishes
  verifies each receipt the gateway signs with its own key. A gateway that
  names no actor publishes none, and its receipts name the key that signs them
  by its SHA-256, as before
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24;
  [RECEIPTS.md](interlace-spec/0.2.0-draft/RECEIPTS.md) §2.1).
- **`RECEIPT_ACTOR_FP` is retired.** Give the fingerprint as
  `INTERLACE_ACTOR_FP`: `sha256:` and the same 64 digits, in lowercase.
  `cloister cluster generate` refuses an env row of the old name, and on
  Cloudflare the gateway does not read one.
- **If a gateway names an actor and signs with `RECEIPT_SIGNING_KEY`, its
  receipts now name that actor**, where they named the key. A peer that pinned
  the key's SHA-256 pins the actor's fingerprint.
- **A gateway bound to notme's receipt signer (`NOTME_RECEIPTS`) publishes
  notme's fingerprint, or none.** While it publishes another, its answers go
  out without a receipt, and the log names both fingerprints.
- The harness shim reads `HARNESS_SHIM_RECEIPT_ACTOR_FP` as the gateway
  publishes it, `sha256:` and 64 lowercase hex digits. Set it wherever the
  gateway names an actor: a shim given the key alone refuses those receipts
  ([src/harness-shim](src/harness-shim/README.md#what-it-checks);
  [ADR-0040](docs/adr/0040-harness-in-cloister.md), amended 2026-12-24).
