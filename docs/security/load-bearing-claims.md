# Load-bearing claims (and how they're defended)

The security properties cloister publishes are defended by running
code + tests + cross-implementation byte-equality, not just stated
in ADRs. README's "Load-bearing claims" table summarizes these as
one-line claims; this file holds the long-form versions with the
status, scope, and test pointers.

The gate at [`threat-model.md`](threat-model.md) §11 is where
test-vs-claim accounting lives. Anything in `threat-model.md` is
under-test; anything not in `threat-model.md` is not defended.

---

## §13.2 — "Silence is evidence" (chain-completeness)

**Claim.** Every authenticated request advances a hash-chained counter
in TrustStore; every state-boundary write advances a per-peer
attestation chain. A third party with the master pubkey can verify the
chain offline; a missing row indicates the actor admitted the request
off-record.

### Status today

The property holds **in two halves with different load-bearing posture:**

- **Request side** — non-repudiable as of `interlace-spec 0.1.0`.
  Peer P signs the canonical request bytes under its lease cert; the
  TrustStore stores the signature alongside the counter. A third-party
  auditor reading the chain can verify each row's sig against the
  pinned master pubkey offline.

- **Response side** — load-bearing **only at Phase 2 cutover** of
  `interlace-spec 0.2.0`. TLS provides no post-session non-repudiation
  on application records, so without receipts a peer cannot
  mathematically prove to a third-party auditor that the actor
  returned 2xx. The 0.2.0 amendment closes this with mandatory signed
  receipts.

### `interlace-spec 0.2.0` receipts (Phase 1 shipped)

**Phase 1 shipped 2026-05-12** (bead `cloister-ae713f`, commit `a0d3fd3`).
Full TypeScript implementation. The gateway emits a receipt on each
authenticated 2xx; of its peers, the harness shim refuses a 2xx answer
on `/mcp` without a valid receipt (RECEIPTS.md §8.3; ADR-0040, amended
2026-12-23), checked against the key, epoch and fingerprint it is
given, keeps each valid one, in the file it is named, with what an
auditor checks it against (§2.2.2; amended 2026-12-24), and relays the
vault proxy's answers, which carry none yet, as they arrive.
`cloister receipts verify` is that check, by a key its auditor names
(amended 2026-12-26). With neither notme's receipt signer
(`NOTME_RECEIPTS`) answering nor `RECEIPT_SIGNING_KEY` set, the default,
nothing is emitted; tests and dev set the key, and a run's gateway signs
through the run's authority.

Commitment shape: `(nonce, request_hash, status, body_hash,
headers_hash, timestamp_ms, actor_fp, epoch)`, with `origins_hash` when
the answer carries a content origin (ADR-0065); `headers_hash` covers
the allowlisted headers. The edge answers each request with one body,
which its receipt covers whole: it writes no stream, so it signs none
with RECEIPTS.md §2.4's paired commitments (ADR-0015, amended
2026-12-23). The gateway records the key it signs with at the
receipt's epoch before it signs, one key to an epoch (ADR-0007,
amended 2026-12-24), and the `/interlace/ca-bundle` endpoint serves
each recorded epoch, so V-archival verifiers replay receipts after key
rotation. Compromise-notice mechanism (§2.7)
flags receipts signed after a master key is known-compromised.

