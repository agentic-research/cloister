---
title: "ADR-0003: Bead store as content-addressed DAG + CAS refs"
status: Accepted
date: 2026-04-29
tags: [architecture, storage, beads, content-addressing, merkle-dag, crdt, workerd, portability]
supersedes_framing: [ADR-0001 §"DoltLite WASM evaluation" work item]
---

## Context

ADR-0001 listed a research item:

> *Add DoltLite evaluation — if DoltLite WASM ships stable, replace BeadStore
> SQLite with version-controlled prolly-tree storage for branch-per-agent bead
> isolation.*

This framing is wrong on two independent counts:

1. **Substrate impossibility.** WASM in workerd cannot reach Durable Object native
   SQLite. WASM is a guest with limited host imports; the DO SQL API
   (`ctx.storage.sql`) is a TypeScript host interface not exposed to guest code.
   So even if DoltLite-in-WASM existed, embedding it in cloister would *replace*
   the DO storage rather than version-control it — losing per-DO physical
   isolation in the process.

2. **Wrong altitude.** The problem we want to solve is "branch-per-agent bead
   isolation with mergeable history." That is a structural property, not a
   database-engine property. Embedding a database engine to get a structural
   property is the heaviest possible answer.

The hidden architectural conflation in the original framing: a single mental
object called "branch" that mixed two distinct algebraic concerns. Once those
are separated, the substrate question collapses, and the implementation works
identically on three runtimes we care about:

- **workerd** (Cloudflare Workers in prod, `workerd serve` locally) — v8 isolate,
  no native binaries, only DO SQLite as durable storage
- **native** Mac/Linux — regular SQLite, or `ley-line`'s content store
- **edge / future KV** — anything supporting `kv.get(digest) → bytes` + CAS

This ADR locks the structural decomposition. Implementation is in
[`cloister-82a851`](#).

## Decision

Replace `BeadStore`'s flat-table SQLite schema with a **two-layer abstraction**
that any of the three substrates can implement identically.

### Layer 1 — Immutable content-addressed monoid (the DAG)

Beads, comments, edges, trees, and commits are **immutable blobs keyed by
digest**. The operation over the blob set is union over reachable digests; it
is associative, commutative, and idempotent. Writes are deterministic functions
of content — there is no consistency story to engineer at this layer.

This is exactly the factoring git, OCI/containerd, and IPFS use. *Containerd's
image-as-DAG is the right mental model; etcd/Raft is the wrong one.*

### Layer 2 — Mutable single-writer registers (the refs)

Branches, tips, and named pointers are entries in a **small array of mutable
linearizable cells**, each holding one digest, updated by `compare-and-swap`.
Single-writer-per-register is the easy case of consensus: no Paxos, no Raft.
On workerd this comes free — a Durable Object is single-threaded per instance,
so the DO **is** the consensus boundary for its refs. On native it's the
SQLite write transaction. On edge KV it's the `cas`/`ifMatch` semantics.

"Branch" is just an indexing convention over the ref namespace
(`refs/agents/<id>`, `refs/main`). It is not a primitive.

### Substrate interface — five primitives

Anywhere these five ops exist, the abstraction is implementable identically:

```ts
interface BlobStore {
  put(bytes: Uint8Array): Promise<Digest>;          // idempotent
  get(digest: Digest): Promise<Uint8Array | null>;
  has(digest: Digest): Promise<boolean>;            // for GC reachability scans
}

interface RefStore {
  cas(name: string, expected: Digest | null, next: Digest): Promise<boolean>;
  list(prefix: string): Promise<Array<[string, Digest]>>;
}
```

Atomic multi-blob commit is **not** required. Content-addressing makes blob
writes idempotent and order-insensitive; the ref CAS is the single
linearization point. The writer must order: *write all reachable blobs first,
then CAS the ref.* This is git's loose-objects-then-update-HEAD invariant,
restated.

Substrate mappings:

| Substrate | `BlobStore`                          | `RefStore`                         |
| --------- | ------------------------------------ | ---------------------------------- |
| workerd   | DO SQLite `(digest BLOB, bytes BLOB)` table | DO SQLite `(name TEXT, digest BLOB)` table; DO single-threadedness gives per-ref linearizability |
| native    | regular SQLite (same schema), or `ley-line` content store | regular SQLite write txn |
| edge KV   | `kv.get/put` keyed by digest         | KV with `cas` / `ifMatch`          |

### Merge is two operations, not one

Treating "merge" as one op is the third hidden conflation. It is two:

1. **DAG-level LCA discovery** — pure graph theory over the immutable monoid.
   Substrate-free; it's just walks over `parent` pointers. Same algorithm
   everywhere.

2. **Per-field reconciliation** — a join on a small lattice defined per bead
   field. This is strictly cleaner than git's textual 3-way merge because
   beads are *structured*:

   | Field         | Lattice                       | Join                       |
   | ------------- | ----------------------------- | -------------------------- |
   | `tags`        | set-union                     | `a ∪ b`                    |
   | `priority`    | total order, `max`            | `max(a, b)`                |
   | `description` | LWW (last-writer-wins by ts)  | `latest(a, b)`             |
   | `state`       | MV-register                   | retain both, surface conflict |
   | `comments`    | append-only list (CRDT)       | concatenate, dedup by id   |

   Each lattice is associative, commutative, idempotent, so the merge
   operator `(base, a, b) → commit` is well-defined and substrate-free.

The merger has CRDT semantics where they help (no spurious conflicts on tag
addition) and explicit history where the workflow needs it (the LCA gives you
"the snapshot agent X saw when they branched"). You cannot get this hybrid
from a pure CRDT (no history-as-object, no veto on concurrent edits) or from
pure git (no structured field-aware merge, requires text reconciliation).

### Bead canonical form

A bead blob's bytes are a deterministic canonical serialization (e.g. JSON
with sorted keys + UTF-8 + LF) of:

