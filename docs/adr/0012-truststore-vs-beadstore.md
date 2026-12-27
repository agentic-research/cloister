---
title: "ADR-0012: TrustStore vs BeadStore — keep both, separate by layer"
status: Accepted
date: 2026-05-09
tags: [architecture, durable-objects, hypervisor, bundle, attestation, beads]
supersedes_framing: []
threat_model: docs/security/threat-model.md
---

## Context

[ADR-0010](0010-vault-and-bundle-clusters.md) introduced bundles + clusters
+ vault-slice grants. [ADR-0011](0011-hypervisor-bundle-boundary.md)
formalized which responsibilities live at the hypervisor layer vs the
bundle layer using a three-criterion test:

> A responsibility is hypervisor-layer if it satisfies all three: (1) it
> mediates between bundles or to the outside; (2) compromise blast-radius
> is multi-bundle; (3) **there is exactly one of it per cluster**.

The 2026-05-09 audit amendment to ADR-0007 added two trust-state tables:
- `peer_lease_counters` (per-peer hash-chained counter, UPSERT per
  authenticated request).
- `peer_attestations` (per-(actor, peer) chain row on state-boundary writes).

Both were initially placed in `BeadStore` — the per-repo Durable Object
that already held `beads` and `comments`. That worked as a starting
point because the audit amendment was authored before ADR-0010 / ADR-0011
existed.

A subsequent proposal (filed in conversation, never committed) was to
split: drop `beads` + `comments` from cloister entirely, treat rosary's
Dolt-backed bead store as the canonical home, and create a dedicated
`TrustStore` DO for trust-state tables.

The user's instinct was that the proposal "smelled like a sankey chart
of DO wiring" — the simple "two stores" framing concealed cross-DO
transactional flows. An adversarial review by the
theoretical-foundations agent (2026-05-09) found the proposal had
**two catastrophic problems** and three significant ones:

1. **Cross-DO transaction breakage.** ADR-0007:154 specifies attestation
   rows are written *"inside the same SQL transaction as the underlying
   state change."* Workerd's DO ACID is per-DO; cross-DO writes have no
   distributed transaction. Splitting bead writes from attestation
   writes turns §13.2's "silence is evidence" cryptographic invariant
   into a routine consequence of network jitter.

2. **Misapplied ADR-0011 criteria.** BeadStore is per-repo
   (`idFromName(repo)`) — many instances per cluster — which classifies
   it as **bundle-layer** by ADR-0011's third criterion. The proposal
   correctly identified that *trust state* needs a hypervisor-layer
   home, but incorrectly concluded that bead state therefore must move
   too. Two independent decisions had been welded together.

3. **ADR-0003 retraction.** ADR-0003 (content-addressed bead store)
   frames cloister and rosary as **two substrates** of the same
   content-addressed abstraction — same digest, same canonical form.
   Dropping cloister's beads silently retracts the substrate-
   independence thesis. The "schema matches rosary's bead model so
   cross-tool reads are trivial" comment in `src/beads.ts:5` was
   documenting a **digest invariant**, not a duplication.

4. **Schema-level dependencies.** `peer_attestations.content_hash` is
   `sha256(canonical bead bytes)` per ADR-0007. Beads in rosary +
   attestations in cloister means the hash is computed by cloister
   AFTER a round-trip to rosary; that's a third process call per
   transaction with its own timing window, and the canonical-bytes
   function only exists in cloister's TS — rosary's Dolt would need to
   adopt it.

5. **Smoke-test regression.** `GETTING-STARTED.md:92-98` documents
   `bead_create` as the first-touch test that "uses the BEAD_STORE
   Durable Object — no network." Dropping cloister's beads requires
   rosary running for any bead operation. The user-facing zero-upstream
   workflow goes away.

## Decision

Adopt the corrected factoring from the adversarial review:

### Three DO classes, three keying scopes

