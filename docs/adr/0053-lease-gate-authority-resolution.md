---
title: "ADR-0053: Unified lease-gate authority resolution"
status: Accepted (2026-12-30)
date: 2026-07-22
amends: ADR-0042
tracking-bead: cloister-220c9d
---

# ADR-0053 — Unified lease-gate authority resolution

- **Tracking bead:** `cloister-220c9d`
- **Amends:** ADR-0042 (turnkey dev seams) — keeps its safety rail verbatim,
  collapses its scattered gate checks into one resolver.
- **Pairs with:** ADR-0007 (Interlace lease), `cloister-d2db6d` (`resolveCABundle`,
  which is step 1 of this — it already centralizes the *bundle-source* axis).

## Context

The lease gate is configured by three env inputs — `INTERLACE_ROOT_PUBKEY`,
`CLOISTER_MODE`, `DEV_CA_MASTER` — read independently at **five** route call
sites (`mcp.ts`, `oci-registry.ts`, `disclosure.ts`, `vault-proxy-route.ts`,
plus `resolveCABundle`) and set by **two** launchers (`dev-bootstrap.mjs`,
`cluster-dev.mjs` via `CLUSTER_DEV_INTERLACE_ROOT_PUBKEY`).

A 5-whys (bead `cloister-220c9d`) traced the sprawl to a single root cause: the
gate **conflates three orthogonal concerns** into an overloaded
`INTERLACE_ROOT_PUBKEY` presence/value plus an ad-hoc `CLOISTER_MODE`/
`DEV_CA_MASTER` pair:

- **(A) enforce?** — encoded by whether `INTERLACE_ROOT_PUBKEY` is truthy.
- **(B) which trust anchor?** — encoded by the *value* of `INTERLACE_ROOT_PUBKEY`.
- **(C) how is the CA bundle obtained?** — fetch-notme-and-verify vs local static
  bundle, encoded by `CLOISTER_MODE=dev` + `DEV_CA_MASTER`.

These were safe to fuse when production guaranteed one reality (notme is always
the reachable, pinned authority, so A/B/C always moved together). Dev decouples
them, and every dev entrypoint invented a knob to express a combination the
fused model couldn't. Two concrete harms:

1. **The empty-value footgun.** `if (env.INTERLACE_ROOT_PUBKEY)` treats an
   *empty string* as "gate off." A production deploy that accidentally leaves it
   empty **silently serves unauthenticated** — indistinguishable from an
   intentional dev opt-out.
2. **Fragmentation.** Adding notme-in-the-loop (`cloister-d2e89a`) or a new
   route means re-deriving A/B/C by hand, inconsistently.

## Decision

Introduce **one pure resolver** — `resolveLeaseGate(env): LeaseGate` — that every
lease-gated route calls. It derives the whole gate decision from an **explicit
authority source**, so A/B/C fall out of one choice and "off" is never an
accidental empty value.

```ts
type LeaseGate = { mode: "off" | "enforce" };
```

The resolver owns **axis A only** (enforce vs off). Axes B (which anchor) and C
(bundle source) already live in `resolveCABundle` (`cloister-d2db6d`), which the
`enforce` path calls unchanged and which already fails closed on a missing
anchor. Carrying a bundle thunk on the gate would just re-wrap `resolveCABundle`,
so the gate stays a pure mode decision — no redundant indirection.

### Derivation rules (the load-bearing part)

Evaluated in order; the first match wins:

| # | Condition | Result |
|---|---|---|
| 1 | `CLOISTER_MODE=dev` **and** `DEV_CA_MASTER` set | `enforce`, static dev bundle (self-mint — harness:dev) |
| 2 | `CLOISTER_MODE=dev` **and** `INTERLACE_ROOT_PUBKEY` set | `enforce`, fetch notme + verify (dev + local notme) |
| 3 | `CLOISTER_MODE=dev` **and** neither set | `off` — the **only** silent off, and it required the explicit dev flag |
| 4 | not dev **and** `INTERLACE_ROOT_PUBKEY` set | `enforce`, fetch notme + verify (production) |
| 5 | not dev **and** no authority | **misconfigured → `enforce` with a null anchor that fails every request closed** + a loud one-shot warning — never silent off |
| 6 | not dev **and** `DEV_CA_MASTER` set | reject: dev key material outside dev mode (also caught by `lint:no-dev-mode`) |

