# `test/` — the Worker's tests, run inside workerd

Tests run inside a real workerd instance via
`@cloudflare/vitest-plugin`, so DOs, SQL, Web Crypto and the
service-binding plumbing are exercised against the same runtime that
ships in production. `task lint` runs the full suite, and `task test` runs it
alone.

Top-level files cover cross-cutting surfaces:

| File | Surface |
|------|---------|
| `router.test.ts` | The `Router` dispatch chain — match-and-claim semantics, fall-through. |
| `contracts.test.ts` | Cross-component contracts not owned by any one module. |
| `mcp.test.ts` | `McpEdgeRoute` JSON-RPC lifecycle (initialize, ping, tools/list, tools/call). |
| `mcp-auth.test.ts` | End-to-end auth path: lease middleware + edge interaction. |
| `bead-store.test.ts` | BeadStore DO as an MCP server: `tools/call` alone, each tool's arguments read by its schema, a bead it does not hold as the tool's failure (`isError`), search as text, the id it gives a bead (a version 4 UUID), and the column a table made before `content_hash` gains. |
| `blob-store.test.ts` | BlobStore DO: `put` / `get` round-trip, digest stability, each write whole or not at all, and a blob over 32 MiB, which no one call to the object carries. |
| `trust-store.test.ts` | TrustStore DO RPCs: lease-and-chain advance, and `applyAttestation`, which appends a write's row or keeps the write pending, with the caller's half of it (`attest`), which makes a call that failed once more. |
| `vault-store.test.ts` | CredentialVault DO: storage, identity gating, KEK source dispatch. |
| `backends.test.ts` | A tool's result as the edge writes it: an upstream's, one that asks the client for input, a value the gateway composes, and the check each passes first (`src/backends.ts`). |
| `mcp-client.test.ts` | The gateway as an MCP client: the message it sends an upstream, how it reads the answer, and what it answers a request the upstream makes (`src/mcp-client.ts`). |
| `core-env-authorities.test.ts` | The authority a request through a connection names (ADR-0075 §18). |
| `core-env-bindings.test.ts` | What the gateway reads at a binding's name its declaration gives, and that an empty name reads nothing. |
| `edge-route-contract.test.ts` | What a route is given: the request, its environment and `waitUntil`, and nothing that says who the caller is. |
| `vault-caller-departure.test.ts` | A caller that goes away stops the vault's request to the upstream (ADR-0082). |
| `obs-log.test.ts` | The structured log: its fields, a value it keeps out, and an error with its causes (`src/obs/log.ts`). |
| `env.d.ts` | The type of the `env` a test takes from `cloudflare:test`: the gateway's `Env`. |
| `tsconfig.json` | The type check of the tests (`task type-check`). |
| [`CLAUDE.md`](CLAUDE.md) | What a new test here needs to know: Claude Code loads it once a session works here. |
| `helpers/` | Shared test fixtures — `signed-request.ts` builds a valid lease envelope for any test that hits `/mcp`; `declared.ts` gives the gateway, or the `mcpProxy` backend, of the part of a declaration a test writes, each other field as the declaration's reader gives it; `disclosure-check.ts` checks a disclosure page's records as a holder of the page and the master key does (interlace-spec 0.2.0-draft `DISCLOSURE.md` §5); `path-suffix.ts` derives what a lease signs in the URL's place (`URL-CANONICALIZATION.md` §5), which the gateway does not; `after-answer.ts` is a request's `waitUntil`, with what it was given; `refuse-rows.ts` makes a store's table refuse rows, for a test of what follows a write that fails, or takes it away, for one of what follows a read that fails. |

## Subdirectories

### `security/` — threat-model conformance

| File | What it asserts |
|------|----------------|
| `security/cross-do-recovery.test.ts` | End-to-end fault injection of the BlobStore → BeadStore → TrustStore handoff. Closes the test-coverage gap acknowledged in threat-model §13.4. Per `cloister-fff647`. And of a push to the registry, at each store it writes to (ADR-0029, amended 2026-12-25). |
| `security/disclosure-attestation-smoke.test.ts` | Production cross-DO `bead_create` orchestrator + the disclosure endpoint, on the gateway as declared: signed envelope → orchestrator runs → a third party reads the peer's page under a lease of its own and checks the row with the authority's key: the page's receipt, the request the row's signature covers, the counter's head, and the bead its digest names. Per `cloister-492c08`. And of an update, a comment and a close: the two rows of each call name the bytes its caller holds of it, and the bead's audit finds its creation and each change (ADR-0012, amended 2026-12-27). |
| `security/cross-tenant-vault.test.ts` | Under `VAULT_KEK_TENANT_SCOPED` each vault derives a key of its own from the cluster's, so what one tenant's vault wrote another's cannot read (threat model §13.7.2 and §13.7.3, ADR-0030 §A3). |
| `security/prompt-injection.test.ts` | A fully-compromised bundle (attacker code in its own V8 isolate) cannot exfiltrate credentials outside its slice grant. Demonstrates the ADR-0013 enforcement claim. Per `cloister-74ce00`. |

### `vault/`

| File | What it asserts |
|------|----------------|
| `vault/multi-tenant-isolation.test.ts` | Two layers of vault isolation: manifest-enforced distinct DO IDs per bundle (binding layer) + crypto-enforced KEK derivation (envelope layer). Per `cloister-26546a`. |

### `spec/` — what a specification says, held on the gateway

