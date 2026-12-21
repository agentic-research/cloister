### 2026-12 — Dev bootstrap writes the actor fingerprint with the runtime's functions

- `cloister dev bootstrap` writes `INTERLACE_ACTOR_FP` from the
  `INTERLACE_ROOT_PUBKEY` in `.env.local`. It derived the fingerprint itself,
  with Node's `Buffer` and a SHA-256 of its own, though
  `fingerprintFromPubkey` (`src/routes/actor-fingerprint.ts`) is exported for
  it. Node runs the gateway's TypeScript as it is, so bootstrap now imports that
  function, and reads the key with the CA bundle verifier's reader,
  `rootPublicKeyBytes` (`src/storage/bundle-canonical.ts`), which the verifier
  now calls too: a 32-byte Ed25519 key, written in base64 or base64url.
- So a key text the gateway cannot read as a root key gets no fingerprint, and
  bootstrap says why, in the reader's own words. `Buffer` skipped what it could
  not read and decoded the rest, and the length was not checked.
- `lint/test/gate-integrity.test.mjs` compared bootstrap with a third copy of
  the derivation. `cli/test/dev/bootstrap.test.mjs` compares it with the
  runtime's.