Rule **5** is the empty-value fix: in production an absent/empty authority is a
configuration error that fails **closed** (503, `no CA trust anchor`), not an
open door. "Auth off" is reachable **only** through the explicit
`CLOISTER_MODE=dev` opt-out (rule 3). This is the same discipline ADR-0007 used
to kill `INTERLACE_DEV_BYPASS`: relax *where the trust root comes from*, never
*whether* it is checked.

### What collapses

- The five `if (env.INTERLACE_ROOT_PUBKEY)` route checks become
  `const gate = resolveLeaseGate(env); if (gate.mode === "off") …` — one shape,
  one place to reason about enforcement.
- `resolveCABundle` becomes the body of the `enforce` branch's `bundle` thunk.
- `cluster-dev.mjs`'s `CLUSTER_DEV_INTERLACE_ROOT_PUBKEY` and `dev-bootstrap`'s
  provisioning keep *producing* the env; they stop being a fourth/fifth
  independent notion of "the gate."

### Axes, now separated

- **(A) enforce** = `gate.mode`, derived once — empty is not "off".
- **(B) anchor** = internal to `resolveCABundle` (pinned pubkey or dev master).
- **(C) bundle source** = internal to `resolveCABundle`.

### Two layers: condition *and* flow

Naming the condition (`leaseEnforced`) is necessary but not sufficient — every
route still hand-wrote the *flow* around it:

```
gate on? → verify → on-fail: reject (route-specific) → on-pass: proceed (with lease)
```

That flow is where auth bugs hide (verify-after-acting, or forgetting to verify).
So a second layer owns it: **`gateAndVerify(env, nowMs, verifyArgs, {denyWhenOff?})`
→ `GateVerdict`** (`off` | `pass{lease}` | `reject{code}`). It runs, in one place:
gate → `resolveCABundle` (fail closed) → `verifyAndUpsertLease` → verdict. Each
route maps the verdict to its own response shape (JSON-RPC error / OCI `DENIED` /
401-503 / the disclosure constant-time 404) — the genuinely diverse part stays
route-local; the security-critical *ordering* is centralized. `denyWhenOff` lets
the credential vault deny even under the dev opt-out.

**Audit heuristic (feeds `cloister-bd7210`/`21e42e`).** A "consistent way to
consume" a scattered condition is a *tell*, not a fix. For each such condition,
classify by **action-diversity**:

- consumers act the **same** → hoist the *flow* to an owner (middleware / policy
  table). Stopping at a named predicate is one layer short.
- consumers act **differently** → a named condition + local action is correct.

The lease gate is the borderline that proves the rule: the **flow is shared**
(→ `gateAndVerify`), the **reject shape is diverse** (→ route-local mapping).

## Safety rail (unchanged from ADR-0042)

- `CLOISTER_MODE=dev` remains the single dev signal; `lint:no-dev-mode` still
  fails the strict gate if any committed prod-tier artifact enables a dev seam.
- Dev relaxes only the *source* of the trust root. The cert-chain verify,
  request-sig check, scope match, replay ledger run identically. **No
  per-request bypass** — `mode: "off"` is a deployment-granularity dev choice,
  not a request-level skip, exactly as today.
- Production (rule 4/5) always fetches from notme and verifies the signature.

## Consequences

- **Migration (shipped):** `src/routes/lease-gate.ts` (`resolveLeaseGate` +
  `leaseEnforced`) for the condition; `gateAndVerify` in `lease-middleware.ts`
  for the flow. All four routes (`mcp`, `oci-registry`, `disclosure`,
  `vault-proxy`) call `gateAndVerify` and map the verdict; the `verifyLease`
  methods in `mcp`/`disclosure` are deleted. `resolveCABundle` is unchanged.
  Behaviour is identical for every *currently valid* config; the only behaviour
  *change* is rule 5 (prod + empty anchor now fails closed instead of serving
  open) — a strict improvement. The test suite's implicit "gate off" default is
  made explicit via `CLOISTER_MODE=dev` in `vitest.config.ts`.
