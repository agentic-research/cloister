### 2026-12 — The gateway publishes its actor's key as the key its fingerprint names

- The discovery index and the identity bridge read the actor in one place: its
  fingerprint, and the key the binding `[gateway.actor].pubkeyBinding` names
  holds, in base64 or base64url. Each page writes that key in its own form:
  base64 in the index, base64url in the JWKS, hex in NIP-05
  ([ADR-0007](docs/adr/0007-interlace-substrate.md), amended 2026-12-24).
- **Check `INTERLACE_MASTER_PUBKEY` before you deploy.** It holds the actor's
  master public key, the one `[gateway.actor].fingerprint` or
  `INTERLACE_ACTOR_FP` names, and never a delegated signer's, which the JWKS
  asks the signer for. While the two do not match, the index and the bridge's
  five paths answer 503, and the log names both fingerprints
  ([GETTING-STARTED](GETTING-STARTED.md), §10). Left empty, the fingerprint is
  published without it.
- `[gateway.actor].algorithm` is `"ed25519"` where a `cluster.toml` leaves it
  out, and another value is refused, as is a fingerprint of another form, when
  `cloister cluster generate` renders the declaration and when the gateway
  starts ([ADR-0031](docs/adr/0031-cloister-capnp-as-build-artifact.md), amended
  2026-12-24).