Spec: [`interlace-spec/0.2.0-draft/RECEIPTS.md`](../../interlace-spec/0.2.0-draft/RECEIPTS.md)
(revised three times per math-friend review). Code:
[`src/wire/receipts.ts`](../../src/wire/receipts.ts) (encode/decode/sign),
[`src/routes/receipt-emitter.ts`](../../src/routes/receipt-emitter.ts) (emit on every authenticated 2xx),
[`src/wire/receipt-verify.ts`](../../src/wire/receipt-verify.ts) (a peer's live check, which the harness shim runs on `/mcp`, [`src/harness-shim/index.ts`](../../src/harness-shim/index.ts)),
[`src/harness-shim/receipt-log.ts`](../../src/harness-shim/receipt-log.ts) (the receipts the harness shim keeps, with what each commits to),
[`cli/lib/harness/receipt-audit.mjs`](../../cli/lib/harness/receipt-audit.mjs) (the audit of what it kept),
[`src/routes/ca-bundle.ts`](../../src/routes/ca-bundle.ts) (archival surface).

### Tests defending §13.2

- End-to-end smoke at
  [`test/security/disclosure-attestation-smoke.test.ts`](../../test/security/disclosure-attestation-smoke.test.ts)
  proves `BlobStore.digest == BeadStore.content_hash == peer_attestations.content_hash`
  (cross-DO content-addressed handoff per ADR-0012).
- Receipt tests across `test/wire/`, `test/storage/`, `test/routes/`
  and `test/spec/interlace-receipts.test.ts`; the harness shim's check
  in `lint/test/harness-shim-receipts.test.mjs`, what it keeps in
  `lint/test/harness-shim-receipt-log.test.mjs`, and both, before
  `wrangler dev`, in `cli/test/harness/receipt-wire.test.mjs`; the
  audit of what it kept in `cli/test/harness/receipt-audit.test.mjs`.
- Lease counter chain pinned by
  [`test/storage/peer-lease-counters.test.ts`](../../test/storage/peer-lease-counters.test.ts);
  seen_nonces replay defense at
  [`test/storage/seen-nonces.test.ts`](../../test/storage/seen-nonces.test.ts).

### Cross-implementation cross-check

The Python reference impl in
[`interlace-spec/0.1.0/ref-impl-py/`](../../interlace-spec/0.1.0/ref-impl-py/)
passes the same 27 conformance vectors as cloister's TypeScript runtime.
0.2.0 conformance vectors are future work.

### Honest caveats

- **The chain-completeness claim is load-bearing only for answers a
  peer refuses without a valid receipt** (Phase 2, RECEIPTS.md §8.3):
  the gateway signs (`RECEIPT_SIGNING_KEY`, notme's signer or a run's
  authority), and the peer fails closed. The harness shim does on
  `/mcp` (ADR-0040, amended 2026-12-23). An answer no peer checks, the
  vault proxy's among them, which carries no receipt yet, is in Phase 1,
  where a selective drop goes undetected.
- ADR-0021 per-bundle vault DO instances (Proposed not Implemented)
  means cross-bundle vault isolation is paper claim until ADR-0018's
  internal-bundle portion lands. Today only `cloister-router` reaches
  vault, so the single-caller invariant holds.

---

## §9.4.b — Constant-time 404 (disclosure endpoint not a peer-existence oracle)

**Claim.** `GET /interlace/peers/{fp}` cannot be used to enumerate
peers. Auth-fail, bad-cursor, and unknown-peer all return byte-
identical 404s in within-clock-grain time.

### Mechanism

`src/routes/disclosure.ts` routes every 404-emitting branch through:

1. `TrustStore.peerHasChain` — a `SELECT 1 ... LIMIT 1` query that
   short-circuits regardless of the chain's row count. Constant
   marshaling cost (boolean) regardless of payload.
2. `notFound` (`src/routes/not-found.ts`) — one answer, which takes no
   reason: a fixed 256-byte response body and a three-header set
   (`content-type`, `cache-control`, `content-length`), as interlace-spec
   0.1.0 §5.3 writes them. The Router answers a request for a path no route
   takes with it too, so a disclosure asked where no tenant is reads as a
   refused one.

A request for the path by another method is no disclosure: the Router answers
it 405, from the declaration alone, the same for every peer (`§11` row D.8).

### Pinned by

- [`test/routes/not-found.test.ts`](../../test/routes/not-found.test.ts) —
  the answer is the spec's, by its vector, for every way a request reaches
  nothing.
- [`test/routes/disclosure.test.ts`](../../test/routes/disclosure.test.ts) —
  an unknown peer, a refused caller and a bad cursor each get it, whole.
- [`test/trust-store.test.ts:425-480`](../../test/trust-store.test.ts) —
  `peerHasChain` constant-shape contract.
- [`docs/perf/2026-05-10-disclosure-endpoint.md`](../perf/2026-05-10-disclosure-endpoint.md) —
  empirical bench. Pre-fix delta was **17× across paths**; post-fix is
  **0.060 ms**, inside workerd's `performance.now()` quantization floor.

**§9.4.b status: CLOSED** (verified again 2026-05-12 by oracle-friend
adversarial cycle; see threat-model §16).

---

## ADR-0013 — Slice-grant via V8 isolate + service-binding-as-syscall

**Claim.** A compromised tool bundle cannot exfiltrate credentials
outside its `allowedSubs`. Plaintext credential bytes never cross the
RPC boundary.

### Mechanism

- **V8 isolate** sandbox: each bundle runs in its own isolate; no
  shared memory, no syscall access except via declared service
  bindings.
- **Service-binding-as-syscall**: the only way a bundle reaches state
  or upstream is via a binding declared in `cluster.capnp` /
  `config.capnp`. The manifest is the access-control list.
- **`CredentialVault` DO** holds credentials envelope-encrypted
  (HKDF + AES-256-GCM). The DO's `proxyRequest` RPC decrypts inside
  the DO, performs the upstream fetch, returns the response. The
  decrypted bytes never leave the DO; the bundle never sees them.
- Per-credential `allowedSubs` glob list filters against the caller's
  identity; mismatched callers get rejected before the decrypt.

### Pinned by

- [`test/security/prompt-injection.test.ts`](../../test/security/prompt-injection.test.ts) —
  glob-boundary edge cases, sealed-at-rest verification, and a
  cross-slice call the vault refuses, whose whole answer is held.
- [`vault/src/__tests__/vault-adversarial.test.ts`](../../vault/src/__tests__/vault-adversarial.test.ts) —
  attack scenarios, header injection, hostile service names and
  credential-payload DoS (§15.6) among them.
- Bundle-isolation lint at
  [`lint/bundle-isolation.mjs`](../../lint/bundle-isolation.mjs) —
  5 substrate-property invariants on `cluster.capnp` + `config.capnp`.

### Honest caveats

- **Vault is currently singleton-per-cluster** (`idFromName("cluster")`).
  ADR-0013's per-bundle-DO design is documented but not implemented;
  ADR-0021 ratifies that implementation. Today the single-caller
  invariant (only cloister-router reaches vault) is what makes the
  enforcement load-bearing.
- **Vault 403/404 enumeration oracle** (DORMANT today, P1 when bundles
  ship): threat-model §16.1, bead `cloister-aa9376`. Closing playbook =
  collapse 403→404 mirroring §9.4.b's disclosure playbook.

---

## Substrate overhead bounded + measured

**Claim.** The lease pipeline is <1 ms p50 / 1 ms p99 / 3 ms p99
(post-batching). 85% of cost is DO RPCs; crypto is cheap.

### Bench-pinned

- [`docs/perf/2026-05-10-lease-pipeline.md`](../perf/2026-05-10-lease-pipeline.md) —
  lease pipeline microbench.
- Reproducible via [`test/perf/lease-pipeline.test.ts`](../../test/perf/lease-pipeline.test.ts)
  (opt-in: `task bench:lease`).
- Five surface benches total: lease, dispatch, TrustStore contention,
  disclosure endpoint, cold start. See
  [`docs/perf/README.md`](../perf/README.md).

### Honest caveats

- Benches run on local workerd; CF prod has different RTT
  characteristics. The 1ms p99 figure is the substrate's processing
  cost, NOT the wire-to-response budget for a real client.
- DO RPC cost dominates; ADR-0007 §13 batches counter+sig writes to
  amortize.

---

## Trust-anchor-helper attack surface (threat-model §15 + §15.A)

The `leyline-sign-helper` Rust binary (ADR-0019, merged 2026-05-12)
holds the substrate's master signing key. Threat-model §15 documents
the attack surface in 7 rows. trust-root-friend's two adversarial
cycles on 2026-05-12 closed 5 of the 7 code-side, the first five here,
and ADR-0019's amendment of 2026-12-26 closed the sixth:

- §15.1 `/resolve` allow-list gate
- §15.2 bearer-token auth (`LEYLINE_SIGN_CALLER_TOKENS`). The vault
  sends its own token, `KEK_HELPER_TOKEN`, and asks the helper nothing
  without it (ADR-0019, amended 2026-12-23; row V.5)
- §15.3 per-caller rate-limit (independent buckets per token)
- §15.5 strict Content-Type rejection (closes CSRF simple-POST)
- §15.6 `RequestBodyLimitLayer` (closes no-Content-Length bypass)
- §15.7 the signing library's version, which ley-line-open's manifest
  names and `rs/Cargo.lock` records

§15.4 (what checks the helper's binary before it starts) is open. NEW-1
from the cycle-2 verification (supervisor templates were dropping
operators into `AuthConfig::Disabled`) is closed by the flag
`--require-auth`, with which the helper refuses to start when it is given no
caller token. `task helper:start` passes it. Neither repository ships a
supervisor template now.

Adversarial-test surface: LLO `rs/ll-open/sign/tests/host_adversarial.rs`
(owned upstream since 2026-07-09 / bead `cloister-8f4d3f`). Those tests
are ley-line-open's: cloister's gate builds the crate at the pinned
revision (`rs:sign:host`, through `rs:test`) and runs none of them. What
cloister's gate runs of this surface is the vault's side of it, row V.5,
and that build of the helper, as `task helper:start` runs it, row V.6.

---

## How to verify these claims yourself

1. **Read the threat model:** [`threat-model.md`](threat-model.md). Every
   load-bearing claim has a row with status, test pointer, and bead.
2. **Run the tests:** `task lint` runs the worker tests, the rails and their
   tests. `task verify` adds the companion smoke and the Rust audit.
3. **Read the adversarial cycle reports:** [`adversarial-cycles/`](adversarial-cycles/).
   Per-cycle findings + verification verdicts from the 7-role rotation
   (ADR-0020).
4. **Run the helper end-to-end:** [GETTING-STARTED](../../GETTING-STARTED.md#the-key-helper)
   starts it, and asks it with `curl` for a key as the vault does.
5. **Cross-implementation byte-equality:** the Python reference impl
   in `interlace-spec/0.1.0/ref-impl-py/` runs the same test vectors as
   cloister's TypeScript runtime. Both must pass; drift is a CI failure.