- **Testable:** `resolveLeaseGate` is a pure function over `env`; the six rules
  get a table-driven unit test (no workerd needed).
- **Unblocks:** the config-hygiene work (`cloister-21e42e`/`21f273`) inherits the
  lease-gate empty-value case as *done* here; only non-gate empty-values remain.

## Amendment 2026-12-22 — the body the gate verifies is read up to a bound, before the gate

The lease signs a request's body as it arrived (interlace-spec 0.1.0 §3.2),
so a route reads the body before the gate verifies it: the MCP edge the call
it parses, the token endpoint its form, the registry the push it stores. Each
read the whole body, however long. The registry's cap
(`DEFAULT_MAX_BLOB_BYTES`, `cloister-667ea6`) was checked after the gate had
read a copy of the body whole.

A route now reads its body once, before the gate, through one function
(`boundedBody`, `src/wire/bounded-body.ts`), as the MCP TypeScript SDK's
transport reads one (`readRequestBody`). A `Content-Length` that declares
more than the bound is refused before a byte is read, read as RFC 9110 §8.6
writes the field (`1*DIGIT`); otherwise the bytes are counted as they arrive,
and once more than the bound have arrived the read stops and the stream is
cancelled. The gate verifies the bytes read, and the route acts on the same
bytes. Each bound is one a client already meets:

| Route | Bound | Prior art | A body over it |
|---|---|---|---|
| MCP edge (`POST /mcp`) | 4 MiB | the SDK's Streamable HTTP transport, `DEFAULT_MAX_REQUEST_BODY_SIZE` | 413, JSON-RPC `-32000`, `id` null, the SDK's message |
| Token endpoint (`POST /oauth/token`) | 100 KiB | the SDK's token endpoint parses its form with `express.urlencoded`, whose limit, given none, is body-parser's 102400 bytes | 413, `invalid_request` in RFC 6749 §5.2's shape |
| OCI registry (each push) | `maxBlobBytes`, 256 MiB unless the route is given another | the cap the registry declared | 413, `BLOB_TOO_LARGE` (ADR-0029, amended 2026-12-25; `SIZE_INVALID` before) |

A bound is the route's, not the gate's: the gate takes the bytes it is given,
and what a route receives, and how it answers a body over its bound, is the
route's, as its refusal's shape is ("Two layers" above). An upload session
still may not grow past the registry's cap, however small each chunk.

**The vault route waits.** It reads its body the same way, before the lease
is checked and after its pre-auth rate bucket, and reads no bound.
credential-isolation/v1 says what the proxy answers for each of its own
refusals (Shape R: 401, 403, 404, 429; Shape U: 502, 503), and defines
neither a bound nor an answer for a body over one, so a bound here would give
the capability an answer it does not have. It waits on the capability
(threat model §11 row W.12, `cloister-ca2582`). *Amended 2026-12-28:* the
route's body is read once the gate admits the certificate, as every route's
is now, and no rate bucket stands before the gate (below). The bound still
waits.

## Amendment 2026-12-25 — a manifest has a bound of its own

The registry read a manifest up to its cap on a blob. It now reads one up to
16 MiB, the size build-cache/v1 asks a provider to support
(`leyline-schema-spec/build-cache/v1/wire/manifest-shape.md`), or up to the
cap on a blob where that is less. A manifest is stored in one call, which
carries at most 32 MiB. One over the bound gets the answer a blob over its cap
does: 413, `BLOB_TOO_LARGE` (ADR-0029, amended 2026-12-25).

A blob's cap is unchanged, and an upload is held to it whatever brings its
bytes: a request that would take the upload past it is refused before any of
its bytes are stored (ADR-0003, amended 2026-12-25).

## Amendment 2026-12-26 — an open gate admits a program, and a web page the operator names

The gate is off in one posture: dev mode with no authority (rule 3). It then
has no lease to say what a caller may do. A browser is one of the programs that
reach a gateway on its machine, and it sends what the pages it shows ask for,
so the gate asks what a browser says of them.

- **A page the operator does not name is a caller with no lease.** The gate
  asks `unnamedPage` (`src/routes/web-page.ts`), the function the MCP edge asks
  (ADR-0015, amended 2026-12-26), and refuses such a request as an enforcing
  gate refuses one that carries no lease (`-32001`), so each route answers it in
  the shape it refuses in: the registry's 401, the disclosure's 404. The
  refusal's event names the page (ADR-0085, amended 2026-12-26).