```ts
{
  schema:    "bead/v1",
  parents:   Digest[],          // 0 (root) | 1 (linear) | 2+ (merge)
  fields: {
    title, description, state, priority, labels, repo, created_by, ...
  },
  ts:        ISO8601,
  author:    string,
}
```

Comments are separate blobs referencing their owning bead's digest. Trees and
ref tips compose them. Deterministic serialization is the only way two
substrates can produce identical digests for the same logical bead — a
testable substrate-independence property.

## Consequences

**Positive:**

- Branch-per-agent isolation is real, not an aspiration. `refs/agents/<id>`
  is one row in a CAS-able table; agents can write concurrently with no
  coordination beyond their own ref.
- Substrate independence is mechanically testable: write a bead via
  `WorkerdBlobStore`, write the same bead via `SqliteBlobStore`, assert the
  digests match. No per-substrate bead-shape divergence is possible.
- Sync between cloister instances becomes containerd-style: "do you have
  this digest? no? send it." Out of scope for this ADR but trivially layered
  on top of the primitives.
- Per-field merge lattices give CRDT-quality concurrent editing for the
  fields that benefit (tags, comments) without giving up explicit history
  for the fields that need it (state).
- No new runtime dependency. No DoltLite, no embedded DB engine, no WASM. The
  storage *is* the abstraction; the abstraction is just data structures.
- Same code path on Mac, Linux, and edge — the constraint that motivated
  rejecting the WASM path.

**Negative / risks:**

- Migration: existing beads in the current flat-table schema must be
  converted to root-commit blobs. Implementable as a one-shot script;
  testable against a known fixture.
- Garbage collection is now a real concern (unreachable blobs). Mitigated by
  `blob_has` + `ref_list` enabling mark-and-sweep; can be lazy.
- Querying ("show all open beads in repo X") requires either an index built
  off ref tips, or a full traversal. The current SQL `WHERE state='open'` is
  trivially fast; we'll need indexes maintained inside the DO at write time.
  Index correctness becomes a test obligation.
