### 2026-12 — The lease counter has one writer

- **`TrustStore.verifyLeaseAndAdvanceChain` is the lease counter's one
  writer, and the replay ledger's** (`src/trust-store.ts`, bead
  `cloister-ee51b8`). The lease middleware has called it alone since the two
  writes became one transaction. The earlier pair, `upsertLeaseCounter` and the
  `recordSeenNonce` RPC, and the `applyLeaseCounter` helper they shared, had no
  caller in the gateway, and are gone. `computeNextLeaseStep` computes each
  step and `writeLeaseCounterRow` writes it, in the writer's transaction. The
  readers and the alarm's prune are unchanged.
- **Tests:** the counter's tests drive the writer on the TrustStore's own
  SQLite, in place of a stand-in that matched SQL text by hand. The spec
  vectors are read from
  `interlace-spec/0.1.0/test-vectors/lease-counter.json`, each continuing the
  chain the one before it left, in place of a copy of their values. A new test
  sends concurrent calls for one peer and checks that they advance one chain:
  seq 1 to N, each step folding the one before. The benches time the one RPC,
  and `docs/ARCHITECTURE.md`'s lease pipeline, the threat model's T rows and
  the two dated perf reports name the writer.
