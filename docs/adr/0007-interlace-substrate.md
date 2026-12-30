---
title: "ADR-0007: Interlace substrate — Signet leases, peer attestations, .well-known discovery (lease ≠ state)"
status: Accepted (substrate shipped 2026-05-09; bd7770/bdcbe7/c5c846/c614ae). Spec extracted to interlace-spec/0.1.0/ on 2026-05-10 (cloister-765132) — see vendor-neutral protocol docs + canonical test vectors at `interlace-spec/0.1.0/README.md`.
date: 2026-05-08
tags: [architecture, identity, attestation, capability, signet, interlace, ca, wasm, cloudflare]
supersedes_framing: [ADR-0001 §"notme JWT middleware on POST /mcp", ADR-0002 §"public face is unauthenticated in dev"]
threat_model: docs/security/threat-model.md
spec: interlace-spec/0.1.0/README.md
---

## Context

Cloister has a public face (MCP/JSON-RPC over HTTP/SSE), an internal IPC
seam (capnp ToolCall/ToolResult to cloister-companion per ADR-0005
amendment), and a backend wire (companion's choice per upstream — UDS,
capnp-RPC, leyline-net AEAD). What it does not have is a coherent story
for **who is allowed to call which tool**, **what evidence is left behind
when state changes**, and **how a peer discovers what cloister offers
without out-of-band configuration**.

ADR-0001 listed "notme JWT middleware on POST /mcp" as an open work item.
ADR-0005 deferred "authentication at the public face." Both punts have
aged. The Interlace protocol spec (Draft v0.2.0, May 2026) lays out a
peer-to-peer pattern that addresses all three concerns: Signet identity
+ ephemeral leases, bilateral attestation chains, `.well-known`
discovery. Reviewing the spec against cloister's current shape produced
three load-bearing reframings:

**1. WG ≈ CF Tunnel; CF anycast is the network.** Interlace §7 assumes
WireGuard tunnels per relationship with NAT traversal via Hyperswarm DHT
or libp2p relays. Cloister doesn't run a WireGuard userspace daemon —
workerd has no kernel access and the distroless apko image runs as uid
65532 with no NET_ADMIN. WARP is literally WireGuard managed by
Cloudflare; CF Tunnel is the asymmetric "origin → edge" variant. For
cloister↔backend in production the CF platform IS the network (anycast
in, Hyperdrive/service-bindings/`connect()` out). For off-platform
peers, CF Tunnel + WARP fill the WG slot with CF as the rendezvous, and
the off-platform peer does not need to run anything kernel-privileged
either. Userspace WG never lives inside cloister.