- The MCP tool surface (`bead_create`, `bead_update`, etc.) stays identical
  for callers, but the implementations become 2× longer (write blob, then
  CAS ref). Worth it for the structural payoff.

**Out of scope for this ADR:**

- Network sync between cloister instances (the containerd "fetch missing
  digests" protocol)
- A UI for visualizing the branch DAG
- Replacing the bead schema itself (`schema: "bead/v1"` is for future
  evolution; not part of this restructure)
- Conflict resolution UX when MV-register fields surface a conflict
- ley-line integration as an alternative `BlobStore` (worth a follow-up bead;
  `ley-line` is content-addressed by design)

## Work items

Tracked in [`cloister-82a851`](#) (re-scoped 2026-04-29 from "DoltLite WASM
evaluation" to this ADR's structural work). Sliced as:

- [ ] Define `BlobStore` + `RefStore` interfaces in `src/storage/`
- [ ] Implement `WorkerdBlobStore` + `WorkerdRefStore` (DO SQLite-backed)
- [ ] Bead canonical-bytes serializer + digest function (must round-trip
      identically across substrates — testable)
- [ ] Migrate `BeadStore` DO's `fetch` handler to write-blob-then-CAS-ref
- [ ] Per-field merge lattice for the existing bead schema
- [ ] LCA + 3-way merge driver (substrate-free; pure graph)
- [ ] Index-on-write inside the DO so `bead_list?state=open` stays fast
- [ ] Migration: convert existing flat-table beads to root commits
- [ ] Substrate-equivalence test: same bead → same digest on workerd vs
      native SQLite

## Amendment — 2026-05-11 (cloister-cabd57)

**BlobStore now powers a second tenant: the in-cluster OCI registry.**
The OCI Distribution Spec v1.1's blob addressing model is byte-for-
byte the same primitive this ADR specified: SHA-256 over the raw
bytes, hex-encoded, used as the storage key. The OCI digest
`sha256:<hex>` *is* a `BlobStore` digest (sans-prefix), so the
registry's `GET /v2/<name>/blobs/<digest>` and
`GET /v2/<name>/manifests/<reference>` resolve to direct
`BlobStore.get(digest)` calls with no extra translation layer.

Concrete consequence: image bytes and bead canonical bytes share the
same content-addressed monoid. An apko-built `cloister:latest` layer
and a `bead/v1` canonical struct coexist in `BlobStore` without
namespacing — their digests can't collide (different bytes give
different hashes), and the storage substrate's idempotent-put property
holds for both equally.

Mutable tag → manifest pointers (which OCI calls "tags") needed a new
table; per ADR-0012 they live in `TrustStore.registry_tags` because
TrustStore is the hypervisor-tier singleton with SQL semantics suitable
for low-write-volume mutable indices. The immutable layer is untouched.

See [ADR-0002 amendment 2026-05-11](0002-edge-router-protocol-agnostic-backends.md#amendment--2026-05-11-cloister-cabd57)
for the routing-side write-up.

## Amendment 2026-12-22 — the row is the bead that was hashed (cloister-ca2582)

`bead_create`'s orchestrator (`src/routes/bead-create-orchestrator.ts`) builds
a bead, puts its canonical bytes in `BlobStore`, and writes the row with the
digest. The row was written by the store's JSON-RPC `bead_create`, which took
the fields it was passed and stamped `created_at` and `updated_at` with its
own clock, so the row and the bytes the digest is over could disagree on the
time. The store now takes the bead itself through a typed call,
`BeadStore.writeBead(bead, digest)`, and writes every field of it, its
timestamps included: the digest recomputed from the row is the row's
`content_hash`, `BlobStore` holds the row's canonical bytes, and the
attestation names that digest (`test/routes/bead-create-orchestrator.test.ts`).
(Since 2026-12-26 the call takes the bead's attestation in the digest's place,
which holds the digest, and shows the bead once the trust store has it:
[ADR-0012](0012-truststore-vs-beadstore.md), amended twice that day.)
The bead is made of the arguments `bead_create`'s schema takes (ADR-0006,
amended 2026-12-22).

The store's JSON-RPC `bead_create`, which serves the tool when the lease gate
is off (dev mode with no authority, ADR-0053), takes no id and no digest from
its caller: it makes the id and writes no `content_hash`, so a row that holds
a digest is one the orchestrator wrote from the bead it hashed.

`content_hash` names the bead as created. `bead_update`, `bead_close` and
`bead_comment` change the row in place (a comment moves its `updated_at`)
and write no blob, which this ADR's write-blob-then-CAS-ref work item
replaces; until it lands, a row changed since it was created holds the
digest of its first state.

## Amendment 2026-12-22 — a bead's id names one bead in the cluster (cloister-ca2582)

The orchestrator and the store each made a bead's id from 32 random bits, by
a copy of one function. A store holds one repository's beads, and its table's
primary key refuses only an id one of them has; an attestation names its bead
by id alone, in TrustStore, which holds every repository's attestations
(`attestationsForBead`, ADR-0012). Among some 77,000 ids of 32 random bits,
two are as likely as not to be one: in one repository a create whose id its
store already held failed after its blob was put, and across a cluster's
repositories `attestationsForBead` answered one bead's id with another's
attestations too.

A bead's id is now a version 4 UUID (RFC 9562 §5.4), 122 random bits, made by
one function, `newBeadId` (`src/beads.ts`), which both call, and the primary
key still refuses a second row with one id (`test/bead-store.test.ts`,
`test/mcp-auth.test.ts`). An id made before keeps its form: every reader takes
an id as a string, and the digest an attestation names is over the bead's id
and its repository together.

## Amendment 2026-12-24 — the store says how long a blob is (cloister-ca2582)

`BlobStore.has` said that a blob is there and nothing more, so a caller that
had to say how long it is, as the registry must of a HEAD (ADR-0002, amended
2026-12-24), read all of it to count its bytes. `size` takes its place in the
interface:

```ts
interface BlobStore {
  put(bytes: Uint8Array): Promise<Digest>;
  get(digest: Digest): Promise<Uint8Array | null>;
  size(digest: Digest): Promise<number | null>;  // null when not present
}
```

It answers both questions, a reachability scan's among them, and reads no
blob: SQLite gives the length of a row's bytes without them, and a blob held
in chunks is as long as its chunks are together. A store that gives no value's
length keeps it beside the value when it puts it.

## Amendment 2026-12-25 — content crosses to the store in parts, and an upload is the store's (cloister-ca2582)

`put` and `get` each carry a blob whole, in one call to the store's Durable
Object, and workerd refuses a call that carries more than 32 MiB. The registry
takes a blob of up to 256 MiB, so an image layer over 32 MiB could be neither
pushed nor pulled.

**A blob that one call may not hold crosses in parts of at most 8 MiB**
(`BLOB_PART_SIZE`, eight of the rows a blob is held in), each part a call of
its own. The store holds nothing for a caller between two of them, so an
object that starts again between two parts loses nothing. `put`, `get` and
`size` are as they were, for content that one call holds: a bead, a request, a
manifest.

- **Read**: `read(digest, at)` answers the part that begins at `at`, and how
  long the whole is. It takes an end too, for a client that asks for part of a
  blob (ADR-0029, amended 2026-12-26).
- **Written**: as an *upload* (`src/storage/blob-uploads.ts`), which the store
  holds apart from its blobs until it is one. `openUpload` begins it,
  `appendUpload` adds a part, `commitUpload` makes it a blob, and
  `dropUpload` ends it.

**An upload becomes a blob in one step.** `commitUpload` reads the upload's
bytes, checks that the digest names them, and writes the blob's rows, with no
other call to the object between. Bytes the digest does not name are never a
blob. The check is `algorithmOf` (`src/storage/canonical.ts`), which `put`
makes of a key it is given and the registry of a manifest's digest: the
content's SHA-256, or its BLAKE3-256, or neither. It takes content by its
parts, so the store hashes an upload without holding it whole. BLAKE3 is the
exception. LLO's FFI hashes one buffer, so content that SHA-256 does not name
is copied whole into the wasm module's memory, until LLO hashes in parts
(asked for).

**A request's bytes count once all of them are in.** One request may take
several calls, so each names the request (`writer`, a name no other has) and
the length of its whole body. The upload keeps what finished requests left
(`kept`), and the parts of the one still writing follow it. The next request
to begin starts from `kept`, whatever an unfinished one left behind it, and
the earlier one's later parts are refused. So two requests never mix in an
upload, and one that fails partway may be sent again as it was. A request that
would take an upload past what it may hold is refused before any of its bytes
are stored.

**An upload nobody writes for a day is removed.** The store's alarm removes
the one untouched longest, one to a run, so other calls go between. A run that
fails is followed by another ([ADR-0012](0012-truststore-vs-beadstore.md),
amended 2026-12-26).

A stream over the call was the alternative: workerd carries a `ReadableStream`
in one, of any length. It would keep each transfer open in the cluster's one
blob store for as long as its client takes, and end it whenever that object
starts again.

## Amendment 2026-12-26 — a bead's text is text UTF-8 encodes (cloister-ca2582)

A JSON string can hold half of a surrogate pair, written as an escape
(`"\ud800"`), and no UTF-8 encodes the text it gives. A bead's canonical bytes
write that half as its escape, while a store keeps text as UTF-8, so a row
could only hold other text in its place, and would not be the bead its
`content_hash` is over.

So `toolArguments` (`src/tool-schemas/arguments.ts`), which reads the
arguments of every tool the gateway serves itself, refuses a call when a text
in them holds a lone surrogate: `-32602`, naming each by where it is, before
any store is reached. RFC 8785, JSON's canonical form for what is signed or
hashed, refuses it too (§3.2.2.2), and a scope's values are held to the same
rule (interlace-spec 0.2.0-draft SCOPES.md §2). JSON Schema's `string` admits
such text, so what `tools/list` gives does not say it is refused; the refusal
does. Text that UTF-8 encodes is kept as it was sent, a NUL and a byte order
mark included, so the digest recomputed from the row `bead_create` writes is
the one attested (`test/routes/bead-create-orchestrator.test.ts`).

Writing U+FFFD in its place, in the row and the canonical bytes alike, was
rejected: the bead would not be the one its caller sent, and nothing would say
so.

## See also

- [ADR-0001](0001-workerd-mcp-gateway.md) — workerd choice; this ADR
  retires its DoltLite WASM work item
- [ADR-0002](0002-edge-router-protocol-agnostic-backends.md) — the edge
  router seam this storage layer plugs under
- [ADR-0004](0004-capnp-manifest.md) — declarative manifest for routes +
  backends (orthogonal to this ADR; storage and registration are independent)
- [ADR-0005](0005-internal-wire-leyline-net.md) — internal wire format;
  shares the digest shape this ADR defines (manifest contentHash = same SHA-256)
- [../ARCHITECTURE.md](../ARCHITECTURE.md) — runtime model
- [../../GETTING-STARTED.md](../../GETTING-STARTED.md) — hands-on setup
- Math-friend analysis (theoretical-foundations-analyst, 2026-04-29):
  `_agent_log/theoretical-foundations-analyst_2026-04-28_agent_log.md`
- Bead `cloister-82a851` — implementation tracking
- Bead `ley-line-3278b4` — sibling substrate ADR in ley-line (Merkle DAG +
  typed ports + (code-root, state-root) pair); this ADR is its bead-store
  application at smaller scale
