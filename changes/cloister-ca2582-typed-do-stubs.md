### 2026-12 — Durable Object stubs typed by their classes, not by hand-written copies

- The gateway's `Env` types `TRUST_STORE` and `VAULT_STORE` by their classes
  (`DurableObjectNamespace<TrustStore>`, `<CredentialVault>`), so a stub's
  methods are the class's own. `trustStoreStub` (`src/trust-store.ts`) and
  `blobStoreStub` (`src/blob-store.ts`) are the one way to the cluster's
  singletons. Seven route files and seventeen test files each declared a copy
  of the methods they called and cast the stub to it, and nothing checked a
  copy against the class. Those copies are gone.
- The copies had drifted. `TrustStore.applyAttestation` declared neither
  `beadId` nor `origins`, which the bead-create orchestrator passes and the
  storage helper writes. Storage and the method now share one type,
  `ApplyAttestationArgs` (`src/storage/peer-attestations.ts`), with the docs
  each copy carried. A lease-middleware test also read the lease counter as
  `peer_fp`, a field the counter row does not have.
- `BLOB_STORE` stays untyped in `Env`: `BlobStore` is a feature's class, and
  the workerd driver that declares `Env` imports no feature
  (`lint/layers.mjs`). `blobStoreStub` types it once, beside the class.
- The bead-create orchestrator's `content_hash` is typed as the `Digest`
  `BlobStore.put` returns. Its BeadStore call uses the stub's own `fetch` type
  instead of a cast through `unknown`.