| DO | Layer | Keying | Holds |
|---|---|---|---|
| `BeadStore` | Bundle | `idFromName(repo)` | `beads`, `comments` (work-item state) |
| `TrustStore` | Hypervisor | singleton per cluster | `peer_lease_counters`; future: `peer_attestations`, vault entries |
| `BlobStore` | Hypervisor | content-addressed | bead canonical bytes → digest (per ADR-0003 phase 1; not yet implemented) |

```mermaid
flowchart TB
    subgraph cluster ["cloister cluster"]
        subgraph hyp ["Hypervisor layer (singleton per cluster)"]
            TS["TrustStore DO<br/>peer_lease_counters today<br/>peer_attestations (planned)<br/>vault entries (planned)"]
            BLOB["BlobStore DO<br/>(planned, ADR-0003 phase 1)<br/>content-addressed bead bytes"]
        end

        subgraph bundle ["Bundle layer (per-repo, idFromName(repo))"]
            BS1["BeadStore[repo-A]"]
            BS2["BeadStore[repo-B]"]
            BSN["..."]
        end

        ROUTER["cloister-router bundle<br/>lease middleware<br/>(authenticated requests)"]
    end

    EXT_R["rosary's Dolt store<br/>(separate substrate;<br/>same content-addressed digest)"]

    ROUTER -->|"every authenticated call:<br/>UPSERT lease counter"| TS
    ROUTER -->|"on bead writes"| BS1
    BS1 -.->|"future: write blob → digest"| BLOB
    BLOB -.->|"digest"| TS
    TS -.->|"INSERT attestation<br/>(planned, post ADR-0003 phase 1)"| TS
    BS1 <-.->|"ADR-0003 sync<br/>(content-addressed,<br/>containerd-style)"| EXT_R

    style hyp fill:#dde7ff,color:#000
    style bundle fill:#fff5e1,color:#000
    style BLOB fill:#cfe9c4,color:#000
    style EXT_R fill:#f5f5f5,color:#000
```

### Cross-DO consistency: content-addressed handoff (deferred to ADR-0003 phase 1)

`peer_attestations` writes need to reference a `content_hash`. The
adversarial review's recommended pattern, drawn from ADR-0003:

1. **bead_create writes the canonical bead bytes to BlobStore** (CAS;
   idempotent — same bytes → same digest).
2. **BlobStore returns the digest.**
3. **BeadStore writes the row referencing the digest** (per-repo DO; ACID
   inside that DO).
4. **TrustStore writes the `peer_attestations` row referencing the digest**
   (singleton DO; ACID inside that DO).

Failure between steps is **recoverable**: the blob is content-addressed, so
step 1 is idempotent; a missing `peer_attestations` seq is exactly the
§13.2 cryptographic evidence ADR-0007's amendment was designed to detect,
not network jitter masquerading as misbehavior.

