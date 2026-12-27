# `src/storage/` — Durable Object storage helpers

The substrate layer for cloister's Durable Objects. Each file is a
focused helper that owns one table, one canonicalization rule, or one
cross-DO contract. The files are deliberately small + composable so a
single DO (BeadStore / TrustStore / BlobStore / CredentialVault) can
import only what it needs and the test surface stays narrow.

A helper that owns a table takes the object's SQL as an argument, and no
more of the platform. Per
[ADR-0003](../../docs/adr/0003-content-addressed-bead-store.md) the
algebra is BlobStore (immutable monoid) + RefStore (linearizable
single-writer cells); per
[ADR-0012](../../docs/adr/0012-truststore-vs-beadstore.md) the trust
state lives in a hypervisor-tier singleton DO (TrustStore), separate
from per-repo BeadStore, with cross-DO writes mediated by content-
addressed handoff.

## Files by DO

### BeadStore (per-repo) + BlobStore (shared algebra)

| File | Responsibility |
|------|----------------|
| `bead-canonical.ts` | `bead/v1` canonical-bytes encoder. Byte-stable digest both BeadStore and TrustStore compute independently so attestation rows reference the same hash. |
| `bundle-canonical.ts` | CBOR canonical encoding for notme's `CABundle`, byte-equal to signet's `pkg/revocation/checker.go`, and the check that a bundle is the pinned root's: its active key is that root, which signed it (`bundleRootProblem`; ADR-0007, amended 2026-12-24). |
| `canonical.ts` | Lower-level canonical-bytes primitive: sorted-key JSON, UTF-8, no whitespace, SHA-256 digest. Used by every other canonicalizer. `algorithmOf` says which of the store's two digest algorithms names content, read by its parts. |
| `typed-cid.ts` | Falsifiability stub for the ley-line substrate hypothesis (codec + typeFingerprint + contentHash). Parallel to `Digest` in `types.ts`; promoted-or-deleted per `cloister-df79a5`. |

### TrustStore (singleton per cluster)