| File | What it asserts |
|------|----------------|
| `spec/fixture-mcp-server.ts` | A strict-assert MCP server fixture that surfaces spec violations as recorded assertion targets. Phase 0 of ADR-0015. |
| `spec/mcp-proxy-server-compliance.test.ts` | What cloister-as-MCP-Proxy-Server owes its upstreams, on the current revision and on the sessionless one (ADR-0015): the lifecycle, version negotiation, the session's id and a new session once it expires, no client's token passed on, and roots. Per `cloister-a2b76f`. |
| `spec/interlace-disclosure.test.ts` | interlace-spec 0.2.0-draft `DISCLOSURE.md`'s vector: it is built from 0.1.0's vectors, each of §5's steps passes and refuses what it lists (through `helpers/disclosure-check.ts`), and the gateway's route writes its page. |
| `spec/interlace-origins.test.ts` | interlace-spec 0.2.0-draft `ORIGINS.md`'s vectors: each set's canonical text and digest, and what a reader derives from it. |
| `spec/interlace-receipts.test.ts` | interlace-spec 0.2.0-draft `RECEIPTS.md` on the gateway's own answers: which carry a receipt, what it commits to, and both checks of it. |
| `spec/interlace-replay.test.ts` | interlace-spec 0.2.0-draft `REPLAY.md`'s vectors: which certificates are taken, and which requests are new. |
| `spec/interlace-url-canonicalization.test.ts` | interlace-spec 0.2.0-draft `URL-CANONICALIZATION.md`'s vectors: the path-suffix each side of a request derives (through `helpers/path-suffix.ts`), and the bytes a lease signs over it. |

### `routes/` — per-route handler tests

The suites of [`src/routes/`](../src/routes/), each named for the file it
tests or for what it holds of several (`oci-cross-tenant-isolation.test.ts`,
`vault-proxy-reserved-headers.test.ts`). The suites of `mcp.ts` are at the top
level.

### `integration/` — pipeline-level e2e (added 2026-06-22 cycle)

| File | What it asserts |
|------|----------------|
| `integration/multi-tenant-dispatch.test.ts` | Multi-tenant reality smoke through `instantiate()` → TenantDispatchRoute → real fetch probes across 3 tenants (mixed SNI + path-prefix), byte-equivalent 404 across every "did not dispatch" path, concurrent probe stress on the WeakMap cache + unwired-binding throttle. Per `cloister-92e846` + `cloister-9339c0`. |
| `integration/recipe-multi-tenant-instantiate.test.ts` | The recipe's own `gateway/gateway.json` (held to its `cluster.toml` by `recipes:check`) → `readGatewayDeclaration()` → `instantiate()` → `TenantDispatchRoute.match()` semantics. Per `cloister-c2bd47` + `cloister-6a19bc`, and ADR-0090. |
| `integration/rsry-backend-e2e.test.ts` | rsry_* mcpProxy backend tools/list passthrough (no double-prefixing per `cloister-8ede3f`), claim-routing logic, instantiate() integration, ADR-0033 Open Q #2 (prefix collision with bd_/bead_/mache_/lsp_). Per `cloister-c2bd47`. |

### `manifest/` — runtime + backends

The suites of [`src/manifest/`](../src/manifest/): a declaration read, checked
and made into routes, each kind of backend, and what this repository's own
declaration says (`attested-tools.test.ts`, `rsry-backend.test.ts`).

### `wire/` — the formats

The suites of [`src/wire/`](../src/wire/), most named for the file they test.
`cross-check.test.ts` reads what capnp writes, kept in `wire/fixtures/`, and
`llo-net-vectors.test.ts` ley-line-open's vectors, in
`fixtures/llo-leyline-net-v1/`.

### `storage/` — DO storage helpers

The suites of [`src/storage/`](../src/storage/): canonical encodings, each
table, and each store's alarm. `falsifiability.test.ts`
is the witness that the storage-substrate hypothesis can be proven or
refuted by test, not just by inspection. See `cloister-df79a5`.

### `perf/` — benchmark harnesses (opt-in)

| File | Task target | What it measures |
|------|-------------|-------------------|
| `perf/lease-pipeline.test.ts` | `task bench:lease` | Per-step latency of the lease verifier pipeline. |
| `perf/tools-call-dispatch.test.ts` | `task bench:dispatch` | `tools/call` dispatch overhead, per backend kind. |
| `perf/trust-store-contention.test.ts` | `task bench:trust-store` | TrustStore singleton-DO RPC contention under N concurrent peers. |
| `perf/disclosure-endpoint.test.ts` | `task bench:disclosure` | JSONL throughput on chain replay. |
| `perf/oci-registry.test.ts` | `task bench:registry` | OCI registry push and pull: monolithic and chunked uploads, manifest PUT and GET, blob GET, at three sizes. |

These are **excluded from `task lint` / `task test`**. They run under
`vitest.bench.config.ts`, against the Worker the tests run against: it takes
its worker config from `vitest.config.ts`. Result writeups live in
[`docs/perf/`](../docs/perf/).

## How the suite maps to claims

The threat-model contract document
[`docs/security/threat-model.md`](../docs/security/threat-model.md) §11
holds the test-vs-claim accounting table — every row links a security
claim from ADR-0007 / 0011 / 0012 to the specific test that witnesses
it. If you're adding a new seam (cert mint, bundle fetch, lease step,
counter write, cross-DO handoff, disclosure endpoint, compute
substrate), extend the model first and add the witnessing test before
the implementation.