**2. Lease ≠ state.** Reading Interlace §6 ("every interaction = a
commit") at MCP rates explodes — `reparse` fires on every Edit; `lsp_*`
and `mache_*` are read-heavy. The right factoring separates the
**lease layer** (per-call authorization, cheap, ephemeral) from the
**state layer** (cluster boundary, durable, attested). Signet's
two-step model (master → ephemeral) was always shaped for this:
master attests *that the actor can mint leases for boundary X*; the
ephemeral *is* the lease for one call within X. Attestation lives at
state-boundary writes (`bead_create` / `bead_update` / `bead_close` /
`bead_comment`) — not on `lsp_hover` reads. This dissolves Interlace
§16-Q5 ("asymmetric interaction patterns") for cloister.

**3. notme is not on the hot path.** Signet verification is offline:
`crypto.subtle.verify(Ed25519, masterPubkey, certBytes, certSig)` plus
TTL/scope checks. Pure CPU, no I/O, no service-binding hop per request.
notme is touched only when an actor refreshes its lease (every 5 min,
by the actor — not by cloister). The verifier code is platform-portable
and falls out as the same artifact that runs in workerd, in
cloister-companion (Rust), in the `ll sign` CLI, and in any third-party
auditor. This is exactly Interlace's "third party verifies
non-interactively" property — it isn't a separate goal you bolt on.

The fourth observation is that **almost all the substrate already exists:**

- `notme/worker/src/signing-authority.ts` ships a `SigningAuthority`
  Durable Object holding the Ed25519 master ("Zero-copy: key is born in
  CF and never leaves"). This IS the Master CA per Interlace §5.1.
- `notme/worker/src/cert-authority.ts::mintBridgeCertPair` mints 5-min
  ephemeral certs signed by the master, with X.509 KeyUsage / EKU /
  custom-OID extensions. This IS Interlace §5.2 ephemeral certs.
- `notme/worker/src/auth/verify-proof.ts` does generic OIDC + X.509
  proof verification.
- `notme/worker/src/auth/dpop*.ts` do DPoP-style proof of possession
  (= Interlace §5.3).
- `notme/worker/src/revocation.ts` handles CA bundle epochs (= Interlace
  revocation per §5.1, §11.3).
- `ley-line/rs/crates/sign/` (`leyline-sign`) is `crate-type = ["cdylib",
  "staticlib", "rlib"]` with `wasm32-unknown-unknown` build cache
  present. CMS/PKCS#7 + X.509 + Ed25519 in pure Rust, used by
  `ll sign` (CLI) and slated for the notme worker via `notme/wasm/`
  (an empty slot waiting for the wasm32 artifact).

What's missing in cloister specifically: a route table entry for
`.well-known/interlace/`, a verifier middleware on POST /mcp wired to
the existing Master CA, a Durable-Object table that records
state-boundary attestations, a selective-disclosure read endpoint, and
a wasm32 emit of `leyline-sign`.

## Decision

Adopt Interlace as the identity / attestation / discovery substrate at
cloister's public face, factored along three axes — **lease**,
**state**, **discovery** — with a single shared crypto artifact under
all three.

### Three-axis factoring

```mermaid
flowchart TB
    subgraph lease ["lease layer — per-call (cheap, offline-verifiable)"]
        C1["caller"] -->|"POST /identity/lease<br/>(slow path: ~once/5min)"| NM["notme worker<br/>SigningAuthority DO"]
        NM -->|"Ed25519 ephemeral cert (DER)"| C1
        C1 -->|"POST /mcp<br/>Authorization: Signet &lt;cert&gt;<br/>X-Signet-Sig: &lt;sig&gt;<br/>(fast path: every call)"| CL["cloister<br/>verifyEphemeralCert (WASM, in-process, offline)<br/>+ scope ⊇ requested tool<br/>+ TTL bound"]
        CL --> ME["McpEdgeRoute → backends"]
    end

    subgraph state ["state layer — per state-boundary write"]
        ME -.->|"on bead_create / update / close / comment"| PA["BeadStore DO<br/><b>peer_attestations</b><br/>(peer_fp, seq, prev_self_ref,<br/>prev_peer_ref, content_hash,<br/>scope, cert, sig)"]
    end

    subgraph discovery ["discovery layer — static, manifest-derived"]
        PEER["any peer"] -->|"GET /.well-known/interlace/index.json"| WK["cloister<br/>synthesized at boot from<br/><b>cloister.capnp</b><br/>(capabilities + scopes +<br/>actor + policy + tunnel hint)"]
    end
```

### What each layer owns

**Lease layer.** Every authenticated request to POST /mcp carries a
Signet ephemeral cert + a request signature. Verification happens
in-process via the WASM-compiled `leyline-sign` against a pinned
`INTERLACE_MASTER_PUBKEY` env binding. Auth is **always-on** in
production wrangler/apko — there is no `INTERLACE_DEV_BYPASS`. Dev
workflow uses `notme` to mint short-lived dev certs against a real
master, exercising the same path.

Scope derivation (0.1.0's, replaced by the amendment of 2026-12-23, "one
scope grammar", below):

- `tools/list` → `tools:list` (always allowed for any valid cert)
- `tools/call name=<X> args=<Y>` → `<X>:<repo-or-resource>` (e.g.
  `bead_create:/repos/rosary`)
- Mismatch between cert scope and derived scope → `403 -32002
  scope_denied`

The cert-mint endpoint is a narrow reshape of notme's existing
`mintBridgeCertPair`: single signing cert, scope and peer-fingerprint
pushed into the existing custom-OID arc (`1.3.6.1.4.1.99999`).

**State layer.** The BeadStore Durable Object grows a
`peer_attestations` table:

```
peer_fingerprint TEXT    NOT NULL
seq              INTEGER NOT NULL
prev_self_hash   TEXT
prev_peer_ref    TEXT
content_hash     TEXT    NOT NULL
content_type     TEXT    NOT NULL
scope            TEXT    NOT NULL
cert             BLOB    NOT NULL
sig              BLOB    NOT NULL
created_at       INTEGER NOT NULL
PRIMARY KEY (peer_fingerprint, seq)
```

Rows are written **only on state-boundary mutations** (bead_create,
bead_update, bead_close, bead_comment), inside the same SQL transaction
as the underlying state change. Read-only / lease-only calls (lsp_*,
mache_*, get_overview, etc.) leave no row — the lease check is
sufficient.

`prev_self_hash` is the chain hash of this actor's previous attestation
across all peers. `prev_peer_ref` is the last seq the peer wrote, taken
either from the peer's request envelope or from the peer's disclosure
endpoint. Genesis row for a new `(actor, peer)` pair sets
`prev_peer_ref = NULL` and `content_hash = sha256(<peer's
.well-known/interlace/index.json at first contact>)`.

Selective disclosure is `WHERE peer_fingerprint = ?` — SQL row-level
scoping plays the role of Interlace's
`refs/interlace/peers/<fingerprint>` git-ref isolation (§9.2). A
GET /interlace/peers/{fingerprint} endpoint streams that filtered view
plus the master pubkey, so a third party can verify offline without
seeing the actor's other relationships.

**Discovery layer.** A new EdgeRoute serves
`GET /.well-known/interlace/index.json`. The body is synthesized at
boot from the typed manifest module (`src/generated/manifest.ts`,
compiled from `cloister.capnp`). Adding a `policy` block and an `actor`
block to the schema makes the manifest the single source of truth for
the discovery doc — capabilities, scopes, max_cert_lifetime, pinned
fingerprint, optional tunnel endpoint.

### Single shared crypto artifact

`leyline-sign` compiles to wasm32 and lands at `notme/wasm/`. The same
WASM module is consumed by:

- notme worker (replaces or augments `auth/verify-proof.ts`)
- cloister worker (`src/wire/signet-verify.ts` is a thin TS wrapper)
- cloister-companion (Rust, native crate dep)
- `ll sign` CLI (Rust, native crate dep)
- third-party auditors (any WASM host — browser, Wasmtime, etc.)

This is the concrete substrate-portability proof that ADR-0009
(compute-substrate portability) was reaching for: same crypto bytes,
identity-portable across V8 / Wasmtime / native Rust / unikernel /
Firecracker.

### What the spec calls for vs what we adopt

| Interlace spec (§) | Cloister adoption |
|---|---|
| Master keypair (§5.1) | `SigningAuthority` DO (✓ shipped) |
| Ephemeral cert (§5.2) | `mintBridgeCertPair` reshaped → `/identity/lease` |
| PoP (§5.3) | request-sig header verified by WASM (`X-Signet-Sig`) |
| `.well-known/interlace/` (§4.1) | new EdgeRoute, body from cloister.capnp |
| mDNS / DHT (§4.2) | n/a — CF anycast is the rendezvous |
| Bilateral chain (§6) | `peer_attestations` DO table, write-on-state-change |
| Genesis attestation (§6.5) | first row per (actor,peer); content_hash = peer's `.well-known` |
| Concurrency / diamond DAG (§6.3) | natural — SQL doesn't enforce single-parent |
| Divergence detection (§6.4) | `/interlace/peers/{fp}/divergence` endpoint |
| `refs/interlace/peers/<fp>` selective disclosure (§9.2) | SQL row-level scope on read endpoint |
| WireGuard tunnels (§7) | **not adopted** — CF Tunnel / WARP for off-platform peers |
| Hyperswarm DHT NAT traversal (§7.4) | **not adopted** — CF anycast |
| Epoch rollups (§9.4) | couples to ADR-0003 Phase 2 (deferred) |
| Per-actor CA (§10) | `SigningAuthority` DO (✓ shipped) |
| Revocation (§5.1, §11.3) | `revocation.ts` epoch bundle (✓ shipped) |

## Mapping to existing infrastructure

| Sigstore | Interlace | Cloister stack |
|---|---|---|
| Fulcio (CA) | per-actor local CA | `SigningAuthority` DO in notme |
| Rekor (log) | bilateral git chain | `peer_attestations` DO table in cloister |
| Cosign | `interlace` CLI + git trailers | `leyline-sign` WASM + `ll sign` CLI |
| OIDC bridge | Signet authority | `auth/verify-proof.ts` in notme |
| CT replication | git mirroring | per-peer scoped read endpoint |

Cloister sits in the same ecosystem position k8s does, minus the
networking and load-balancing layer. ADR-0008 covers the LB layer;
ADR-0007 (this doc) covers identity / attestation / discovery; the
networking is the CF platform.

## Consequences

**Positive:**

- **The ADR-0001 auth work item closes.** No JWT middleware — Signet
  cert middleware, sharing the same Master CA notme already ships.
- **No reimplementation of CMS/X.509/Ed25519 in TypeScript.** The
  `leyline-sign` Rust crate becomes the single source of truth via
  WASM; one audit surface, not two.
- **Third-party verification falls out for free.** The verifier is
  platform-portable; any auditor with the master pubkey can replay the
  chain. This is Interlace's central property and we get it without
  extra work.
- **Implementation budget is small** — ~400 LOC across the three
  layers, plus the wasm32 build target in ley-line. Most of the heavy
  crypto is already shipped.
- **No notme hot-path coupling.** Lease verification is offline. notme
  can be down between mints; cloister keeps serving until existing
  leases expire.
- **k8s parallel becomes literal.** ConfigMap = `cloister.capnp`,
  Service = EdgeRoute, Deployment = workerd + bundle, StatefulSet =
  Durable Objects, Secret/SA = notme + Signet ephemeral cert, RBAC =
  cert scope ⊆ tool scope. The 20% missing was networking + identity;
  CF platform fills the first, this ADR fills the second.

**Negative / risks:**

- **Always-on auth is a real boundary.** Any broken dev workflow
  surfaces immediately. We accept this trade — silent dev bypass in
  prod is a worse failure mode.
- **The `leyline-sign` wasm32 build is gating.** Until that artifact
  lands, cloister can't run the new middleware. Phase ordering matters.
- **Cross-epoch interlock is unsolved.** When `SigningAuthority`
  rotates an epoch (per `revocation.ts`), peer chains referencing the
  old epoch need a migration story. Tracked as an open question; couples
  to ADR-0003 Phase 2.
- **Revocation propagation is unsolved.** When notme bumps an epoch,
  how do third parties learn? Push over SSE? Polling the `.well-known`
  endpoint? Out of scope for this ADR; design note to follow.
- **Off-platform deployment story is documentation-shaped.** CF Tunnel
  works today; the `cloudflared` sidecar in apko is opt-in, not default.
  Self-hosted deployments without an existing CF account need a
  fallback (separate bead).

**Out of scope for this ADR:**

- **Load balancing / companion pool** — separate primitive, separate
  ADR (cloister-be29e6 → ADR-0008). Interlace is bilateral and
  pool-unaware; coupling LB into the trust layer is wrong.
- **Compute substrate portability** — separate ADR (cloister-be90ad →
  ADR-0009). The `leyline-sign` WASM emit is one worked example, but
  the broader substrate dimension is its own decision.
- **Authentication at the cloister↔companion seam** — per ADR-0005
  amendment, that hop is IPC inside the trust boundary; no auth needed.
- **Multi-party Session Lead model** (Interlace §13.1) — not v1; punt
  until there is a concrete N-party use case in the constellation.

## Work items

Tracked under decade `interlace-substrate`:

- [ ] **ley-line-c764c6** — Compile `leyline-sign` → wasm32, emit to
      `notme/wasm/`. Gating dependency.
- [ ] **notme-bd2a72** — Reshape `mintBridgeCertPair` into
      `POST /identity/lease` with `{scope, peer}` extensions on the
      existing custom-OID arc.
- [ ] **cloister-bd5241** — Thin TS wrapper over the WASM verifier
      (`src/wire/signet-verify.ts`).
- [ ] **cloister-bd7770** — POST /mcp (and GET /mcp upgrade) lease
      middleware, always-on. Cert in `Authorization: Signet`,
      sig in `X-Signet-Sig`. Replay defense via nonce window.
- [ ] **cloister-bd9b5f** — `GET /.well-known/interlace/index.json`
      EdgeRoute, body from `cloister.capnp`. Add `actor` and `policy`
      blocks to the schema.
- [ ] **cloister-bdcbe7** — `peer_attestations` table on BeadStore DO;
      writes on state-boundary mutations only.
- [ ] **cloister-bdef0c** — `GET /interlace/peers/{fingerprint}`
      selective-disclosure endpoint plus `/divergence` sibling.
- [ ] **cloister-bf0913** — CF Tunnel / WARP deployment doc + optional
      `cloudflared` sidecar in apko.

Phase ordering: ley-line wasm emit gates the cloister verifier and the
notme lease verifier. Once the WASM artifact exists, notme + cloister
work can fan out in parallel.

## Amendment 2026-05-08 — theoretical-foundations audit

After Proposed status landed, ran a fundamental-correctness audit against
the source spec (`interlace-protocol-spec.md` Draft v0.2.0), the existing
notme + `leyline-sign` codebases, and the companion ADRs (0001-0006).
Five findings — three critical, two sub-critical. **Verdict: sound enough
to ship with three additions, not a redesign.** Decisions baked into this
amendment; corrective beads tracked under decade `interlace-substrate`.

### Findings and decisions

**1. The pinned master pubkey is revocation-blind. — DECISION: read the
epoch bundle.**

Original framing (line 269) claimed "notme can be down between mints" as
a positive. notme's own verifier reads the live `CABundle` from KV
(`revocation.ts:223`) and rejects `epoch_mismatch` against the cert's
epoch OID (`1.3.6.1.4.1.99999.1.4`, `cert-authority.ts:267`); revocation
propagation is bounded to `BUNDLE_MAX_AGE_MS ≈ 5 min`. Cloister's
verifier as originally specified inherited none of that.

**The amended contract:** cloister's lease middleware MUST fetch the
notme CA bundle on a refresh interval not exceeding 4 minutes (one minute
inside `BUNDLE_MAX_AGE_MS`). Bundle is read via service binding to notme
(`env.NOTME` Fetcher; intra-process, unforgeable, no network hop).
Per-instance cache. The verifier itself remains a pure-crypto WASM
call; the middleware passes the current bundle epoch in and rejects
`epoch_mismatch`. **"Notme down between mints" is qualified:** the
runtime tolerates notme outages up to one bundle TTL; beyond that, fail
closed.

This bounds the worst-case acceptance window for a revoked master to
the bundle TTL — same guarantee notme itself provides. Tracked as
`cloister-e195ea`.

**2. Read-side amnesia breaks §13.2. — DECISION: add per-peer lease
counter.**

The original `peer_attestations` table is write-on-state-change only.
A peer who only invokes `lsp_hover` / `mache_search` / `bead_search`
leaves zero rows. Spec §13.2 (Mutual Assured Accountability) requires
silence to be evidence — the absence of a chain on one side is
cryptographic proof of misbehavior. Write-on-state-change makes
"silence on reads" indistinguishable from "we never interacted," and a
malicious peer can rewind the relationship to zero.

**The amended schema:** add a second table, `peer_lease_counters`,
with one row per peer (not one per call) and a hash-chained counter
updated on every authenticated request:

```
peer_lease_counters (
  peer_fingerprint TEXT PRIMARY KEY,
  seq              INTEGER NOT NULL,
  last_chain_hash  TEXT NOT NULL,    -- sha256(prev_chain_hash || cert_fp || nonce || ts)
  last_cert_fp     TEXT NOT NULL,
  updated_at       INTEGER NOT NULL
)
```

Single SQL UPDATE per call inside the verifier middleware, after cert
verification succeeds. Selective disclosure now exposes both tables for
a peer; divergence detection compares both sides' counter chains and
attestation logs.

This restores §13.2 over read-heavy traffic at the cost of one row-write
per request — well within DO write budget. Tracked as `cloister-e1d54e`.

**3. `prev_self_hash` global-vs-per-peer contradiction. — DECISION:
per-peer. Rename to `prev_self_ref`.**

Original prose (line 181-182) described `prev_self_hash` as the chain
hash of this actor's previous attestation across all peers (global). The
mapping table (line 188-191) claimed equivalence to git
`refs/interlace/peers/<fp>` isolation (per-peer). Both can't be true; a
globally-chained value disclosed to peer B reveals hash sequences
influenced by writes on peers/<C>'s chain, breaking §9.2 "selective
disclosure without revealing existence of other relationships."

**The amended schema renames `prev_self_hash` → `prev_self_ref` and
makes it per-peer.** Lookup becomes `WHERE peer_fingerprint = ? AND
seq = current - 1`. Selective disclosure is intact. Tracked as
`cloister-e207d7`.

**4. `leyline-sign::cms.rs` hardcodes signingTime. — DECISION: omit
signingTime in v1; reintroduce later only with a documented WASM
contract.**

`ley-line/rs/crates/sign/src/cms.rs:256-262` returns the literal
`b"250101000000Z"`. The function comment admits "Fixed time for
deterministic output in tests." Once the wasm32 build of `leyline-sign`
publishes to `notme/wasm/`, every cert ships frozen at 2025-01-01 forever
and spec Appendix B step 2 (`cert.not_before ≤ attestation.timestamp ≤
cert.not_after`) becomes trivially true.

**Spec adoption is amended:** in the cloister adoption, signingTime in
CMS SignedAttributes is omitted. RFC 5652 §5.3 makes it an unauthenticated
useful-attribute; legal to skip. Temporal binding is enforced via the
attestation row's `created_at` (server timestamp at write) compared to
the cert's `not_before` / `not_after` extensions — these are signed by
the master and bound at mint time. The `peer_lease_counters.updated_at`
similarly anchors the lease layer.

If a future revision wants signingTime in CMS, the WASM contract must
be: `js_sys::Date::new_0().get_time()` in V8, `wasi:clocks/wall-clock`
in WASI hosts, `SystemTime::now()` native. Cargo feature flags per
target. Tracked as `ley-line-e25413` — must land before the wasm32
artifact publishes.

**5. Genesis hash moves under `cloister.capnp` regeneration. —
DECISION: genesis is advisory.**

Anchoring genesis to `sha256(<peer's .well-known/interlace/index.json>)`
made the first-contact body's bytes part of the chain. The body is
synthesized at boot from `cloister.capnp`; any capability addition,
scope rename, or `actor` block edit changes the hash and silently
triggers divergence-detection false-positives on existing peers.

**The amended divergence model:** the genesis row records the body hash
at first contact, but divergence detection skips genesis row matching.
Genesis becomes "we both observed each other at this snapshot" without
a strong content invariant. Snapshot-per-epoch machinery (the spec-
aligned answer) is deferred — manifest changes are operational and rare,
and the cost of false-positive divergence is operational, not
cryptographic. Tracked as `cloister-e29308`.

### What changes vs the original ADR

| Surface | Original | Amended |
|---|---|---|
| Lease verifier | pin `INTERLACE_MASTER_PUBKEY`, fully offline | pin pubkey + read CA bundle on 4-min refresh; epoch-aware |
| Hot path | "no notme coupling" | notme tolerated down for ≤ bundle TTL; beyond that, fail closed |
| `peer_attestations` | only writes | + `peer_lease_counters` table, UPDATE per call |
| Spec §13.2 mapping | "rows are §13.2 evidence" | rows + counter chain are §13.2 evidence |
| `prev_self_hash` | global chain | renamed `prev_self_ref`, per-peer chain |
| Spec §9.2 mapping | "SQL row-level scoping ≡ git ref isolation" | true after rename |
| CMS `signingTime` | implicit (assumed live) | omitted; temporal binding via `not_before`/`not_after` + row `created_at` |
| Genesis attestation | content-addressed strict | advisory; divergence skips genesis |

### Wave plan for parallel implementation

The audit reshapes dependencies enough that the wave graph is worth
documenting explicitly so beads can dispatch in parallel:

```mermaid
graph LR
    subgraph d0 ["Day 0 — no upstream, fully parallel"]
        E25["ley-line-e25413<br/>cms.rs signingTime fix"]
        BF09["cloister-bf0913<br/>CF Tunnel deployment doc"]
        BD9B["cloister-bd9b5f<br/>.well-known/interlace/<br/>+ capnp schema"]
    end

    subgraph w1 ["Wave 1 — gate on Day 0"]
        C764["ley-line-c764c6<br/>wasm32 emit"]
        BDCB["cloister-bdcbe7<br/>peer_attestations table"]
        E1D5["cloister-e1d54e<br/>peer_lease_counters table"]
        E293["cloister-e29308<br/>genesis advisory marker"]
    end

    subgraph w2 ["Wave 2 — gate on Wave 1"]
        BD52["cloister-bd5241<br/>TS verifier wrapper"]
        BD2A["notme-bd2a72<br/>/identity/lease endpoint"]
        BDEF["cloister-bdef0c<br/>disclosure endpoint"]
        E195["cloister-e195ea<br/>middleware revocation read"]
    end

    subgraph w3 ["Wave 3 — terminal"]
        BD77["cloister-bd7770<br/>lease middleware<br/>(merges all the lease-layer pieces)"]
    end

    E25 --> C764
    C764 --> BD52
    C764 --> BD2A
    BDCB --> BDEF
    BD52 --> BD77
    E1D5 --> BD77
    E195 --> BD77
```

File-overlap detection in rsry serializes within a wave where beads
share files (e.g. `lease-middleware.ts` is touched by `bd7770` and
`e195ea`); cross-wave parallelism is the gating constraint. Audit
beads have been redistributed across the existing surface threads
(`identity-lease`, `attestation`, `discovery`) rather than living in a
single `audit` thread, so dispatch can fan out.

### What was wrong in the original framing

Two over-statements:

1. **"No notme hot-path coupling"** (line 269) was wrong by 5 minutes.
   Verification of cert *signature* is offline (pure crypto against
   pinned pubkey, true). Verification of cert *currency* (epoch) is
   not — it needs the live bundle. The amended verifier reads the
   bundle on a 4-min cycle; this is still effectively offline for the
   overwhelming majority of requests but bounds revocation propagation
   to ≤5min worst case. The amended phrasing: "notme is on the cool
   path, not the hot path."

2. **"Every state-write attests" was correct but too narrow.** The
   spec assumes every interaction attests; we coarsened to state-only
   without flagging the §13.2 weakening. The lease counter restores
   the property at the cost of one row-update per call — a cost that
   was always available, just unbudgeted.

Neither over-statement was load-bearing for the framing; both are
fixable in a single amendment without touching the three-axis
factoring, the Sigstore parallel, or the WASM-as-shared-artifact
decision.

### Out of scope (still)

- Snapshot machinery for genesis hashes (deferred; advisory genesis
  is sufficient for v1).
- Migration story for cross-epoch interlock when notme rotates an
  epoch (still couples to ADR-0003 Phase 2).
- Push-based revocation propagation; the 4-min bundle poll is the
  v1 answer.

## Amendment 2026-05-11 — interoperability with OIDC / Fediverse / Nostr (cloister-c9922f)

Cloister's identity surface — `actor.fingerprint`,
`master_public_key`, and the capability set declared in
`cloister.capnp` — is now published under three additional standard
wire formats alongside `/.well-known/interlace/index.json`:

| Format | Path | Bridges to |
|---|---|---|
| OIDC discovery + JWKS | `/.well-known/openid-configuration` + `/.well-known/jwks.json` | Any OAuth2/OIDC client. "Log in with $cluster". |
| WebFinger (RFC 7033) | `/.well-known/webfinger?resource=acct:cluster@host` | Mastodon / Fediverse identity discovery. |
| Nostr NIP-05 | `/.well-known/nostr.json?name=cluster` | Nostr clients. |

Plus a minimal `client_credentials` OAuth2 token endpoint at
`/oauth/token` that mints JWTs signed by the master via the existing
NOTME service binding (notme's `SigningAuthority` owns the master
private key; cloister never sees it). Implementation lives in
`src/routes/well-known-identity.ts`; route kind
`wellKnownIdentityBridge` in `manifest/cloister.capnp` @7.

Three things worth noting:

1. **No placeholder identity.** All four formats project the same
   bytes — `manifest.actor.fingerprint` for `kid`/`subject`/`kty=OKP`,
   the master pubkey bound at `env[actor.pubkeyBinding]` for the JWK
   `x` and the NIP-05 hex pubkey. No new env knobs, no parallel key
   material. If `actor.fingerprint` is empty (Interlace discovery
   disabled), every bridge format also 404s — symmetric with
   `WellKnownInterlaceRoute`.

2. **JWT signing delegates to notme via the existing service
   binding.** The contract is `POST /internal/sign-jwt` returning
   `{signature}`. Same trust posture as `/internal/ca-bundle` — the
   master private key never leaves notme; cloister forwards the
   signing-input bytes and assembles the JWS compact form locally.
   503 when notme is unreachable.

3. **CORS posture differs by spec.** WebFinger (RFC 7033 §5) and
   NIP-05 (§"Allowing access from JavaScript apps") both REQUIRE
   wildcard CORS so browser-based clients can read the response;
   OIDC discovery and JWKS use `cache-control: public, max-age=300`
   only. The bridge handler is the only place in cloister that emits
   `Access-Control-Allow-Origin: *` — the rest of the surface is
   authenticated and explicitly origin-scoped via ALLOWED_ORIGINS.

This does not change the §13.2 chain accounting or the threat-model
surface; the bridge routes do not advance peer chains or write to
TrustStore. They project the same identity surface in additional
formats so cloister becomes discoverable by the wider identity
ecosystem.

## Amendment 2026-12-22 — the lease chain folds the timestamp the caller signed (cloister-ca2582)

The lease counter's chain is what a peer reconstructs from the requests
it sent and compares with the actor's: finding 2 of the 2026-05-08
amendment ("divergence detection compares both sides' counter chains"),
threat model §7.7, and the spec's reference implementation
(`interlace-spec/0.1.0/ref-impl-py/interlace/lease.py`). Spec §4.1
folds `nonce_b64`, "same value as in the header", and `ts_str`, decimal
Unix-ms, without saying whose clock. The spec's vectors say whose: the
genesis observation in `test-vectors/lease-counter.json` is the request
of `test-vectors/lease-envelope.json`, its nonce and its timestamp,
under the cert that binds the key that signed it.

The lease middleware folded the gateway's clock at the moment it
verified the request. A peer knows the timestamp it signed, not that
clock, so it could reconstruct no step.

**Decision.** The chain folds the `X-Signet-Ts` the caller signed (spec
§3.1), which the header parse reads only as the decimal text of its
value, so the chain folds the text the caller sent. `updated_at` and
the replay ledger's `ts_ms` keep the gateway's clock: `updated_at`
anchors the lease layer in the actor's time (finding 4), and the
ledger's retention is measured on the gateway's clock. The clock-skew
bound (spec §3.4 step 2, threat model T.1) holds the two within 60 s of
each other.

**Consequences.**

- A peer reconstructs each step from what it sent: the spec's envelope
  request, verified 5 s after it was signed, leaves the spec's genesis
  hash (`test/routes/lease-middleware.test.ts`).
- The timestamps a chain folds are the caller's, so they need not
  increase from one step to the next: `seq` orders the steps, and
  `updated_at` places the latest in the actor's time.
- A row written before this amendment folded the gateway's clock. It is
  not rewritten, and its chain continues from the head it holds.
- Disclosure does not carry the counter chain (spec §5.1 has no record
  type for it). This amendment changes what the chain folds, not what
  is disclosed.

Spec: `interlace-spec/0.1.0/README.md` §4.1 and erratum 4.

## Amendment 2026-12-22 — the lease signs the body's bytes (cloister-ca2582)

Spec §3.2 signs "the raw request body", after four fields of text. The
gateway's lease-gated routes read the body as text and verified the
signature over its UTF-8 encoding, and the harness shim signed and sent
the text it read. Decoding replaces each byte UTF-8 does not read with
U+FFFD, so for a body that is not UTF-8 the bytes verified differed from
the bytes the request carried: such a body, an OCI blob for one, was
refused at the gateway or changed by the shim, and the vault forwarded
the bytes it received, not the ones it verified. The
vault's receipt took the body's size from its `Content-Length`, and 0
when the request had none.

**Decision.** A lease-gated route reads the body once, as bytes, and the
lease verifies those bytes (`canonicalRequestBytes`,
`src/wire/lease-envelope.ts`). What the route does with the body, it
does with them: the MCP edge dispatches their text, the token endpoint
reads its form from their text, the OCI registry stores them, and the
vault forwards a request made from them and counts them (`carrying`,
`src/routes/vault-proxy-route.ts`). A route reads their text as
`request.text()` read it (`bodyText`, `src/wire/body-text.ts`, held to
workerd's `text()`, which keeps a leading byte order mark), so what the
MCP edge dispatches and the form the token endpoint reads are as they
were. The harness shim signs the bytes the harness sent, and sends them
on. A `GET` or `HEAD` body is empty.

*Amended 2026-12-28:* the gate reads the body, once it admits the
certificate, and hands the route the bytes it verified
([ADR-0053](0053-lease-gate-authority-resolution.md)).

**Consequences.**

- The lease covers what the route acts on, whatever its bytes: a blob
  pushed under the lease gate verifies, and so does a compressed body
  sent through the vault.
- A receipt's `requestSizeBytes` is the body's length, with or without a
  `Content-Length`, as credential-isolation/v1 has it: "the body's
  serialized size"
  (`leyline-schema-spec/credential-isolation/v1/wire/receipt-commitment.md`).
- A caller that signs a decoded copy of its body, not the bytes it sends,
  verifies only where the two are the same bytes, as they are for UTF-8
  with no byte order mark.

Spec: `interlace-spec/0.1.0/README.md` §3.2 and erratum 5.

## Amendment 2026-12-23 — one scope grammar (cloister-ca2582)

Spec 0.1.0 §3.3 writes a scope as text: `*`, `<tool>:<target>` or
`tools:list`. The gateway derived the text a request needed:
`<name>:<repo>` or `<name>:*` for a call of the tool `<name>`, `tools:list`
and `server:discover` for those two methods, `unknown:<method>` for every
other method (each notification's, and the vault proxy's `vaultProxy`), and
`disclosure:<fp>` for a disclosure read. A certificate's scope covered it
when the two were equal, when it was `*`, or when it ended in `:*` and the
request's began with what came before. The token endpoint read the scope it
was asked for as text, and a bundle token's scopes covered a need by the same
prefix rule.

Read as text, a scope has no structure a recipient can read: where one part
ends, and which surface it names, depend on how its values are spelled. A
method that acts on nothing a scope names, `initialize` and every
notification among them, still needed a scope that names it, and a call
through the vault needed one scope whatever its service, so no lease could be
held to one service there.

**Decision.** One grammar reads every scope (`readScope`,
`src/routes/lease-scope.ts`). A scope is `*`, or a kind and that kind's fixed
number of components: `tool:<name>:<target>`, `disclosure:<peer>`,
`oci:<operation>:<repository>` and `vault:<operation>:<service>`. A component
is `*` or a value, written one way: its UTF-8, with each octet that is
unreserved (RFC 3986 §2.3) or `/` as itself and every other one
percent-encoded with uppercase hex, so equal texts are equal scopes. A scope
covers a need of its kind when each of its components is `*` or the need's,
and `*` covers every scope. Each surface states what a request needs: a
`tools/call` needs `tool:<name>:<repo>`, with `*` at a place whose value the
call does not carry as text; every other MCP request and every notification
needs a valid lease alone; a disclosure read needs `disclosure:<fp>`; an OCI
push `oci:write:<repository>`; and a call through the vault
`vault:proxy:<service>`, ADR-0047's vocabulary. The token endpoint reads the
scope it is asked for by the grammar (ADR-0086), and a bundle token's
space-separated scopes are each read by it, one it does not read granting
nothing. A certificate whose scope does not read is refused as unauthenticated
(`-32001`), whatever the request needs.

**Consequences.**

- Any valid lease lists the tools, discovers the server, initializes, pings
  and sends a notification (SCOPES.md §4.1), and a lease can be held to one
  service through the vault.
- A 0.1.0 scope other than `*` does not read, so a certificate that carries
  one admits nothing until its scope is minted again in the grammar:
  `<name>:<repo>` is `tool:<name>:<repo>`, and a disclosure scope spells the
  fingerprint's colon `%3A`. The golden certificates in
  `test/wire/fixtures/cert-chain.ts`, shared with LLO, keep their 0.1.0
  scopes. A test that needs a narrower scope mints a certificate when it runs
  (`testAuthority`, `test/helpers/lease-cert.ts`), laid out as the golden
  ones are, which a test holds byte for byte.
- A refusal is logged with the need's text, and with none for a request that
  needs a valid lease alone (ADR-0085).
- A certificate carries one scope, so a workload whose requests need scopes
  of two kinds holds `*`: a harness run calls the gateway's tools and the
  vault, and a run's authority issues it `*`
  (`cli/lib/harness/dev-authority.mjs`). Whether a certificate may
  carry a list of scopes is open (SCOPES.md §10).

Spec: `interlace-spec/0.2.0-draft/SCOPES.md`, with its vectors
(`test-vectors/scopes.json`), which `test/routes/lease-scope.test.ts` runs.

## Amendment 2026-12-23 — every lease-gated route signs its answers (cloister-ca2582)

RECEIPTS.md §2.6 has an actor emit a receipt on every 2xx authenticated
response, an authenticated read included, and owe none for a constant-time
404. Four routes admit a request by a lease: `/mcp`, the disclosure endpoint
(`GET /interlace/peers/{fp}`), the OCI registry's writes, and the vault's
credential-isolation proxy. `/mcp` signed its answers, through a step of its
own; a disclosure page and a write's answer carried no receipt, so a peer that
holds the gateway to §2.6 treats each as failed.
*(Amended 2026-12-23: a fifth admits one too, the identity bridge's token
endpoint, `POST /oauth/token`, whose client authentication is the caller's
lease (ADR-0086). It answers through the same function: the 200 that carries
a token is signed, and a refusal is not.)*

**Decision.** One function signs a lease-gated answer, `receiptedAnswer`
(`src/routes/receipt-emitter.ts`), and every route that signs answers through
it. It takes the answer and the lease the gate verified, and signs a 2xx
answer over its status, its bytes and the request the lease signed (§2.1,
§5), with the time it signs (amended below, 2026-12-23). It returns the answer unchanged when no lease admitted the
request (the gate is off, ADR-0053), when no signer is configured (§8.2), and
for any other status, before it asks a signer anything. The disclosure
endpoint signs each page it serves and no 404, so every 404 stays the same
bytes (threat model §9). The registry runs each request of a push behind
the gate (`gatedPush`), so whatever one answers passes through the function: a
session opened (202), a chunk appended (202), a session asked after or ended
(204), a blob (201), a manifest (201).

The vault's proxy verifies a lease and signs none of its answers yet. It
streams the upstream's answer back as it arrives (credential-isolation/v1,
`proxy-envelope.md`), and a receipt that commits to the body can be written
only once the whole body is read; credential-isolation/v1 names the same
header as the audit receipt of its own committed fields
(`receipt-commitment.md`) and leaves its encoding and signature unspecified.
Which receipt the header carries is that spec's to say, and
`test/routes/vault-proxy-reserved-headers.test.ts` records that the route
writes none.

**Consequences.**

- A disclosure page and a registry write's answer carry a receipt a peer
  verifies as it does one from `/mcp`: the same commitment, the same signer.
- A failure to sign is logged under the route's name (`attach_receipt`), and
  the answer goes out whole and unsigned. Peers may ignore a receipt in §8.2's
  phase; once they enforce (§8.3) they treat such an answer as failed.
- No actor keeps the read-receipt log §2.6 describes yet, so a disclosure
  page's receipt is kept only by the peer that reads it.

Spec: `interlace-spec/0.2.0-draft/RECEIPTS.md` §2.6, whose status note says
which answers cloister signs.

## Amendment 2026-12-23 — a receipt's time is when it is signed (cloister-ca2582)

RECEIPTS.md §2.1 wrote a commitment's `timestamp_ms` as "unix milliseconds at
admission", and §2.2.1 step 12 had a peer hold it within ±300 s of its own
clock as the answer arrived. The gateway wrote the gate's clock, read before
it admitted the request, and an answer takes as long as it takes to make: a
proxied tool runs as long as its upstream does. So the receipt for an answer
that took longer than five minutes failed a peer's check. notme's delegated
signer holds a commitment's time within 300 s of its own clock as it signs
(`notme:worker/src/receipts/commitment.ts`, `MAX_TIMESTAMP_SKEW_MS`), so it
refused to sign that answer, which went out unsigned. And §2.7 reads the time
as when a receipt was signed.

**Decision.** `timestamp_ms` is the time the gateway signs the commitment,
read from its clock as it builds the commitment, once the answer is whole
(`attachReceipt`, `src/routes/receipt-emitter.ts`). The request's own time is
its `ts`, which the request's canonical bytes hold and `request_hash` commits
to, so a receipt says both when the request was made and when it was
answered. It is a signed statement's issuance time, as JWT's `iat` (RFC 7519
§4.1.6) and HTTP Message Signatures' `created` (RFC 9421 §2.3) are, and the
time §2.7 reads. A route passes no time to `receiptedAnswer`: the previous
amendment said it took the gate's clock for `timestamp_ms`, and that sentence
is edited to say what it takes.

A verifier holds the time to the request and to its own clock by the lease's
skew bound, `MAX_CLOCK_SKEW_MS` (60 s, interlace-spec 0.1.0 §3.4 step 2). The
gate admits a request only with its clock within the bound of the request's
`ts`, and the gateway signs after it admits, so the receipt's time is no
earlier than `ts` less the bound. The same check holds the gateway's clock no
more than the bound ahead of the peer's, and the answer arrives after it was
signed, so the time is no later than the peer's clock as it arrives plus the
bound (RECEIPTS.md §2.2.1 step 12, amended). An auditor holds no clock that saw the answer arrive, and checks the
lower bound alone (§2.2.2). Both verifiers read the request's nonce and `ts`
from its canonical bytes (`readCanonicalRequest`), in one module with the
writer the gate and the harness shim use and the bound the gate holds a `ts`
to (`src/wire/lease-envelope.ts`). The writer moved there from
`src/routes/lease-middleware.ts`, and the second amendment of 2026-12-22 names
it where it is.

`RECEIPT_CLOCK_SKEW_MS` (300 s) and `RECEIPT_EMIT_MAX_AGE_MS` (240 s), which
`src/wire/receipts.ts` declared and nothing read, are retired.

**Consequences.**

- A slow answer's receipt verifies, and notme's delegated signer signs it,
  however long the answer took, with no change to notme: the time it checks
  is the time it is asked to sign.
- A peer checks a receipt's time against the request it sent, which it holds.
- The auditor's check (`verifyReceiptVArchival`, `src/wire/receipt-verify.ts`)
  makes §2.2.2's steps 4 and 12 from the claimed request, as the peer's makes
  them from its own.

Spec: `interlace-spec/0.2.0-draft/RECEIPTS.md` §2.1 and §2.2, amended
2026-12-23.

## Amendment 2026-12-23 — a CA bundle's age is read by its issue time (cloister-ca2582)

**Problem.** The audit amendment above bounds the acceptance window for a
revoked certificate "to the bundle TTL — same guarantee notme itself
provides", and the cache measured that window from when the gateway fetched a
bundle: it served one for `BUNDLE_REFRESH_MS` after each fetch and never read
its `issuedAt`. notme's verifier reads a bundle's age by `issuedAt`, and
refuses one issued more than `BUNDLE_MAX_AGE_MS` before its clock
(`isBundleStale`, notme `worker/src/revocation.ts`). The time since the
gateway fetched a bundle says nothing of when it was issued, so the two
agreed only while notme served a bundle it had just issued.

**Decision.** `getCABundle` reads a bundle's age as the authority does
(`bundleAgeProblem`, `src/storage/ca-bundle-cache.ts`). A bundle is current
from its `issuedAt` until `BUNDLE_MAX_AGE_MS` after: one whose `issuedAt` is
no positive finite number of seconds, or more than that long before the
gateway's clock, is stale, by notme's rule. One issued more than
`MAX_CLOCK_SKEW_MS` after the clock is refused too. RFC 6960 §4.2.2.1 has an
OCSP client treat a response whose thisUpdate is later than its own time as
unreliable, and OpenSSL's `OCSP_check_validity` reads a response by a leeway
for clock skew and a maximum age, as this does; the leeway is the bound the
gateway already holds a lease signer's clock to (step 1b). Unrefused, a
bundle whose issue time is ahead would stay current for as long as it is
ahead.

The signature is verified first and the age after, as RFC 7519 §7.2 verifies
a JWT's signature before its claims. A bundle that is not current is treated
as a failed fetch: it is not cached, and the request fails closed with the
reason recorded (ADR-0085). A cached bundle that ages out inside the refresh
window is fetched again, not served.

`BUNDLE_MAX_AGE_MS` is notme's constant written again here, since a bundle
states no validity of its own. A bundle that carried its own expiry, as a
CRL's nextUpdate (RFC 5280 §5.1.2.5) or TUF metadata's `expires` does, would
end the copy; that is a change to the bundle notme signs.

`BUNDLE_REFRESH_MS` keeps its value, 4 minutes, and no longer carries the
bound: it is how soon after a fetch the gateway sees an epoch the authority
rotates. "One minute inside `BUNDLE_MAX_AGE_MS`" was the margin for a bound
read from the fetch; read from the bundle, the bound holds whatever the
refresh interval is.

**Consequences.**

- A revoked certificate's epoch is honoured for no longer than
  `BUNDLE_MAX_AGE_MS` after the authority issued the last bundle that named
  it current: the guarantee the audit amendment states, and notme's own.
- A notme that serves only bundles older than that is, to the gateway,
  unavailable: each lease is refused with `-32005 CA bundle unavailable`.
- A gateway whose clock runs more than `MAX_CLOCK_SKEW_MS` behind the
  authority's refuses every bundle until the clocks agree, as it refuses a
  lease signer's requests.

Threat model §5 and §11 row C.12. Tests: `test/storage/ca-bundle-cache.test.ts`
("getCABundle — a bundle's age").

## Amendment 2026-12-23 — a commitment's optional keys (cloister-ca2582)

RECEIPTS.md §2.1 named a commitment's eight keys and no others, and two
implementations each admitted a ninth that the other refused. The gateway
writes `origins_hash` when an answer's content has origins (ADR-0065), and
its verifier refused any other ninth key. notme's signer admits `delegation`,
which says on whose behalf an answer was made (notme-9f84e6,
`notme:worker/src/receipts/commitment.ts`), and refuses any other ninth key.
So notme's signer refused a commitment the gateway wrote with
`origins_hash`, and the gateway refused a receipt notme signed with a
`delegation`.

**Decision.** RECEIPTS.md §2.1 names the optional keys, each with what it
holds and who writes it, and a verifier admits each in the form given and
refuses any key the spec does not name:

- `origins_hash`: 32 bytes, the SHA-256 of the origin set the answer's
  content derives from (ADR-0065). The gateway writes it when that set is not
  empty, and a signer signs it as sent, as it signs `body_hash`.
- `delegation`: the UTF-8 text, never empty, of the delegation an answer was
  made under, as the holder of the actor's key derived it from the
  credential presented to it. Like every key, it is that holder's statement:
  notme, which holds the key for a gateway it signs for, signs a commitment
  only when its `delegation` is the one notme derived.

A commitment holds eight, nine or ten keys. The gateway's decoder admits
`delegation` and carries it (`parseCommitmentMap`, `src/wire/receipts.ts`),
so re-encoding a decoded commitment reproduces the bytes that were signed,
and a receipt signed with one verifies. The gateway writes no `delegation`.
The spec's canonical-bytes vectors (§7.1) gain one with each optional key
and one with both, encoded by the gateway's encoder and by a second one
written from RFC 8949 §4.2.1 alone, since no encoder of notme's wrote
`origins_hash`.

**Consequences.** A delegated signer signs a commitment that carries
`origins_hash` once notme's signer admits the key, which is asked of notme
(threat model §11 row L.24). A key a later version adds is admitted by the
spec naming it, never by a verifier loosening its check.

## Amendment 2026-12-23 — a CA bundle older than one accepted is not taken (cloister-ca2582)

**Problem.** The amendment above holds a bundle to its age, and inside that
age an older bundle passed as the newest did: the gateway compared no bundle
with one it had accepted. notme issues a bundle every few minutes, each with a
seqno one higher than the last (`SigningAuthority.generateBundle`), and its
verifiers take none older than one they have seen: notme's
`RevocationAuthority` refuses a lower seqno as a rollback, and signet keeps
the highest seqno it has seen from each pinned root (`CABundleChecker`, signet
`pkg/revocation/checker.go`, under the name `anchorStateID` gives the root in
`cmd/signet/verify_revocation.go`). An older bundle can name an epoch or a key
a newer one has retired.

**Decision.** The gateway keeps the newest bundle it has accepted from each
root, in the TrustStore (`accepted_ca_bundles`, ADR-0012), under the root's
name: `root-spki-sha256:` and the SHA-256 of the root key's
SubjectPublicKeyInfo (RFC 8410 §4), as signet names a pinned root's rollback
history (`rootAnchor`, `src/storage/bundle-canonical.ts`). The name is the
root's, not the fetch's, so no other address the bundle is read from starts a
history of its own, and a new root starts with none. `getCABundle` offers the
TrustStore each fetched bundle that verifies, is current, and has a seqno that
is a whole number from 0 to `Number.MAX_SAFE_INTEGER`, the range in which
signet's uint64 and a JavaScript number agree
(`TrustStore.admitAuthorityBundle`). One with a lower seqno than the bundle
held is answered with the held one, which the cache verifies and reads for its
age again, and serves in its place. Any other is kept and served: an equal
seqno too. The authority gives each bundle a seqno of its own, so an equal one
is the held bundle fetched again, which signet's checker and notme's
`RevocationAuthority` both take.

The bundle is kept, not only its seqno. notme serves its bundle from Workers
KV, which is eventually consistent, so a fetch can return an older bundle for
a while after a newer one is issued, with no attacker in the way. Refused, as
notme's `RevocationAuthority` and signet refuse it, it would refuse every
lease until the store caught up. A TUF client that is offered metadata older
than what it trusts keeps the metadata it trusts, and the gateway does the
same: it serves the newer bundle while it is current.

The ledger is the TrustStore's, so every isolate of the gateway reads one: none
takes a bundle older than one another has accepted. The object runs one call at
a time, and the call reads and writes with nothing awaited between, so two
isolates that offer at once leave the newer kept. The table is `STRICT`, so it
refuses a seqno that is not an integer whatever offers it. A bundle the
gateway refuses is never offered, so what the ledger holds moves only on a
bundle the gateway would serve. The isolate's cache stays as it is, and a
failed fetch fails closed as before: the ledger's bundle is not served in its
place.

**Consequences.**

- No bundle older than one the gateway has accepted from its root is served:
  the newer is served in its place while it is current, and once it is not,
  each lease is refused with `-32005 CA bundle unavailable` and both seqnos in
  the recorded reason (ADR-0085), until notme serves one at least as new.
- An authority whose seqno goes back, its state lost, is to the gateway an
  authority serving older bundles, as it is to signet's and notme's verifiers.
  Nothing clears a root's row: under a new root key the authority starts
  afresh.
- Each bundle the gateway fetches and would serve is one call to the
  TrustStore. An isolate fetches each `BUNDLE_REFRESH_MS`, and sooner when the
  bundle it holds ages out.

Threat model §5 and §11 row C.13. Tests: `test/storage/accepted-ca-bundles.test.ts`,
`test/storage/ca-bundle-cache.test.ts` ("getCABundle — a bundle older than one
accepted"), `test/storage/bundle-canonical.test.ts` ("rootAnchor"),
`test/routes/lease-gate.test.ts`.

## Amendment 2026-12-23 — the lease check applies the declared policy (cloister-ca2582)

**Context.** `[gateway.policy]` declares three fields, and the gateway
publishes them on `/.well-known/interlace/index.json` (ADR-0031), where a peer
learns what the gateway asks of a lease before it sends one:
`maxCertLifetimeSeconds`, `requireInterlock` and `minAlgorithm`. signet and
notme hold a certificate to a declared maximum by its span, `not_after −
not_before`, whatever time is left in it (signet `pkg/sigid/criteria.go`).

**Decision.**

- After the validity window, the lease check refuses a certificate whose
  window spans more than `maxCertLifetimeSeconds` as unauthenticated
  (`-32001`), naming both numbers. Every lease-gated route is built with the
  declared policy, as a parameter it cannot leave out (`LeasePolicy`,
  `src/routes/lease-middleware.ts`): the MCP edge, the disclosure endpoint,
  the registry's writes, the vault proxy and the token endpoint.
- A token from `/oauth/token` lives for the declared maximum and ends no later
  than the certificate that asked for it, both read from the one clock reading
  its lease was checked at: its `exp` is the earlier of that time plus the
  maximum and `not_after + 1`, since a certificate's `not_after` is the last
  second it is valid (RFC 5280 §4.1.2.5) and a token's `exp` the first second
  it is not (RFC 7519 §4.1.4). signet caps a certificate it issues on an OIDC
  token's authority to the token's remaining lifetime the same way (signet
  `cmd/signet/authority_oidc.go`).
- The gateway refuses a declaration whose policy its lease check cannot apply,
  where every declaration is checked (`checkGateway`, `src/manifest/check.ts`):
  a `minAlgorithm` other than `"ed25519"`, since the chain verifier verifies
  Ed25519 certificates alone, and `requireInterlock = true`, since the lease
  envelope of spec 0.1.0 §3.1 carries no peer-ref for the check to require.
  `cloister cluster generate` writes no declaration it refuses, and the gateway
  does not start on one. This repository's cluster and two recipes no longer
  declare `requireInterlock`.

**Consequences.**

- What the gateway publishes as its policy is what its lease check applies.
- A workload that needs a longer-lived certificate needs a gateway that
  declares a longer maximum. A run's authority issues each certificate for the
  declared maximum (ADR-0042, amended 2026-12-23).
- A test of the gateway as a cluster declares it mints a certificate that fits
  the declared maximum (`windowAt`, `test/helpers/lease-cert.ts`); a test of a
  route alone builds it with the golden certificates' span (`GOLDEN_POLICY`,
  `test/helpers/signed-request.ts`).
- Requiring interlock waits for an envelope that carries a peer-ref, and an
  algorithm other than Ed25519 for a verifier of it: each is a change to the
  spec and to this ADR.

Threat model §3, §4 row 4.5 and §11 rows L.25-L.27. Tests:
`test/routes/lease-middleware.test.ts` ("the declared maximum lifetime"),
`test/routes/lease-policy.test.ts`, `test/routes/well-known-identity.test.ts`
("the token's life"), `test/manifest/declaration.test.ts` and
`cli/test/cluster/emit-gateway.test.mjs`.

## Amendment 2026-12-23 — a receipt is kept by the peer it is sent to (cloister-ca2582)

**Context.** RECEIPTS.md §2.5 states the audit invariant for a peer that
holds a receipt: the receipt is sent to the peer with the answer it signs,
and the peer keeps it, or gives it to an auditor (§2.2.2). §9 planned
"receipt retention on the peer side" as a TrustStore table, and TrustStore
made one, `peer_receipts`, which its hourly alarm swept. The gateway writes no
row to it: it signs receipts as the actor of each answer a lease admits
(amended above, 2026-12-23), and it is sent none, since its requests to an
upstream carry no lease. A reader of an `interlace` capability in MCP's
`initialize` result (`src/wire/interlace-capability.ts`) had no caller, and
RECEIPTS.md negotiates receipt modes through `index.json` (§6.3), not
through MCP.

**Decision.**

- TrustStore keeps no receipt. It makes no `peer_receipts` table, and as it
  starts it drops the one an earlier version made when the table holds no row
  (`retireReceiptTable`, `src/trust-store.ts`). A table that holds a row is
  kept, and the start logs `retired_table_kept` with the count: a receipt is
  evidence, and a change of schema destroys none. The alarm sweeps the nonce
  ledger alone.
- The receipt store (`src/storage/peer-receipts.ts`) and the capability
  reader are removed. The check an auditor runs, `verifyReceiptVArchival`
  (`src/wire/receipt-verify.ts`), stays.
- RECEIPTS.md §2.6 names the read-receipt log's place and no more: what an
  entry holds, which of an actor's answers are reads, how the log is paged
  and who may read which entries are open (§11, question 8). The sentence
  that placed read receipts in `peer_attestations` is removed: no such column
  was made.

**Consequences.**

- A receipt the gateway signs is kept by the peer it answers.
- A store of received receipts comes with the first request the gateway sends
  under a lease. It would hold what that upstream signs, by the receipt modes
  the upstream's `index.json` names (§6.3), and it is a decision of its own.
- The read-receipt log waits for an answer to §11's question 8. Auditing it is
  outside §13.2's soundness claim (§2.6).

Spec: `interlace-spec/0.2.0-draft/RECEIPTS.md` §2.6, §9 and §11, amended
2026-12-23. Tests: `test/storage/trust-store-receipt-table.test.ts`,
`test/storage/trust-store-alarm.test.ts`.

## Amendment 2026-12-23 — a receipt commits to the length its answer is sent with (cloister-ca2582)

**Context.** A receipt commits to the allowlisted headers of the answer it
signs (RECEIPTS.md §2.1), and `content-length` is one of them. A route builds
its answer without one, since a Worker's `Response` holds only the headers it
is given, and the server that sends the answer writes the length of a body it
knows where the answer holds none: `wrangler dev`, which serves a run's
gateway, does. A peer hashes the headers it receives (§2.2.1 step 11). For a
client that accepts gzip, `wrangler dev` also sends the answer gzipped, with
`content-encoding: gzip` and no length.

**Decision.**

- The gateway writes the length it signs. `attachReceipt`
  (`src/routes/receipt-emitter.ts`) builds the answer it returns from the
  bytes it hashes, so before it hashes the headers it writes `content-length`
  as their count, over any a route wrote, and on a 204 it writes none (RFC
  9110 §8.6). The registry's writes, which write their lengths themselves,
  are sent as they were.
- A peer that verifies a receipt asks for the identity coding
  (`Accept-Encoding: identity`, RFC 9110 §12.5.3) and reads the status,
  headers and body as it receives them (RECEIPTS.md §2.2.1, amended).

**Consequences.**

- The headers a receipt commits to are the ones a peer receives from a run's
  `wrangler dev` when it asks for the identity coding:
  `cli/test/harness/receipt-wire.test.mjs` serves a Worker that answers
  through the gateway's emitter and checks each answer with the peer's check
  (`verifyReceiptPLive`).
- An answer coded after the gateway signs it fails the check, as an answer
  changed after it was signed does.

Spec: `interlace-spec/0.2.0-draft/RECEIPTS.md` §2.1 and §2.2.1, amended
2026-12-23. Tests: `test/routes/receipt-emitter.test.ts`,
`cli/test/harness/receipt-wire.test.mjs`.

## Amendment 2026-12-24 — the gateway records each receipt key at its epoch (cloister-ca2582)

**Context.** A peer that checks a receipt reads its epoch against the
current epoch in the actor's `index.json`, or the one before it
(RECEIPTS.md §2.2.1 step 7), and takes the actor's key for that epoch from
its CA bundle (step 8). An auditor takes it from the archival bundle
(§2.2.2), which keeps every retired epoch (§2.3). The gateway serves both
from TrustStore's `actor_ca_bundle` table: the discovery index
(`/.well-known/interlace/index.json`, its `epochs` and `current_epoch`) and
`GET /interlace/ca-bundle[/<epoch>]`. A gateway that signs with a key of
its own signs with `RECEIPT_SIGNING_KEY` at the epoch `RECEIPT_EPOCH`
names, 1 when it is unset.

**Decision.**

- The gateway records the key it signs with at the receipt's epoch before
  it signs (`recordSigningKey`, `src/routes/receipt-emitter.ts`). One
  function writes the table's keys, `recordEpochKey`
  (`src/storage/actor-ca-bundle.ts`), in a TrustStore transaction
  (`recordReceiptKey`). The emitter, which is core, reaches it through a
  port of its own, `ReceiptKeyLedger`, which each lease-gated route hands
  it (`receiptKeyLedger`, `src/trust-store.ts`).
- An epoch is recorded once, with one key. The writer refuses another key
  at a recorded epoch, an epoch whose row carries a compromise notice
  (§2.7), and a new epoch older than the newest recorded, and leaves the
  table as it was. The same key at its recorded epoch is recorded already,
  whether that epoch is active or retired, and nothing is written: a peer
  takes the epoch before the current one while a rotation is in flight
  (step 7), so a gateway still signing at it signs at a recorded epoch.
- A new epoch is active from when it is recorded, and the epoch active
  before it is retired then, which is the retirement time §2.3 names.
- A key the writer refuses signs nothing: the answer is sent whole and
  unsigned, and the route logs the refusal as a failed `attach_receipt`,
  a `ReceiptConfigError` naming `RECEIPT_SIGNING_KEY` and `RECEIPT_EPOCH`.
  A key the trust store does not record, because it does not answer, signs
  nothing either.
- A gateway that delegates its signing (`NOTME_RECEIPTS`), and a run's
  gateway, which signs through the run's signer, record nothing: their
  signer's facts name an actor and an epoch and carry no key, which is the
  signer's to publish. A run's gateway publishes its run's authority itself,
  read from the run's variables, with that authority's one epoch, and reads
  none of the table's rows (ADR-0042, amended 2026-12-24).
- The index names the fingerprint that decides whether it is served: the
  declared one, or `INTERLACE_ACTOR_FP` where the declaration names none
  (`resolveActorFingerprint`; `declaredActor`, `src/routes/published-actor.ts`).

**Consequences.**

- An epoch a receipt the gateway signs with its own key names is one the
  index lists, and the key a peer or an auditor takes for it is the one
  that signed the receipt, for as long as the table keeps the row (§2.3).
- A rotation is a new key at a higher `RECEIPT_EPOCH`, set together. A new
  key at the recorded epoch signs nothing until the epoch moves, and a
  gateway set back to an older epoch signs nothing.
- The gateway calls TrustStore once before each receipt it signs with its
  own key.

Spec: `interlace-spec/0.2.0-draft/RECEIPTS.md` §2.2.1, §2.2.2, §2.3 and
§2.7; §9 amended 2026-12-24. Tests: `test/storage/actor-ca-bundle.test.ts`,
`test/routes/receipt-emitter.test.ts`, `test/routes/ca-bundle.test.ts`,
`test/routes/well-known.test.ts`, `test/spec/interlace-receipts.test.ts`.

## Amendment 2026-12-24 — a disclosed row carries the request its peer signed (cloister-ca2582)

**Context.** The disclosure endpoint (`GET /interlace/peers/{fp}`) serves a
peer's attestation rows so that the peer, or a third party holding the master
key, can check them (§13.4; threat model §9). interlace-spec 0.1.0 §4.2
defines a row's `sig` as Ed25519 over the state write's canonical bytes and
`prev_self_ref`. No client signs those bytes: a peer's client signs each
request (0.1.0 §3.2) and nothing more, and the row holds the signature the
lease check verified (`VerifiedLease.sig`), over the request that made the
write. The row kept the certificate and the signature, not the request, so
only the gateway could check the signature. 0.1.0 §6 also has the endpoint
surface the peer's lease-counter chain, the evidence a peer that only reads
leaves (amendment 2026-05-08). The endpoint served no counter row, and it
answered a peer that had one and no attestation with the 404 it gives a peer
it has never seen.

**Decision.**

- An attestation row keeps the request its lease signed: the canonical
  request bytes the gate verified (`VerifiedLease.requestCanon`: method, URL,
  signed timestamp, nonce and body), named by their SHA-256, `request_hash`.
  BlobStore holds the bytes under that digest (ADR-0003). The orchestrator
  puts them there first, before the bead's canonical bytes and before it
  writes any row (ADR-0012), so a row never names a request the store lacks.
  BlobStore holds a request up to the bound `/mcp` reads a body to (4 MiB) in
  its chunks, since a Durable Object's SQLite takes no value over about 2 MB.
  A pending attestation keeps the digest, and the row its retry writes names
  the same request.
- `request_hash` is the digest a receipt for that request commits to
  (RECEIPTS.md §2.1, §5), so the row and the receipt the peer was returned
  for the write name one request.
- A disclosed attestation record carries `request_hash` and the bytes,
  `request_b64`. A verifier checks the record's `sig` over those bytes under
  the key the record's certificate binds, and reads from the bytes the call
  that made the write. It verifies the certificate under a master key it
  holds, obtained apart from the page: the header names the key the gateway
  verifies certificates under, which a verifier compares with its own and
  takes no key from. It holds the request's signed timestamp to the
  certificate's validity window, widened by the clock skew the lease check
  admits, since the check holds its own clock to the window and the
  timestamp to its clock.
  A row written before this amendment keeps no request, and its record
  carries `null` for both. A record whose `request_hash` is set and whose
  `request_b64` is `null` names a request the store does not hold, and the
  route logs it. A verifier reports a record with no request as one it
  cannot check, never as passing.
- A page carries the peer's lease-counter row as it stands when the page is
  made, in a `lease_counter` record after the header, and the page's receipt
  signs it with the rest (amendment 2026-12-23). A page asked for under the
  peer's own lease has that request in the head. The endpoint answers a peer
  that has any of its three rows, and a peer with none gets the constant-time
  404 (threat model §9.2); the probe every request makes reads the counter's
  table too (§9.4).
- A page's attestation records join it in `seq` order while the request
  bytes the page then carries are at most 4 MiB, and its first whatever its
  size, so every page advances: a page holds one request as large as `/mcp`
  admits, or many smaller ones. `next_cursor` starts the next page at the
  first record left out. BlobStore applies the rule as it reads
  (`getWithin`), in one call for the page, as a Kafka fetch returns its
  first batch whatever its byte bound; and `base64Encode` writes the bytes
  a run at a time.
- The trust store adds `request_hash` to a table made before it, and adds
  each column its tables lack before the schema's statements run.
- interlace-spec 0.2.0-draft `DISCLOSURE.md` amends 0.1.0 §4.2, §5.1 and §6
  to this. Its vector is built from 0.1.0's own: the certificate, the signed
  request and the counter step those vectors already share.

**Consequences.**

- A holder of a page and of the cluster's master key checks each row's
  signature and the counter's head without the gateway, and the page's
  receipt holds the gateway to the page (threat model §11 rows D.1 and D.6,
  and row 9.3). The gateway ships no reader of a page; the spec's steps run
  as a test helper (`test/helpers/disclosure-check.ts`), which the vector
  holds.
- BlobStore keeps the bytes of each request that made an attested write: the
  call's arguments, which the bead holds already, with the request's URL,
  time and nonce. A page discloses them to the holder of a `disclosure:<fp>`
  lease, as it does the row.
- A page of large requests holds fewer rows; a reader follows `next_cursor`
  as before.
- A row a retry writes from a pending attestation enqueued before this
  amendment keeps no request.

Spec: `interlace-spec/0.2.0-draft/DISCLOSURE.md`. Tests:
`test/routes/disclosure.test.ts`, `test/spec/interlace-disclosure.test.ts`
(the vector), `test/security/disclosure-attestation-smoke.test.ts` (a third
party checks the row `bead_create` wrote, on the gateway as declared),
`test/routes/bead-create-orchestrator.test.ts`,
`test/security/cross-do-recovery.test.ts`,
`test/storage/peer-attestations.test.ts`,
`test/storage/pending-attestations.test.ts`, `test/trust-store.test.ts`,
`test/storage/trust-store-added-columns.test.ts`,
`test/storage/workerd.test.ts`, `test/blob-store.test.ts`,
`test/wire/base64.test.ts`.

## Amendment 2026-12-24 — a CA bundle's active key is the root the gateway pins (cloister-ca2582)

**Context.** A cluster has one master key (interlace-spec 0.1.0 §1.1). It
signs the cluster's CA bundle, and the bundle lists it as the active key,
`keys[keyId]`, which a verifier checks the signature under (§1.3) and
certificates under (§3.4). The operator gives the gateway that key as
`INTERLACE_ROOT_PUBKEY`. The gateway checks a bundle's signature under the key
it pins and a certificate under the key the bundle names, and a disclosure
header names the first as the key certificates verify under. notme writes one
key in both places (`generateBundle`,
`notme:worker/src/signing-authority.ts`). signet's `verify` holds a bundle to
it: it looks for the root it pins among the bundle's keys, and a bundle that
does not list it has revoked it (`anchorKeyID`, signet
`cmd/signet/verify_revocation.go`).

**Decision.**

- The gateway takes a bundle when its active key is the root it pins, compared
  as 32 bytes, and the bundle's signature verifies under that key
  (`bundleRootProblem`, `src/storage/bundle-canonical.ts`). It reads a fetched
  bundle and the newer one the ledger holds (amended 2026-12-23) alike. So one
  key signs the bundle, verifies the certificates it admits, and is named in a
  disclosure header. 0.1.0 §1.3 now says that a verifier holds the master key
  before it reads a bundle, and refuses one whose active key is another
  (README erratum 8): a signature that verifies under a key the bundle names
  shows that the bundle's writer holds that key, and nothing of whose it is.
- A new master key is pinned by the operator. After the authority rotates
  (§1.2) its bundle's active key is the new one, and the gateway refuses it
  until `INTERLACE_ROOT_PUBKEY` is that key. Each lease is answered `-32005 CA
  bundle unavailable`, and the log names both keys by the first characters of
  their text. Nothing in a bundle vouches for a new root. Once the new key is
  pinned, a certificate of the epoch before verifies under the key the bundle
  names as the previous one (§3.4 steps 3 and 5).
- An Ed25519 public key's text is read one way, as the key's 32 bytes, from
  base64 or base64url (`ed25519PublicKeyBytes`, `src/wire/public-key.ts`):
  the pinned root, the dev master (`DEV_CA_MASTER`, ADR-0042), the key a
  harness shim is given for the gateway's receipts (ADR-0040), and the key a
  certificate's claims carry. A setting that writes no key is refused before a
  bundle is fetched, by the setting's name and never its value.
- A disclosure header writes the key in base64 (RFC 4648 §4), as 0.1.0 §5.1
  has it, whichever alphabet the setting uses.
- An empty `prevKeyId` is an absent one, as §1.2 has it, so neither admits a
  certificate of the epoch before. The signed form writes both as the empty
  text (§1.3), so a signature does not tell them apart. signet's checker
  matches no empty key id either (`IsRevoked`, signet
  `pkg/revocation/checker.go`).
- A bundle's keys and its signature are read as 0.1.0 §1.2 writes them, in
  base64 (RFC 4648 §4), wherever the gateway reads one.

**Consequences.**

- What notme serves is taken as before.
- An operator whose authority rotates its master key gives the gateway the new
  one. The guides that set `INTERLACE_ROOT_PUBKEY` say so. The ledger keeps
  what it has accepted under the root's name (amended 2026-12-23), so a newly
  pinned key starts with nothing accepted.
- An offline root that signs bundles for an online master key, or a new master
  key that the one before it vouches for, is another trust model: 0.1.0 has
  one master key a cluster. Either would be a later version of the spec,
  written with notme and signet.
- An authority a test makes signs its bundle with the key it lists as active,
  as notme does.

Spec: `interlace-spec/0.1.0/README.md` §1.3 and erratum 8. Threat model §2, §5
and §11 rows C.14 to C.16. Tests: `test/storage/bundle-canonical.test.ts`,
`test/storage/ca-bundle-cache.test.ts`, `test/storage/ca-bundle-source.test.ts`,
`test/routes/lease-middleware.test.ts`, `test/routes/disclosure.test.ts`.

## Amendment 2026-12-24 — the gateway publishes its actor's key as the key its fingerprint names (cloister-ca2582)

**Context.** An actor is its master public key (interlace-spec 0.1.0 §1.1),
and its fingerprint is the SHA-256 of that key's 32 bytes, which a receipt
names as `actor_fp` (RECEIPTS.md §2.1) and a verifier compares with the one it
pinned (§2.2.1 step 6). The gateway publishes both. The discovery index gives
them as `fingerprint` and `master_public_key`, and the identity bridge as the
`kid` and `x` of a JWK and as the hex of a NIP-05 name. Two settings give them
to the gateway: the fingerprint is `[gateway.actor].fingerprint`, or
`INTERLACE_ACTOR_FP` where the declaration gives none, and the key is the text
of the binding `[gateway.actor].pubkeyBinding` names. Each page writes the key
in a form of its own: base64 in the index, base64url in a JWK (RFC 8037 §2),
hex in NIP-05.

**Decision.**

- One reader gives the index and the identity bridge the actor
  (`declaredActor`, `src/routes/published-actor.ts`): its fingerprint, and the
  32 bytes its key's binding writes, in base64 or base64url
  (`ed25519PublicKeyBytes`, amended above). The key is the one the fingerprint
  names, its SHA-256 compared with it. Each page writes those bytes in its own
  form.
- What a declaration says of its actor is checked where every declaration is
  (`checkGateway`). A `fingerprint` is empty, or `sha256:` and 64 lowercase
  hex digits: one form, which `cluster.toml`'s parser and `INTERLACE_ACTOR_FP`
  are held to by the same function (`isActorFingerprint`,
  `src/routes/actor-fingerprint.ts`). The `algorithm` is `"ed25519"`, since
  each of these pages writes an Ed25519 key, and the schema gives it as the
  default (ADR-0031, amended 2026-12-24).
- What only a binding's value shows is refused when a page is asked for. When
  `INTERLACE_ACTOR_FP` is no fingerprint, when the binding's text writes no
  Ed25519 key, and when the key is not the one the fingerprint names, the
  gateway cannot say who its actor is, so the index and each of the bridge's
  five paths answer 503, as a run's gateway does when its variables name no
  authority (ADR-0042, amended 2026-12-24). The log names the setting, and for
  a key that is another's, the two fingerprints. It never holds a key's text,
  or a fingerprint setting that is no fingerprint.
- The binding holds the actor's master public key, never a delegated
  signer's. With `NOTME_JWT` bound, the JWKS asks that signer for the key it
  signs tokens with, reads it as it reads the actor's, and answers 503 when it
  is no Ed25519 key. The JWK's `kid` is the actor's fingerprint either way, as
  the token's is (ADR-0086).
- A fingerprint with no key bound is published without one, as in a checkout
  `cloister dev bootstrap` set up: the index writes an empty
  `master_public_key`, and the pages that are a key, NIP-05 and a JWKS with no
  signer bound, answer 503, as before.

**Consequences.**

- A peer that takes the actor from any of these pages takes the key its
  fingerprint names.
- An operator whose binding holds another key, a delegated signer's among
  them, gives it the master's (`signet authority pubkey` prints it) or leaves
  it empty. These routes answer 503 until then. A new master key has a new
  fingerprint, so a rotation gives the gateway both.
- A `[gateway.actor]` that declares another algorithm, or a fingerprint of
  another form, is refused when the declaration is rendered and when the
  gateway starts.

Threat model §2 and §11 row L.30. Tests: `test/routes/published-actor.test.ts`,
`test/routes/actor-fingerprint.test.ts`, `test/routes/well-known.test.ts`,
`test/routes/well-known-identity.test.ts`, `test/manifest/declaration.test.ts`,
`cli/test/cluster/emit-gateway.test.mjs`.

## Amendment 2026-12-24 — the receipts a gateway signs name the actor it publishes (cloister-ca2582)

**Context.** A receipt names its actor: `actor_fp` is the SHA-256 of the
actor's master public key (RECEIPTS.md §2.1), and a peer compares it with the
fingerprint it pinned for that actor (§2.2.1 step 6). The gateway publishes a
fingerprint too, in its discovery index and its identity bridge (amended
above). Each had a setting of its own: the published one is
`[gateway.actor].fingerprint`, or `INTERLACE_ACTOR_FP` where the declaration
gives none, and a receipt's was `RECEIPT_ACTOR_FP`, or with that unset the
SHA-256 of the key that signs. A signer the gateway asks, notme's
(`NOTME_RECEIPTS`), states the actor it signs for (`receiptFacts`), and signs
for no other.

**Decision.**

- A receipt names the actor the gateway publishes, read by the function each
  page reads it by (`resolveActorFingerprint`,
  `src/routes/actor-fingerprint.ts`). `RECEIPT_ACTOR_FP` is retired: one
  setting names the actor. A gateway that names no actor publishes none, and
  its receipts name the key that signs them by its SHA-256, as before.
- The fingerprint names the actor, and the epoch names the key that signs.
  RECEIPTS.md keeps one fingerprint across an actor's rotations (§2.7) and a
  key for each epoch (§2.3), and a verifier finds the key by the epoch (§2.2.1
  step 8). So a gateway that signs with `RECEIPT_SIGNING_KEY` names the actor
  it publishes, whether or not that key is the actor's master, at an epoch its
  index lists the key at (amended above).
- A signer that states another actor signs nothing for the gateway: the answer
  goes out whole and unsigned, the log names the binding and both
  fingerprints, and no other signer stands in, as none does for a run's
  (ADR-0042, amended 2026-12-24). A gateway that names no actor takes the one
  its signer states.
- The retry on `EPOCH_MISMATCH` makes the receipt again. A signer whose epoch
  moves between the facts it states and the commitment it is sent refuses that
  commitment, and the gateway tries once more, from the start
  (`receiptedAnswer`): the facts are read again, and held to the actor the
  gateway publishes, or in a run to the run's authority, as they were the
  first time. So one function says what every receipt names
  (`buildEmissionContext`), and the signer the gateway asks signs the bytes it
  is given and keeps no facts (`DelegatedReceiptSigner`).
- A peer is given the fingerprint as the gateway publishes it, `sha256:` and
  64 lowercase hex digits, the harness shim included (ADR-0040, amended
  2026-12-24).

**Consequences.**

- A peer that takes the actor, the epoch and its key from what a gateway
  publishes verifies each receipt the gateway signs with a key of its own.
- An operator who set `RECEIPT_ACTOR_FP` gives the actor's fingerprint in its
  place, as `[gateway.actor].fingerprint` or `INTERLACE_ACTOR_FP`: `sha256:`
  and the same digits, in lowercase. On workerd the render refuses an env row
  of the retired name, as it refuses every value no binding reads (ADR-0090
  §5).
- The receipts of a gateway that names an actor and signs with a key of its
  own name that actor, where they named the key. A peer that pinned the key's
  SHA-256 pins the actor's fingerprint.
- A gateway that asks notme to sign publishes notme's master as its actor, or
  names none. When that master rotates, the operator gives the gateway the new
  one's fingerprint and key as it pins the new root (amended above), and until
  then notme signs nothing for it.

Threat model §2 and §11 row L.31. Tests: `test/routes/receipt-emitter.test.ts`,
`test/routes/published-receipts.test.ts`,
`test/wire/receipt-delegated-signer.test.ts`,
`test/spec/interlace-receipts.test.ts`,
`lint/test/harness-shim-receipts.test.mjs`.

## Amendment 2026-12-24 — a page the gateway publishes is named by its digest (cloister-ca2582)

**Context.** The gateway publishes pages that anyone may read and any cache
may keep: the discovery index, the identity bridge's four documents, the
epochs of its receipt keys (`/interlace/ca-bundle`) and the MCP registry's
listing (ADR-0016). A cache serves its copy of a page for the age the page
gives it, and then asks for the page again by the tag it came with. A 304
tells it to go on serving the copy (RFC 9111 §4.3), so a tag serves its
purpose only when it changes whenever the page does. The index is where an
epoch's compromise notice is published, and a verifier reads it there
(RECEIPTS.md §2.7).

**Decision.**

- One function writes each of these pages (`publishedPage`,
  `src/routes/published-page.ts`): its JSON, how long a cache may serve it,
  and its tag.
- The tag is the SHA-256 of the page's bytes, a strong validator (RFC 9110
  §8.8.1), written as the registry writes a blob's: `"sha256:<hex>"`.
  `digestTag` (`src/wire/entity-tag.ts`) makes every tag the gateway writes,
  the registry's included, and its type says so.
- A request whose `If-None-Match` names the page gets a 304, with the page's
  fields, less its media type, and none of its content (§13.1.2, §15.4.5). A
  request that names another gets the page. The field is read by its grammar,
  tag by tag, since a tag may hold a comma, and a tag is compared without the
  `W/` a proxy writes when it compresses the answer (§8.8.3.2).
- A page is served from a cache for five minutes, and the epochs for one, as
  before. Each says `must-revalidate`, the epochs now too, so a cache that
  cannot reach the gateway does not serve its copy past that.
- No other answer the gateway writes tells a cache to keep it: a
  `Cache-Control` written anywhere else is `no-store`. An answer it relays,
  from the vault's upstreams, notme or an `httpProxy` route's, says what its
  upstream wrote.

**Consequences.**

- A reader that holds a page is sent its fields alone while the page is
  current, and the whole page once anything in it changes: a key, the policy,
  a capability, an epoch, or an epoch's notice.
- A page's age is what bounds how soon a reader behind a cache sees a change,
  so a notice reaches one within five minutes of the index carrying it.
- A page a later route publishes is written by the same function.
  `lint/test/cached-answers.test.mjs` refuses a tag that is no digest and a
  `Cache-Control` that lets a cache keep another answer.

Threat model §11 row L.32. Tests: `test/routes/published-page.test.ts`,
`test/wire/entity-tag.test.ts`, `test/routes/well-known.test.ts`,
`lint/test/cached-answers.test.mjs`.

## Amendment 2026-12-24 — a gateway that cannot read its epochs says so (cloister-ca2582)

**Context.** The discovery index lists every epoch the gateway records a
receipt key at, the retired ones with the current one, and keeps them
(RECEIPTS.md §2.3). A peer takes a receipt's epoch and its key from what the
gateway publishes (§2.2.1 steps 7-8), and an auditor a retired epoch's
(§2.2.2). So an index that lists no epoch says that the gateway has recorded
none, and any cache may keep it. The gateway reads its epochs from TrustStore
as it answers, and a read can fail.

**Decision.**

- A gateway that cannot read its epochs publishes none of what it writes from
  them. The index, `/interlace/ca-bundle` and `/interlace/ca-bundle/<epoch>`
  answer 503, `{"error":"epochs_unavailable"}`, not to be cached, and the log
  holds what asking the trust store threw.
- One function writes that answer, as it writes the one for settings that name
  no actor (`unpublished`, `src/routes/published-actor.ts`). The read itself
  says that it failed (`EpochsUnavailableError`), whatever stopped it, a
  binding the deployment lacks included, so no route has to tell a failed read
  from an empty one.
- The index is not served in part. Its actor, policy and capabilities are the
  declaration's, and could be written without the store, but the page would
  hold no epochs, which is what it says when there are none.
- A gateway that names no actor answers its index 404 and reads no epochs, and
  a run's gateway takes its authority's one epoch from the run's variables
  (ADR-0042, amended 2026-12-24). Neither asks the store.

**Consequences.**

- A page that lists no epoch, and a 404 for one, are what the store records.
- A reader whose copy is within its age goes on with it, and any other is told
  to ask again later. The answer names no time, since the gateway knows none.

Threat model §11 row L.33. Tests: `test/routes/well-known.test.ts`,
`test/routes/ca-bundle.test.ts`, `test/routes/published-actor.test.ts`.

## Amendment 2026-12-26 — a request is known by the key that signed it (cloister-ca2582)

**Context.** A lease signs a request's method, URL, time, nonce and body
under the key its certificate names. The replay ledger named a request by the
digest of its certificate and its nonce. The certificate is not part of what
the request's signature covers, and one key may have more than one: a renewed
certificate names the key the last one did. A certificate's digest is over its
bytes as sent, while interlace-spec 0.1.0 §2 has its authority's signature
checked over the signed part encoded again. So the two name one certificate
only where the bytes sent are the ones the authority made.

**Decision.**

- The ledger names a request by what its signature binds: the key it verified
  under and the nonce it covers (`ephemeral_pubkey`, `nonce`; interlace-spec
  0.2.0-draft [REPLAY.md](../../interlace-spec/0.2.0-draft/REPLAY.md) §2). A
  request is admitted once per key, whatever certificate it comes with.
- A certificate is taken as its authority made it, byte for byte. DER writes a
  value one way, so the signed part and the signature make one certificate.
  One function writes it from the two (`certificate`,
  `src/wire/certificate.ts`), for a run's authority and for the verifier,
  which writes a certificate again from the parts it reads in it and compares.
- The authority's signature is checked over the signed part as it stands in
  the certificate (RFC 5280 §4.1.1.3), as Go's `crypto/x509` checks one, and
  before anything else reads it. ley-line-open's verifier reads the
  certificate after that and makes its own checks, over the part encoded again
  as 0.1.0 has it.
- The table keeps its first key, `(cert_fp, nonce)`. A row written before it
  held the signing key names its certificate alone, and refuses its request
  again by that until the hourly sweep removes the row.

**Consequences.**

- `cert_fp`, which the lease counter folds and a disclosure page carries, is
  the digest of the certificate the authority made.
- Each request of a key needs a nonce of its own across the key's
  certificates. A caller that draws one per request, as 0.1.0 has it, changes
  nothing.
- A certificate written any other way is refused before it is parsed, and so
  is one another key signed. A run's authority writes its certificates with
  that function, and Go's `crypto/x509`, which signet mints with, writes DER.
- The check costs one more Ed25519 verification for each request, about 60 µs
  in the test pool, where the wasm's whole check takes about 140.
- Once ley-line-open's verifier checks the bytes it is given, this check
  repeats it and goes.

Rejected: a request known by its nonce alone, since a peer that saw another's
nonce in time could use it up; a list of the encodings to refuse, since it
would have to name every one; and a new table read beside the old for an hour,
since the old one's key still says what its rows mean.

Threat model §11 rows C.11 and M.5. Tests: `test/spec/interlace-replay.test.ts`,
`test/wire/certificate.test.ts`, `test/wire/signet-verify.test.ts`,
`test/storage/seen-nonces.test.ts`, `test/trust-store.test.ts`,
`test/storage/trust-store-added-columns.test.ts`,
`test/routes/lease-middleware.test.ts`.

## Amendment 2026-12-27 — a page's cursor is sealed by the trust store (cloister-ca2582)

**Context.** A disclosure page that does not hold a peer's whole chain gives a
cursor, and the peer's next request brings it back. interlace-spec 0.1.0 §5.2
says how one is made: an HMAC-SHA-256 over the peer's fingerprint, the next
`seq` and a time, under a secret every replica of the actor shares. The gateway
took that secret from a setting, `INTERLACE_DISCLOSURE_HMAC_KEY`, and answered
404 to every request for a page while it was unset. No cluster directory here
declares it, so a gateway whose declaration has the route served no page until
its operator found the setting. Since 2026-12-26 TrustStore makes a key of its
own, and seals under it the state a tool gives a client to bring back
([ADR-0015](0015-mcp-spec-alignment.md)). A cursor is such a text.

**Decision.**

- A cursor is the `seq` the next page starts at, under TrustStore's seal
  (`sealedText`, `src/routes/sealed-text.ts`). What is sealed says first what
  the text is, and then whose page gave it. So a cursor given for another peer
  is no cursor here, nor is a tool's state, and a cursor is no tool's state.
- The store checks a cursor a request brings beside the existence probe,
  whatever else is wrong with the request. So the time a refusal takes says
  nothing of the lease or the peer (threat model §9.4.b).
- A request whose `since` is empty is refused, as one with any other text the
  gateway did not give. It got the first page before.
- `INTERLACE_DISCLOSURE_HMAC_KEY` goes.
- A cursor's form is its actor's own, and a peer returns the text as it got it
  (interlace-spec 0.2.0-draft
  [DISCLOSURE.md](../../interlace-spec/0.2.0-draft/DISCLOSURE.md) §4.1). Its
  time goes, which nothing read.

**Consequences.**

- A gateway whose declaration has the route, and that can check a lease, serves
  its pages. No setting of their own is left.
- `cloister cluster generate` refuses an env row of the setting's name, as it
  does any value the gateway does not read
  ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md)
  §5). On Cloudflare, one left over does nothing.