- **It is asked in the one door.** Every route that asks for a lease asks
  through `gateAndVerify`, so a route added later is covered without asking
  itself.
- **A gate that enforces reads no `Origin`.** The lease decides, and a page
  that holds one is a peer.

Which posture the gate is in is still the deployment's bindings alone, and no
request changes it (ADR-0007, amended 2026-05-08): what a request says of its
page can only have it refused.

What a route serves with no lease is not the gate's: the registry's content,
the published pages. Those are served to whoever reaches the gateway by one of
its names, which the Router asks before it looks for a route
([ADR-0002](0002-edge-router-protocol-agnostic-backends.md), amended
2026-12-26).

`test/routes/lease-gate.test.ts` holds the gate's rule, and
`test/routes/web-page.test.ts` asks a route of every kind there is what a page
gets of it.

## Amendment 2026-12-27 — a command that starts such a gateway says so (cloister-ca2582)

A gateway outside dev mode with no authority enforces, and refuses every
request that needs a lease (rule 5). Its operator learned that from the first
refusal: a 503 whose cause is in the gateway's log. A cluster of a recipe is
in that state when it is made, and stays so until its operator has read the
key its notme made and declared it.

- **`cloister init`, `cluster generate` and `cluster up` say it**, on standard
  error: where the gateway asks for a lease, what `cluster.toml` does not give
  it (the key, `INTERLACE_ROOT_PUBKEY`; the service it asks for the CA bundle,
  `NOTME`), and where the guide says how to. `up` says it before it starts
  anything. `generate --check` does not, since it is asked whether the files
  are current. One function reads the declaration for all of them
  (`noLeaseAdmitted`, `cli/lib/cluster/lease-authority.mjs`).
- **It is no refusal.** A cluster's own notme makes its key when it first runs,
  so a first start is always without one, and `/health` and what is served with
  no lease answer all the same.
- **A key given as a secret counts as given**, unread. One written in
  `cluster.toml` is read as the gate reads it, and one that is no Ed25519
  public key gives none.
- **Which requests need a lease is said once**, by the claim that takes them
  (`leased`, `src/manifest/route-claims.ts`).
  `test/routes/leased-claims.test.ts` asks a gateway with no authority for what
  each claim of every kind of route takes, and holds the word to what the lease
  check refuses.

A gateway no bundle of the cluster runs, on Cloudflare for one, takes its
settings from where it runs, and nothing is said of it.

## Amendment 2026-12-28 — a body is read once the gate admits its certificate (cloister-ca2582)

The lease signs a request's body, so each route read its body before it asked
the gate (amended 2026-12-22). Of what the gate checks, though, only the
signature is over the body. The certificate the signature is made under is
judged by the request's head alone.

**Decision.** The gate reads the body, between the two
(`verifyAndUpsertLease`, `src/routes/lease-middleware.ts`):

1. from the head: the lease's headers and their time, the certificate, what it
   claims, its epoch and its window;
2. the body, up to the route's bound;
3. the request's signature, over the bytes read;
4. what the request asks, and whether the certificate's scope covers it;
5. the replay ledger and the peer's counter, in one step.

So the gateway holds a body for a caller whose certificate its authority
signed, and for no other. A route gives the gate its bound and is handed the
bytes the signature verified, so none reads a body first. Where a request's
path says what it asks, the route says so when it asks the gate. Where the
body does, at `/mcp` and at the token endpoint, the gate has the route read it
in step 4 (`GatedRequest`). Each bound stands as it was, and so does what a
route answers a body over its own. A gate that is off asks for no certificate,
and reads a body up to the same bound.

**A message is read once its sender's signature verifies.** Nothing is parsed
that its sender did not sign, and a caller the gate refuses is told the same
whatever its message holds. A caller whose message was none MCP defines, or
disagreed with its routing headers, was told that first. A request that its
route answers in step 4, and one whose need the scope does not cover, spend no
nonce and move no counter.

**A GET or HEAD signs no content** (interlace-spec 0.1.0 §3.2), so the gate
does not read what one brings, and nothing acts on it.