This requires **ADR-0003 phase 1 (BlobStore)** to land before
`peer_attestations` can be transactionally safe across the
BeadStore/TrustStore boundary. Until then, only `peer_lease_counters`
writes (which don't reference bead state) are landed in TrustStore;
`peer_attestations` waits.

### What this ADR explicitly does NOT change

- **Cloister's `beads` and `comments` tables stay in BeadStore.** Per
  ADR-0003, cloister and rosary are two substrates of the same content-
  addressed abstraction, not primary and proxy.
- **Cloister's `bead_*` MCP tools continue to work standalone** without
  rosary running, preserving `GETTING-STARTED.md`'s zero-upstream smoke
  test.
- **Rosary remains an external service** reached via httpForward (per
  ADR-0011's external-services category), not a runtime dependency for
  bead operations.
- **The substrate-independence thesis from ADR-0003 stands.** A future
  cloister↔rosary sync would be containerd-style content-addressed
  ("do you have this digest? send it"), not master-slave.

## Consequences

**Positive:**

- **Trust state lands in the right home.** Hypervisor-layer DO,
  singleton per cluster, by ADR-0011's three-criterion test.
- **Bead state stays where it works.** Per-repo, ACID-clean, zero-
  upstream `task dev`.
- **§13.2 invariant preserved.** Lease counter UPSERTs and (future)
  attestation rows live in their own ACID-clean DO; the only cross-DO
  write is content-addressed, idempotent, and uses ADR-0003 phase 1's
  recoverability story.
- **ADR-0003 substrate independence preserved.** No silent retraction.
- **The wave plan continues.** `cloister-bd7770` (lease middleware)
  writes to TrustStore; `cloister-bdcbe7` (peer_attestations)
  writes to TrustStore; `cloister-bdef0c` (disclosure endpoint) reads
  from TrustStore.

**Negative / risks:**

- **`peer_attestations` writes are not yet cross-DO-transactionally
  safe.** Until ADR-0003 phase 1 (BlobStore) lands, attestations in
  TrustStore would have a partial-write window vs bead writes in
  BeadStore. The mitigation: **don't ship `peer_attestations` until
  phase 1 is in place.** Lease counter writes are unaffected (no cross-
  DO reference to bead state).

- **Two DO classes is more state to manage.** Rotation, migrations,
  schema versioning each have to consider BeadStore + TrustStore. Less
  code reuse than a single DO. Acceptable cost for the ADR-0011
  boundary.

- **TrustStore singleton-per-cluster locks future multi-tenant
  topologies into one cluster.** Multi-cluster deploys (per ADR-0010
  Phase 4) will key TrustStore by the cluster's actor fingerprint.
  Schema migration when that lands is mechanical (rename the singleton
  key, add a constraint that the actor fingerprint matches the cluster
  identity).

- **BlobStore is now a hard prerequisite for the attestation portion of
  the wave.** ADR-0003 phase 1 was previously "Phase 1 landed, Phase 2
  planned." This ADR promotes Phase 1 from "landed" to "load-bearing
  for ADR-0007." If the existing Phase 1 implementation doesn't expose
  the canonical-bytes hashing surface ADR-0003 promises, it needs a
  small hardening pass first.

**Out of scope for this ADR:**

- **The actual implementation of `peer_attestations` writes.** That's
  cloister-bdcbe7, which now depends on ADR-0003 phase 1 being
  hardened.
- **A future cloister↔rosary content-addressed sync protocol.** ADR-0003
  sketches it; it's a separate decision when needed.
- **Vault DO implementation per ADR-0010 phase 3.** Same DO class
  (TrustStore) but a different table or sub-DO; design is in ADR-0010.

## Concrete actions taken

This ADR's adoption coincides with these code changes (commit follows
this ADR):

1. **`src/trust-store.ts` (new, ~95 lines)** — TrustStore DO class.
   Initializes the same `peer_lease_counters` schema; reserves the DO
   for future `peer_attestations` + vault tables. Singleton per
   cluster, accessed via `env.TRUST_STORE.idFromName("cluster")`.

2. **`src/beads.ts`** — `SCHEMA_PEER_LEASE_COUNTERS` import + concat
   removed. `beads` + `comments` schema unchanged. New comment block
   documents the bundle/hypervisor split + this ADR.

3. **`src/types.ts`** — `Env.TRUST_STORE: DurableObjectNamespace`
   added.

4. **`src/index.ts`** — `export { TrustStore }` so workerd discovers the
   DO class.

5. **`wrangler.toml`** — `TRUST_STORE` binding + new SQLite migration
   tag (`v2`). Both DOs declared in `[durable_objects]`.

6. **`config.capnp`** — same binding additions for the workerd-direct
   path.

7. **`src/storage/peer-lease-counters.ts`** — unchanged. The pure-
   function helpers accept any `SqlExecutor`; lease middleware will
   call them with the TrustStore DO's `sql()` handle.

8. **`task lint` continues to pass: 24 test files / 343 tests.** No
   semantic change to the table or its tests; only the DO it lives in.

## Migration impact on in-flight beads

- **`cloister-bd7770` (lease middleware)** — UPDATE to write
  `peer_lease_counters` to TrustStore (via `env.TRUST_STORE`), not
  BeadStore.
- **`cloister-bdcbe7` (peer_attestations)** — Schema lands in
  TrustStore. **Now blocked on ADR-0003 phase 1 hardening.**
- **`cloister-bdef0c` (disclosure endpoint)** — Reads from TrustStore.

## Amendment 2026-12-24 — the trust store's alarm lands a pending attestation (cloister-ca2582)

**Context.** The handoff above is recoverable because its last step can be
made again. A write to `peer_attestations` that fails leaves a row in
`pending_attestations`, and interlace-spec 0.1.0 §4.3 has the actor retry it:
PENDING is a state a write passes through. The threat model (§8) asks who
retries, on what budget, where the pending state lives and what the retry
writes. A pending row held the certificate, the signature, the scope and the
two digests of its write. This amendment says what a pending row holds and
what lands it.

**Decision.**

- A pending row holds every argument of the write it stands for but one:
  `AttestationWrite` is `ApplyAttestationArgs` without `prevSelfRef`. It
  keeps the content type, the bead (`bead_id`), the origins and the peer's
  reference with the rest, and the orchestrator enqueues the object it wrote
  from, so the two cannot differ. The argument left out is the link to the
  chain's head, which depends on the order rows land in: a retry reads the
  head in the step that writes its row.
- The trust store's alarm is the queue's one pump. Each run sweeps the nonce
  ledger ([ADR-0007](0007-interlace-substrate.md), amended 2026-12-23, "a
  receipt is kept by the peer it is sent to") and lands the pending rows
  that are due, a bounded batch a run. It then sets itself for a sweep
  interval on, or for the earliest retry still to come, whichever is sooner,
  so a batch that leaves rows due runs again at once. An enqueue brings the
  alarm forward to its row's first retry, and so does a start that finds a
  retry sooner than the alarm. Only a run of the alarm moves it later.
- A row lands in one transaction. The store looks for the attestation the
  write would have made, by its peer, its content and its signature, which
  one request alone carries; where there is none it reads the peer's head,
  appends the row to it and deletes the pending row. Where there is one, the
  write had landed and its answer never reached its caller: the pending row
  is deleted and nothing more is written, so one request makes one row.
- A retry that fails leaves its pending row, counts an attempt and sets the
  next by the backoff schedule (30 s, 1 m, 2 m, 5 m, 10 m). After the fifth
  the row stays, and the disclosure page shows it as exhausted. A failure
  the store cannot record ends the run with an error, and the platform runs
  the alarm again, as it does any alarm that fails. (Both replaced by the
  amendment of 2026-12-26 below.)
- The store's queue has three entries: the enqueue, the listing the
  disclosure page reads, and the alarm. Committing a row and counting a
  failure are steps of the alarm's run, so the store has no method for
  either, nor one that drains the queue on request. (The enqueue is a step of
  the store's own since the second amendment of 2026-12-26 below.)
- A table made before this amendment gains the columns when the store
  starts. A row there was `bead_create`'s, the queue's one writer, so its
  content type is `bead/v1`: SQLite adds a column that takes no NULL only
  with a default, and gives it to the rows already there. Such a row kept no
  bead and no origins, and the row its retry writes names neither.

**Consequences.**

- A write that fails at its last step is in the peer's chain after its first
  retry, 30 s on, with the bead, the origins and the request its first
  attempt named.
- The row a retry writes is dated when it lands, and follows the rows that
  landed while it waited: the chain orders rows as the store wrote them, not
  as their requests arrived.
- Nothing redrives a row whose five retries failed (threat model §11 row
  H.6, open until the amendment of 2026-12-26 below).

Tests: `test/storage/trust-store-alarm.test.ts`,
`test/storage/pending-attestations.test.ts`,
`test/storage/peer-attestations.test.ts`, `test/trust-store.test.ts`,
`test/routes/bead-create-orchestrator.test.ts`,
`test/security/cross-do-recovery.test.ts`,
`test/storage/trust-store-added-columns.test.ts`.

## Amendment 2026-12-24 — an attestation links to its peer's last row in the step that writes it (cloister-ca2582)

**Context.** A row of `peer_attestations` follows the one before it in its
peer's chain: its `seq` is one more, and its `prev_self_ref` is that row's
`content_hash` (interlace-spec 0.1.0 §4.2). Both depend on which row is last
as the new one lands, and one peer may have many calls in flight. The
amendment above has a retry read that row in the step that writes its own.
This one has every write do so, and says what holds the rule.

**Decision.**

- The store computes a row's place. `appendAttestation` reads the peer's
  last row and inserts the next one, in one synchronous step of the trust
  store, and nothing else in the gateway inserts a row:
  `TrustStore.applyAttestation` calls it, and so does the alarm, inside the
  transaction that deletes the pending row. A caller names no previous row,
  so an `AttestationWrite` is the whole write, for the call and for the
  queue. `ApplyAttestationArgs`, which carried the link, is gone, and so is
  the store's method that read a peer's last row for its caller.
- The table holds the rule. Two triggers on `peer_attestations` refuse an
  INSERT whose `seq` or `prev_self_ref` is not its peer's next, naming the
  one that is not, and any UPDATE. A statement refused writes nothing. The
  spec's vector asks this of an implementation (`wrong_prev_self_ref`:
  refuse the INSERT and surface the mismatch), and a table refuses it
  whatever statement writes the row. A table made before this amendment
  gains both triggers when the store starts. Its rows stay as they are, and
  the next row follows them.
- A write that fails throws the store's reason, writes no row, and leaves
  the store serving. The step awaits nothing, so no other call runs within
  it and it holds no `blockConcurrencyWhile`, whose callback resets the
  object when it throws.
- The orchestrator enqueues the write that failed through a stub it gets
  after the failure. A stub whose object was reset under a call fails every
  later call on it, and a new one reaches the object as it starts again.
  When the enqueue fails too, the call is refused (-32603), and the message
  names the bead whose row is written and the digest no attestation names.
  (Replaced by the second amendment of 2026-12-26 below.)

**Consequences.**

- Writes a peer has in flight together land one after another, in the order
  the store takes them, each linked to the one before.
- An insert reads its peer's last row by the primary key, once to compute
  the next and twice for the table's rule.
- Nothing deletes a row, and the table has no rule for a DELETE. The rule
  reads a peer's last row alone, so a retention rule that drops a peer's
  oldest rows keeps it, and has to say what a disclosure page then says of
  where the chain starts.

Tests: `test/storage/peer-attestations.test.ts`,
`test/storage/peer-attestation-parity.test.ts`,
`test/storage/trust-store-added-columns.test.ts`,
`test/trust-store.test.ts`,
`test/routes/bead-create-orchestrator.test.ts`,
`test/security/cross-do-recovery.test.ts`.

## Amendment 2026-12-26 — a pending attestation is retried until it lands (cloister-ca2582)

**Context.** A pending row had five retries, the last about twenty minutes
after its write failed. A row whose fifth failed stayed, and nothing tried it
again, though it holds its write whole and the next try may land it. A run of
the alarm that could not count a failure ended with the error, and the next
run was the platform's to make. The pinned workerd runs an alarm that keeps
failing seven times, over about two and a half minutes, and then no more, and
a store that starts again finds none set.

**Decision.**

- A pending row is tried until its write lands. The waits are the ones there
  were, and the last, ten minutes, is every later one's too. A row leaves the
  queue as its write lands or is found to have landed, and in no other way.
- A start of the store makes a row an earlier version gave up on due at once.
  The queue's index leaves no row out, under a name of its own, and the start
  drops the one it replaces.
- A disclosure page's `exhausted`, interlace-spec 0.1.0's word for a write its
  actor will not try again, is always false. How many tries have failed is in
  the record (`attempts`) and in the line each failure logs
  (`retries_failed`).
- A run of an object's alarm sets the next one, whatever became of its work.
  Work that fails is logged, and the next run comes a minute on, however many
  have failed. One module does this for each object that has an alarm
  (`src/storage/alarm.ts`): the trust store, which sweeps the nonce ledger by
  it too, and the blob store, which removes abandoned uploads
  ([ADR-0003](0003-content-addressed-bead-store.md), amended 2026-12-25).

**Consequences.**

- A write whose last step failed is in its peer's chain within about ten
  minutes of the store taking rows again, however long it took none.
- A write the chain never takes stays in the queue, and each try of it logs a
  line, one every ten minutes. Nothing drops it: what the row says is that a
  peer's request was admitted and its attestation is owed.
- A run that cannot set the alarm ends with the error, and is the platform's
  to make again. A start sets the alarm too, and the store serves nothing
  until it has.

Rejected: more retries, since any number runs out; and a command that tries a
spent row again, since someone would have to notice the row first.

Threat model §11 row H.6. Tests: `test/storage/alarm.test.ts`,
`lint/test/object-alarms.test.mjs`, which holds each object's alarm to the
module, `test/storage/trust-store-alarm.test.ts`,
`test/storage/blob-store-alarm.test.ts`,
`test/storage/pending-attestations.test.ts`,
`test/storage/trust-store-added-columns.test.ts`,
`test/routes/disclosure.test.ts`.

## Amendment 2026-12-26 — a bead is shown once the trust store has its attestation (cloister-ca2582)

**Context.** The handoff wrote a bead's row in its repository's store, then
its attestation in the trust store. No transaction spans two Durable Objects,
so a gateway may end between the two writes, and interlace-spec 0.1.0 §4.3 has
a peer read a write with neither an attestation nor a pending row as a gap in
the actor's record. So the record comes first: a bead waits for its
attestation where nobody reads it, and a handoff whose process has ended is
taken up again.

**Decision.**

- `BeadStore.writeBead` takes the bead and the attestation it is owed, and
  carries the rest of the handoff through. In one transaction it stages both:
  the bead in `staged_beads`, a table with the columns of `beads` that no tool
  reads, and the write in a `pending_attestations` of its own, the queue the
  trust store has for writes still to land. It hands the write to the trust
  store. Once that has it, the bead moves to `beads`, where the tools read it,
  and its write leaves the queue, in one transaction.
- The store's alarm, which is set before the stage, takes up a bead that is
  still staged, by the queue's schedule and until it is shown. A staged bead is
  never dropped: the trust store may have its attestation though the answer
  was lost, and a chain gives no row back.
- `TrustStore.applyAttestation` takes a write whatever becomes of its row. It
  answers with the chain's row, or, when the chain does not take it, keeps the
  write pending itself and answers null. The same request's write handed over
  again is the row it made. So a caller whose call failed makes it once more,
  through a stub it gets after the failure (`attest`), and
  `enqueuePendingAttestation`, which a caller had to reach once its write had
  failed, is gone.
- A handoff that has begun ends, though its caller has gone: the orchestrator
  gives the runtime its run to wait for (`waitUntil`).
- With `BEAD_STORAGE_BACKEND = "rsry"` the bead is rosary's, which shows it as
  it writes it. The orchestrator hands the attestation over once rosary has
  answered, so a gateway that ends, or loses rosary's answer, once rosary has
  written the bead leaves it without one. Threat model §11 row H.9 holds that
  open. (The amendment of 2026-12-27, below, withdraws the setting and closes
  the row.)

This is a transactional outbox, with one thing added: the record its message
speaks of is held back until the message is taken.

**Consequences.**

- A bead `bead_create` writes in cloister's own store under a lease is on a
  list, or found by a search, only once the trust store has its attestation or
  a pending one, whenever the gateway ends. An attestation names a bead its
  store shows or has staged.
- When the trust store takes nothing, the call is refused (-32603) and the
  message names the bead, which the store shows once a later hand-over
  succeeds. A client that asks again makes a second bead, as it did when the
  attestation failed after the bead's row was written.
- It costs no availability: a call already needs the trust store for its
  lease. A bead costs its store one more transaction, and a run of the alarm
  that mostly finds nothing to do.
- A run of the alarm may hand a bead over while its call still does. Each step
  is made once however often it is asked for, so neither waits for the other.

Rejected:

- An outbox alone, which shows the bead and queues its write beside it: a
  peer that reads the bead before the hand-over finds a gap.
- The attestation first, with nothing staged: the bead's store may then refuse
  the bead, and the chain keeps a row for one that does not exist.
- An intent kept in the trust store: to settle one left in doubt it would have
  to ask the bead's store, and core imports no feature
  ([ADR-0081](0081-cloister-is-a-core-drivers-and-features.md)).
- A success for a bead still staged: it names a bead no list holds.
- A mark on the row in `beads`: every read, and every one written later, has
  to leave marked rows out.

Threat model §8, and §11 rows H.8 and H.9. Tests:
`test/storage/bead-store-alarm.test.ts`,
`test/routes/bead-create-orchestrator.test.ts`, `test/trust-store.test.ts`,
`test/storage/pending-attestations.test.ts`,
`test/storage/trust-store-alarm.test.ts`,
`test/security/cross-do-recovery.test.ts`,
`test/security/orchestrator-rsry-mode-integration.test.ts` (gone with the
setting), `test/mcp-auth.test.ts`, and on the built gateway
`gen/test/emit-workerd-code.test.mjs`.

## Amendment 2026-12-27 — a call of a tool that writes in another's store is attested around the call (cloister-ca2582)

**Context.** The amendment before this one keeps a bead out of sight until the
trust store has its attestation. The gateway can do that in its own store
alone. A bead rosary keeps is shown as rosary writes it, so there the record
has to come before the call.

`BEAD_STORAGE_BACKEND = "rsry"` had `bead_create` make its bead in rosary, and
attested it once rosary had answered, by the digest of the bead the gateway
had asked for. Rosary's tool takes arguments of its own, so no call the mode
made of it could make a bead
([ADR-0033](0033-bd-substrate-binding.md), Amendment 3).

What the gateway can vouch for of a write another server makes is what that
server was asked and what it answered.

**Decision.**

- The `/mcp` route names the tools whose calls the gateway attests
  (`[[routes.mcp.attests]]`), whichever backend lists them. A declaration is
  refused that names a tool no backend of the route can list, one tool twice,
  or `bead_create`, whose attestation goes with its bead.
- A call of one that a lease admitted has two rows in its peer's chain:

  | `content_type` | Its content | Written before |
  |---|---|---|
  | `request/v1` | the request the lease signed | the tool's backend is asked |
  | `answer/v1` | the body the client is sent | the client is answered |

  BlobStore holds each content first. Their digests are the two that the
  answer's receipt commits to (`request_hash` and `body_hash`), so what a peer
  keeps of a call and what the gateway keeps of it name the same bytes.
  interlace-spec 0.2.0-draft DISCLOSURE.md §2.1 specifies the rows.
- The answer's row names the bead the answer names: the declaration says where
  the tool's value holds its id (`beadId`, a JSON Pointer). Where the value
  holds no text there the gateway logs it, and answers all the same, since the
  tool has run.
- The answer is attested whatever it says, a refusal as well as a result. Its
  row keeps the answer's origin set, the one its receipt digests
  ([ADR-0065](0065-receipts-carry-an-origin-set.md)).
- The declarations this repository ships name each tool a client asks to write
  a bead: the gateway's own `bead_update`, `bead_close` and `bead_comment`, and
  each of rosary's that writes one for its caller, `rsry_dispatch`,
  `rsry_decompose` and `rsry_run_once` among them. A test says of every other
  tool of the two that it writes none for its caller, so an upgrade of rosary
  that brings a tool fails until somebody has read what it does.
- Where the trust store takes the first row neither into the chain nor among
  the writes that wait, the tool is not asked and the call is refused
  (-32603). Where it takes the second neither way, the call is refused with a
  message that says the tool was asked, and names the bead.
- A call that has begun ends, though its caller has gone (`waitUntil`). A
  gateway that ends before the answer leaves the first row alone, which says
  what is known: the peer asked, and the record holds no answer.
- A write that waits is known by its request and its content. It was known by
  its content alone, which tells a peer's writes apart while each content is a
  bead's, whose bytes hold an id of their own. An answer's bytes may repeat.
  So the queue's key is `(peer_fp, content_hash, sig)`, and a store whose table
  has the key it was first made with moves its rows to one with this as it
  starts, in one transaction (`tellApartByRequest`).

This is a write-ahead record, with an answer to it: the intent is durable
before the act, and what came of it is durable before anybody is told.

**Consequences.**

- An attested tool writes nothing without a row that names the call, whatever
  ends when. Nothing is asked of the server behind it. Threat model §11 rows
  H.9 and H.10 held the two halves of this open.
- The rows say what was asked and what was answered. What that server then
  keeps is its own to show.
- `bead_update`, `bead_close` and `bead_comment` of cloister's own store are
  attested the same way, and their answers now name the bead. Each changes the
  bead's row in place ([ADR-0003](0003-content-addressed-bead-store.md),
  amended 2026-12-22), and until now no row told of the change.
- `attestationsForBead` answers a bead's creation and each attested change of
  it, whichever store holds the bead.
- BlobStore keeps the request and the answer of every attested call, so a
  declaration names tools that write. A disclosure page gives each row's
  request, and of an answer its digest alone.
- An attested call costs two puts and two rows more than one that is not.
- With the gate off there is no lease to attest by, so no row is written, as
  `bead_create` writes none.

Rejected:

- `bead_create`'s arguments mapped onto `rsry_bead_create`'s: a copy of another
  repository's schema, with no place for a bead's labels, its author or its
  priority 4, and a digest that is still not of rosary's row.
- One row, once the tool has answered: a gateway that ends before it leaves the
  write with none.
- The list read from the tools' own annotations. MCP has `readOnlyHint` be a
  hint, not to be acted on unless the server is trusted, and a tool that
  declares none counts as one that writes.
- Every call attested: the gateway would keep the answer of every read.
- A list on each backend: a route may reach one server through several, and a
  tool's name is the route's, as it is in a lease's scope.

Threat model §8, and §11 rows H.9 to H.13. Tests:
`test/routes/attested-call.test.ts`, `test/wire/json-pointer.test.ts`,
`test/manifest/runtime.test.ts`, `test/manifest/attested-tools.test.ts`,
`test/security/disclosure-attestation-smoke.test.ts`,
`test/bead-store.test.ts`,
`test/trust-store.test.ts`, `test/storage/pending-attestations.test.ts`,
`test/storage/trust-store-added-columns.test.ts`,
`test/storage/bead-store-alarm.test.ts`,
`test/spec/interlace-disclosure.test.ts`, and on the built gateway
`gen/test/emit-workerd-code.test.mjs`.

## See also

- [ADR-0003](0003-content-addressed-bead-store.md) — content-addressed
  bead store; this ADR cites it as the substrate-independence thesis
  and as the cross-DO consistency story for attestation writes.
- [ADR-0007](0007-interlace-substrate.md) — Interlace identity. The
  bolded transactional contract at line 154 is what motivated this
  ADR's defense of cross-DO consistency.
- [ADR-0010](0010-vault-and-bundle-clusters.md) — bundle/cluster
  primitives. TrustStore is the first concrete hypervisor-layer DO
  that this ADR formalizes.
- [ADR-0011](0011-hypervisor-bundle-boundary.md) — three-criterion test
  for hypervisor vs bundle layer. This ADR applies the criteria
  correctly to BeadStore (bundle) and TrustStore (hypervisor).
- 2026-05-09 adversarial review — `_agent_log/theoretical-foundations-analyst_2026-05-09_agent_log.md`
  (gitignored; transcript of the seven-attack adversarial review that
  drove this ADR's framing).