- A cursor an earlier gateway gave is refused, and its holder asks for the
  first page again. So is one given before a trust store was lost, whose rows
  went with its key.
- A cursor does not expire. It names a place in a chain whose rows do not
  change, so an old one gives a peer what a new one would.

Rejected: a key derived from another setting, since one key would then have two
uses and a cluster may set none; a key each isolate makes, since a peer's next
request may reach another one; and a bare `seq`, which 0.1.0 §5.2 rules out.

Threat model §11 row D.5. Tests: `test/routes/disclosure.test.ts`,
`test/routes/sealed-text.test.ts`.

## See also

- [ADR-0001](0001-workerd-mcp-gateway.md) — workerd choice; closes the
  open "notme JWT middleware on POST /mcp" work item from this ADR.
- [ADR-0002](0002-edge-router-protocol-agnostic-backends.md) —
  EdgeRoute / ToolBackend abstractions; the lease middleware wraps the
  McpEdgeRoute without changing the seam.
- [ADR-0003](0003-content-addressed-bead-store.md) — content-addressed
  bead store; Phase 2 (planned) gives `peer_attestations` a natural
  git-DAG materialization.
- [ADR-0004](0004-capnp-manifest.md) — capnp manifest; this ADR adds
  `actor` + `policy` blocks and threads scopes through capability
  declarations.
- [ADR-0005](0005-internal-wire-leyline-net.md) — leyline-net wire at
  the companion↔backend hop; the `leyline-sign` crate this ADR adopts
  is the same family as the leyline-wire spec.
- [ADR-0006](0006-derived-tool-schemas.md) — Derived tool schemas; the
  scopes in `.well-known/interlace/` are derived from the same
  manifest the dynamic-tools cache reads.
- [ADR-0008 (proposed)](0008-companion-pool.md) — companion pool /
  load balancing; orthogonal axis.
- [ADR-0009 (proposed)](0009-compute-substrate-portability.md) —
  compute substrate portability; the `leyline-sign` WASM emit is its
  first worked example.
- `interlace-protocol-spec.md` (Draft v0.2.0, May 2026) — the source
  spec being adopted, with cloister-specific deviations recorded above.
- Bead `cloister-bc8b0f` — this ADR's tracking bead.
- Decade `interlace-substrate` — eleven beads, three repos, five
  threads. See `rsry_thread_list --decade interlace-substrate`.