**A refused caller reads why.** An answer written while its client is still
sending may never reach it. workerd closes the connection with the rest
unread, and the client meets the reset before the answer. A Worker of the
pinned workerd answered 401 over loopback to a body with its length declared,
20 times for each cell:

| Body | Node 22.23 read the answer | Go 1.24 did | Each, once the rest was read past |
|---|---|---|---|
| 100 KiB | 20 of 20 | 20 of 20 | 20 of 20 |
| 1 MiB | 20 of 20 | 10 of 20 | 20 of 20 |
| 4 MiB | 0 of 20 | 17 of 20 | 20 of 20 |
| 64 MiB | 8 of 20 | 10 of 20 | 20 of 20 |

*(That was workerd 1.20260511.1. 1.20261217.1, pinned since 2027-01-01, closes
the connection so too: of 20 clients that sent 4 MiB, and 20 that sent 64 MiB,
none in Node read the answer, and 5 and 3 in Go.)*

So the gate reads past what a request it refuses still sends, 64 KiB at a
time, and holds none of it (`readPast`, `src/wire/bounded-body.ts`). The
refusal is recorded first, and the client can use its connection again. Two
bodies are left unread:

- one whose sender waits to hear before it sends (`Expect`, RFC 9110 §10.1.1),
  since the refusal is what it hears;
- one of more than 256 MiB, the registry's default bound on a blob. It is left
  at once where its `Content-Length` says so, as Go's server leaves a body
  over a bound of its own (`maxPostHandlerReadBytes`, `net/http`).

**What is left.**

- A certificate is no secret: it goes with each request its holder makes. So
  whoever has seen one can have a body held, up to the route's bound, for as
  long as it is valid, 300 s unless the declaration says otherwise. The
  signature is what admits a request.
- The vault's route has no bound (above).
- How many requests arrive is for what stands in front of the gateway
  (threat model §13.7.6).

`test/routes/lease-middleware.test.ts` holds the order,
`test/routes/lease-gate.test.ts` that each refusal reads past what is still
sent, and `test/wire/bounded-body.test.ts` how a body is read and read past.
`gen/test/emit-workerd-code.test.mjs` sends the built gateway 64 MiB a request,
and holds its memory, and what its client reads.

## Amendment 2026-12-28 — no limit by address stands before the gate (cloister-ca2582)

The vault's route asked a limit of its own before it asked the gate
(`cloister-1d2e89`): 300 requests at once from one source address, and ten a
second after them. It was to bound what checking leases costs. No other
lease-gated route asked one.

**Decision.** No route asks one, and the module that kept it is gone.

What comes before a certificate is admitted costs little. This is the CPU the
built gateway took for one request of each kind, on the pinned workerd: the
least and the most of two runs of 2,500 requests a kind.

| A request | Answer | CPU |
|---|---|---|
| for `/health` | 200 | 54 to 55 µs |
| for a path no route takes | 404 | 185 to 195 µs |
| to `/mcp`, with no lease | 401 | 196 to 221 µs |
| to `/mcp`, its certificate signed by another authority | 401 | 298 to 319 µs |
| to `/mcp`, its signature made with another key than its certificate's | 401 | 617 to 624 µs |
| to `/mcp`, its lease's scope not covering the call | 403 | 676 to 713 µs |
| to `/mcp`, a `ping` it admits | 200 | 1,114 to 1,119 µs |

So a caller with no certificate of the authority's has the gateway spend less
than twice what a request for a path it does not serve does, and no limit held
those.

An address says little of who calls, either. The callers behind one proxy, one
tunnel or one machine share it, and they shared its limit. A caller is known by
its lease, so what holds one to a rate is kept by the peer the lease names: the
vault's budget for each peer, its cap on a peer's calls in flight, and the
service's declared rate ([ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md),
amended 2026-12-23). credential-isolation/v1 writes its 429 for a peer's budget
and for calls in flight, and for nothing before the lease.

**What is left.** How many requests arrive is for what stands in front of the
gateway, for the vault's route as for the others. An operator puts a rate limit
there where others can reach the gateway
([GETTING-STARTED §10](../../GETTING-STARTED.md#10-hardening-for-prod), threat
model §13.7.6).
