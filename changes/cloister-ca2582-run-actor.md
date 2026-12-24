### 2026-12 — A run's gateway publishes the run's authority as its actor

- **A run's gateway publishes the authority that signs the run's receipts.**
  Its discovery index (`/.well-known/interlace/index.json`) names the run's
  authority: the fingerprint and key of its master, and `ed25519`, with the
  run's one epoch, issued when the run made it and never retired, which
  `GET /interlace/ca-bundle[/<epoch>]` serves alone. The attestation
  repository and tunnel are still the declaration's. A run reads and writes
  none of the epochs TrustStore records (ADR-0042, amended 2026-12-24).
- **A run writes `DEV_CA_ISSUED_AT_MS`**, when it made its authority, in Unix
  milliseconds, with its other variables.
- **A run's gateway signs as the authority it publishes**: a run signer whose
  facts name another actor or epoch signs nothing, and the log says so.
- **A run whose variables do not name its authority publishes none.** The
  discovery index and the CA bundle answer 503, and the log names the
  setting, never its value.
- **`DEV_CA_MASTER` is read once, as 32 bytes of base64**, and refused by
  name otherwise.
- **The disclosure page's header names the key the lease gate verifies
  certificate chains under**: in dev mode the dev master.
- **The discovery index names the fingerprint that decides whether it is
  served**: the declared one, or `INTERLACE_ACTOR_FP` where the declaration
  names none.
- ADR-0042 is amended, ADR-0007 notes it, and the threat model adds row R.18
  ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md)).