| File | Table / Cache | Responsibility |
|------|---------------|----------------|
| `peer-lease-counters.ts` | `peer_lease_counters` | One row per peer; hash-chained counter advanced on every authenticated request. Restores §13.2 "silence is evidence" for read-only-only peers. |
| `peer-attestations.ts` | `peer_attestations` | Per-(peer, seq) bilateral chain entry written on state-boundary mutations. Cross-DO references the BeadStore row by content hash. A row is linked to its peer's last one in the step that writes it, and the table refuses one that is not, and any change to one (ADR-0012, amended 2026-12-24). |
| `pending-attestations.ts` | `pending_attestations` | The attestation writes that failed, each held whole. The store's alarm lands each at its retry, in one transaction, and tries one that fails again after a wait that grows from 30s to 10m, until it lands (ADR-0012, amended 2026-12-24 and 2026-12-26). |
| `seen-nonces.ts` | `seen_nonces` | Anti-replay ledger: each request admitted, by the key that signed it and its nonce (ADR-0007, amended 2026-12-26). `INSERT … ON CONFLICT DO NOTHING RETURNING` for race-free fresh-vs-duplicate detection. |
| `ca-bundle-cache.ts` | per-instance cache | Periodic fetch + Ed25519-verify of notme's `CABundle` for cert epoch / pubkey verification. Fail-closed beyond TTL. |
| `accepted-ca-bundles.ts` | `accepted_ca_bundles` | The newest `CABundle` accepted from each root, named by its key's SPKI digest. The cache serves none older (ADR-0007, amended 2026-12-23). |
| `ca-bundle-source.ts` | (reader) | The one place a lease-gated route's CA bundle comes from: notme's, checked and cached, or, in dev mode, one made of a local master ([ADR-0042](../../docs/adr/0042-turnkey-harness-dev-run.md)). |
| `notme-bundle-fetcher.ts` | service-binding | Thin transport wrapper that hands `getCABundle` a `BundleFetcher` callback talking to `env.NOTME`. |
| `actor-ca-bundle.ts` | `actor_ca_bundle` | The key the gateway signs receipts with at each epoch, recorded before it signs one, and an epoch's compromise notice. The discovery index and `GET /interlace/ca-bundle` serve them ([ADR-0007](../../docs/adr/0007-interlace-substrate.md), amended 2026-12-24). |
| `seal-key.ts` | `seal_key` | The key the gateway seals with what a client is to bring back, made by the store and used in it alone (`TrustStore.seal`, `sealHolds`). Per [ADR-0015](../../docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-26. |
| `disclosure-cursor.ts` | (signing helper) | HMAC-signed pagination cursors for the disclosure endpoint. Closes threat-model §9.4's oracle. |

### OCI registry (TrustStore)

| File | Responsibility |
|------|----------------|
| `registry-tags.ts` | `registry_tags` table — `(repo, tag) → manifest digest`. Mutable pointer index sitting next to BlobStore-backed immutable content. Per `cloister-cabd57`. |
| `registry-membership.ts` | `registry_blob_membership` table — which repository holds which blob or manifest, and what each manifest was pushed as. The registry asks it before every read of either, and of each content a pushed manifest names before it takes the manifest ([ADR-0029](../../docs/adr/0029-oci-per-repo-membership-boundary.md), amended 2026-12-24 and 2026-12-25). |

### Workerd substrate (shared)

| File | Responsibility |
|------|----------------|
| `alarm.ts` | An object's one alarm, for the stores that have periodic work: set for when there is more, brought forward by a call that adds some, and set again by a run that fails, so no work is left to the platform's count of retries ([ADR-0012](../../docs/adr/0012-truststore-vs-beadstore.md), amended 2026-12-26). |
| `workerd.ts` | DO-SQLite-backed `BlobStore` + `RefStore` implementations. Single-threaded DO = consensus boundary; no locks, no Raft. Prefix-namespaced so multiple stores can coexist. A blob over 1 MiB is held as its chunks, written in one transaction, so the blob store takes the object's `storage`, not its `sql` alone. One call to the object carries at most 32 MiB, so a blob is read in parts of at most 8 MiB, from any byte of it to any other ([ADR-0003](../../docs/adr/0003-content-addressed-bead-store.md), amended 2026-12-25). |
| `blob-uploads.ts` | The registry's uploads: what has arrived of each, held apart from the blobs until its commit makes it one, in one step, its client ends it, or a day passes after its last write (ADR-0003 and ADR-0029, amended 2026-12-25). |
| `types.ts` | `Digest` (branded hex string), `BlobStore` / `RefStore` interfaces, `asDigest` / `isDigest` guards. The substrate-free algebra. |

The `CredentialVault` DO lives at [`src/vault-store.ts`](../vault-store.ts)
and uses the lifted-from-notme [`vault/`](../../vault/) library; it has
no helpers in this dir today.

## Cross-DO handoff (one canonical write path)

```mermaid
flowchart LR
    BCO["bead-create-orchestrator"]
    BLOB["BlobStore.put<br/>(workerd.ts)"]
    BEAD["BeadStore.writeBead<br/>(per-repo DO)"]
    TRUST["TrustStore.applyAttestation<br/>(singleton DO)"]
    PEND["pending-attestations<br/>(retry queue)"]
    SHOWN["the bead is shown"]

    BCO --> BLOB --> BEAD
    BEAD -->|"the attestation it is owed,<br/>by the same digest"| TRUST
    TRUST -.->|a row the chain does not take| PEND
    TRUST -->|it has the attestation| SHOWN
```

`bead-canonical.ts` produces the digest that flows through each store.
The fact that the digest is **byte-stable across DOs** is what makes
the handoff content-addressed — ADR-0003 + ADR-0012 + threat-model §6
all depend on this property. `pending-attestations.ts` is the queue of both
stores: TrustStore's, of the writes its chain did not take, and BeadStore's,
of the ones its staged beads are owed. Each store's alarm drains its own
(`alarm.ts`; ADR-0012, amended twice 2026-12-26).

## Decisions

- **Why two DOs not one** —
  [ADR-0012](../../docs/adr/0012-truststore-vs-beadstore.md). Trust
  state is per-cluster; bead state is per-repo. Same-DO would force one
  axis to follow the other.
- **Why content-addressed handoff** —
  [ADR-0003](../../docs/adr/0003-content-addressed-bead-store.md).
  Two ACID writes on two DOs can both reference the same immutable
  content without distributed transactions.
- **Why so many small files** — each is one table, or one rule every store
  reads by, and is tested by itself in `test/storage/`.
