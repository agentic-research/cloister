---
title: "ADR-0058: Credentials reach the vault the way the KEK does — a declared source, resolved in-boundary"
status: Accepted (2026-12-29)
date: 2026-07-28
tags: [vault, credentials, kek, trust-boundary, declaration, dev-mode]
threat_model: docs/security/threat-model.md
relates_to:
  - 0010-vault-and-bundle-clusters.md
  - 0013-slice-grant-enforcement.md
  - 0014-pluggable-kek-source.md
  - 0021-per-bundle-vault-instances.md
  - 0042-turnkey-harness-dev-run.md
  - 0057-declaration-model.md
  - 0074-the-graph-is-derived-cluster-toml-holds-intent.md
  - 0082-one-credential-injection-applied-by-the-vault-as-declared.md
  - 0090-the-gateway-runs-what-its-cluster-directory-declares.md
---

# ADR-0058: Credentials reach the vault the way the KEK does

Tracking bead: `cloister-7c9ca6`.

Accepted 2026-12-29 as its amendment of that day, at the end, has it: a service
names the binding that holds its credential. The three parts of the Decision
below, A to C, were not built.

## Context

The vault has a working read side and no production write side.

- `vaultSlice` — appears **zero times** in `cluster.toml`,
  `manifest/cluster.capnp`, or `src/manifest/cluster-types.ts`. There is no
  schema field.

  Be precise about why, because two documents disagree. **ADR-0010 left this
  explicitly open**, §"What's still open", item 1: *"Whether `Bundle.vaultSlice`
  should appear in `cluster.capnp` as a manifest hint (tooling support…).
  **NOT for enforcement** — workerd bindings + vault `allowedSubs` enforce."*
  So its absence is an unanswered question, not an unimplemented decision.

  **CLAUDE.md:282 states it more strongly than its source supports** — "vault
  slices are the binding substrate. New bindings should land as `vaultSlice`
  declarations on a bundle" — instructing authors to use a field ADR-0010 never
  decided to create. That overstatement is itself worth correcting (this ADR
  does not fix CLAUDE.md; a separate change should).
- `putCredential` — exactly one caller: `vault-store.ts`'s `#maybeDevSeed`,
  gated on `CLOISTER_MODE === "dev"` and `DEV_VAULT_SEED`.
- `/vault/proxy` — the only vault route, and it is the read/inject side.

So today the only way a credential enters the vault is a dev seam that
`lint:no-dev-mode` exists to keep out of committed config. `task harness:dev`
works, credentials flow, the proxy injects — and every part of that path is
dev-only. The path that ships and the path that is exercised are disjoint, and
the working one must not ship.

**The "no external write route" decision is correct and this ADR keeps it.**
`vault-store.ts:451` states it deliberately: the dev seed ingests "in-boundary,
no external write route". An internet-reachable credential-write endpoint is an
attack surface worth not having. The gap is that no alternative was built
alongside it.

### What is already solved, and is the key to the answer

The **KEK** — the key that encrypts stored credentials — already has a
production-grade, non-dev, pluggable source. ADR-0014 shipped
`VAULT_KEK_SOURCE` with a scheme-routed resolver (`vault/src/kek-source.ts`):

| scheme | route |
|---|---|
| `file://` | `KEK_DISK`, a workerd disk service |
| `keychain://`, `secret-tool://` | `KEK_HELPER` — leyline-sign-helper (ADR-0019) |
| `http(s)://` | `KEK_HELPER`, deliberately helper-routed |

> Amended 2026-12-09: ADR-0014 refuses `file://`, because no deployment path
> binds `KEK_DISK` (ADR-0090 fixes the gateway's config template per image).
> A slice's `file://` source in B, and the sealed-at-deploy reading of it
> below, wait on the same thing that brings it back for the KEK: a placement
> that gives a bundle a secret as a file (ADR-0014's amendment of that date).

It is pinned to DO storage on first resolve and required equal on every
subsequent one, so an attacker cannot swap `keychain://prod` for
`env://ATTACKER` between instantiations. (Since 2026-12-23 it is pinned when
the vault takes a key from it, and a source whose key the vault refuses is not
pinned: ADR-0014's amendment of that date.)

That machinery is proven, in-boundary, and reaches host keystores from workerd —
which has no filesystem. The credential needs exactly the same thing.

## Decision

**A credential reaches the vault through a declared source, resolved
in-boundary by the vault DO at first use — the same shape as the KEK.**

Three parts.

### A. `vaultSlice` becomes a real declaration — answering ADR-0010's open question

ADR-0010 asked whether `Bundle.vaultSlice` should exist as a **manifest hint,
NOT for enforcement**. This ADR answers yes, and **changes its role**: a slice
here names a credential *source*, which is provisioning, not a hint.

That divergence is deliberate and must not be read as continuity. ADR-0010's
enforcement boundary is unchanged — workerd bindings and vault `allowedSubs`
still enforce, and a slice grants nothing. What a slice adds is *where the
credential comes from*, which ADR-0010 did not address because it had no
production write path to reason about.

```
struct VaultSlice {
  service    @0 :Text;   # vault service this credential authenticates
  source     @1 :Text;   # URL spec, same scheme vocabulary as VAULT_KEK_SOURCE
  provenance @2 :Text;   # who owns this fact (ADR-0057)
}
```

A slice declares *which* credential and *where it comes from* — never the
credential itself. A literal secret in `cluster.toml` is the thing ADR-0010
exists to prevent, and `lint:dev-escape` / `lint:no-dev-mode` already police
committed material.

### B. The source resolver mirrors the KEK's

Reuse `kek-source.ts`'s scheme routing rather than inventing a second
vocabulary. `file://` through a disk binding, keystore and helper schemes
through the helper binding. Same pin-on-first-resolve discipline: a slice's
source is pinned to DO storage and required equal thereafter, closing the same
swap attack ADR-0014 closed for the KEK.

The resolver returns the `{ upstream, credential, username?, allowedSubs }`
shape `putCredential` validates: the secret itself, which the vault presents as
the service declares. (Amended by ADR-0082, which replaced stored headers with
the stored secret.)

### C. Ingestion stays in-boundary

The vault DO resolves declared slices on first use and calls its existing
`putCredential`. That is the same in-boundary path `#maybeDevSeed` uses — the
dev seam was the right *mechanism* attached to the wrong *source*. No new
route, no external write surface, and `putCredential`'s rate-limit and
payload-validation gates apply unchanged.

## Consequences

**The dev seam becomes one source among several, not the only one.**
`DEV_VAULT_SEED` can stay as an `env://`-flavoured dev source rather than a
parallel code path, which shrinks what `CLOISTER_MODE=dev` is load-bearing for.

**`harness:dev`'s custody mode becomes operable in production.** ADR-0042's
turnkey run currently writes the API key to `DEV_VAULT_SEED`; with a declared
slice the same harness works with a real KEK and a real credential source. That
is the difference between `claude -p` being *runnable* and being *deployable*.

**The lattice gets an inhabitant.** A declared slice is a `requires` in
ADR-0027's sense, and per CLAUDE.md no input declares one today. A slice naming
a service no `[[gateway.vaultProxyServices]]` entry declares should fail the
build, exactly as harness targets now do (`cloister-742e19`).

**A rail is required in the same change.** Every declared slice resolves to a
declared service; every `holdsCredential` binding corresponds to a slice.
Without it this ADR is a comment — the failure mode `vaultSlice` has already
suffered once by being declared in prose and never in schema.

## Alternatives considered

**Operator CLI writing DO storage directly.** Same trust boundary as the dev
seed, no network surface. Rejected as the primary mechanism: on Cloudflare the
operator cannot reach a Durable Object's storage, so it cannot work in the
deployment target that motivates the vault. Viable as a local convenience later.

**Sealed-at-deploy: KEK-wrapped material shipped with the bundle.** Attractive —
no runtime dependency on a helper. Rejected as the primary mechanism because it
makes credential rotation a redeploy, and because it needs a wrapping format
this substrate does not have. Subsumed by (B) anyway: a `file://` source over a
disk binding IS sealed-at-deploy, without a new format.

**An authenticated write endpoint (lease-gated `PUT /vault/credentials`).**
Rejected. It re-introduces the external write route ADR-0010 deliberately
omitted, and its authentication would depend on the lease gate, which depends on
a CA bundle, which is fetched — a credential path with a network dependency in
its own bootstrap.

## Open questions

- **Does a slice's source resolve per-bundle or per-cluster?** ADR-0021 gives
  each bundle its own vault DO; a slice is declared on a bundle, so per-bundle
  is the natural reading. Two bundles naming the same `file://` path would then
  hold independently-encrypted copies, which is correct for isolation and
  wasteful for rotation.
- **What happens when a source resolves to nothing at first use?** Failing
  closed means a bundle cannot start without its credential; failing open means
  the proxy 401s later with a less obvious cause. The fail-closed reading is
  probably right, but it makes credential availability a boot dependency.
- **Rotation.** Pin-on-first-resolve deliberately prevents source swapping, and
  rotation is a source swap performed by the operator. ADR-0014 has the same
  tension for the KEK; whatever it settles on should apply here rather than
  being solved twice.

## Amendment 2026-12-29 — a service names the binding that holds its credential (cloister-ca2582)

What the Context found still held: outside dev mode nothing called
`putCredential`, so a deployed gateway had no credential for any service. Two
things the Decision set out to build exist since:

- A secret is an env row that names an entry of its placement's own store
  (ADR-0074 §4): a Kubernetes `Secret`, Google's Secret Manager, a variable of
  the shell that starts compose. On Cloudflare it is a secret of the Worker's.
- A service's row says where its calls go, how its key is presented, who may
  use it and how often (ADR-0082).

So one name was left to declare.

### Decision

- **The service names it**, in place of A. `credentialBinding`, on a
  `[[gateway.vaultProxyServices]]` row, is the name of the binding that holds
  the service's credential. A slice on a bundle would have said which bundle
  may use a service. The service's row says who may already, and the vault
  knows a caller by its lease and not by its bundle: nothing calls ADR-0047's
  check of a bundle's token yet (`cloister-2b98c0`).
- **The deployment gives the value**, in place of B. The bundle that runs the
  gateway declares an env row of that name with a `secret`, and lists it in
  `holdsCredential`. On Cloudflare `wrangler secret put` gives it. A resolver
  of `keychain://` and `file://` sources beside the placement's store would be
  a second way to say where a secret is kept.
- **The vault reads it at each call and stores nothing of it**, in place of C.
  The deployment keeps the secret already, and a sealed copy would be a second
  one to keep right. So the vault needs no key of its own for it, and the
  credential in use is the one the deployment gave last.
- **It is used as a stored one is.** The vault holds the caller to the row's
  `defaultAllowedSubs`, sends the credential to the row's `upstreamBaseUrl`
  alone, through the one function that injects, and refuses a secret it would
  not store. A service that names a binding has that credential and no other:
  what the vault stores for a caller of it is not read. *Amended 2026-12-31:*
  a backend that names the service asks as well, by its own name, and the vault
  is handed the row with that caller as the one it admits
  ([ADR-0092](0092-a-backends-credential-is-the-vaults.md)).
- **The name is a secret's** (`BindingName<"secret">`, `src/core-env.ts`), so
  each path is held to it as to the secrets the code names itself (ADR-0090
  §5): the render refuses an env row that writes it as a literal, and
  `lint:binding-parity` refuses an entry of it in `wrangler.toml`. It is a
  binding of its own, since what it holds is sent to an upstream. A secret the
  gateway reads for itself is refused, the vault's own key among them.
- **A run gives its key the same way**, and the dev seed is gone (ADR-0042,
  amended the same day). A harness target that declares custody needs its
  service to name a binding, and `cloister run` refuses one whose service
  names none. *Amended 2026-12-31:* the checkout's `.env.local` gives a run each
  other service's credential ([ADR-0042](0042-turnkey-harness-dev-run.md)).

### The open questions, answered

- **Per bundle or per cluster:** per cluster. The row is the gateway's.
- **A secret that is not given.** The gateway starts. A call of the service
  gets the 404 of a caller with no credential, and the audit entry names the
  binding. For a service that admits callers, `cloister cluster generate`,
  `cloister cluster up` and `cloister init` say so beforehand.
- **Rotation.** Nothing is pinned or stored, so a key is changed where the
  deployment keeps it. A process has the environment it was started with, so
  under workerd the gateway is then started again.

### What holds it

- `test/vault-store.test.ts` ("a credential the declaration names") calls the
  Durable Object: what the binding holds reaches the declared upstream as the
  service declares, a new value is used at the next call, a credential stored
  for the caller is not, and each refusal answers with the same bytes.
- `cli/test/cluster/gateway-config.test.mjs` holds what the render binds and
  refuses, and `lint/test/binding-parity.test.mjs` both paths.
  `lint:bundle-isolation` (Inv 2) holds that the gateway's host lists each
  secret it declares.
- `cli/test/cluster/vault-credentials.test.mjs` holds what a command says of a
  service with no credential.
- `cli/test/harness/run-variables.test.mjs` holds what a run gives, and
  `cli/test/harness/harness-targets.test.mjs` the target that is refused.

### What is still open

- **The vault's own store.** Nothing in the gateway calls `putCredential`, so
  nothing is sealed, and the key it would be sealed under (ADR-0014) and the
  helper that reads that key (ADR-0019) serve no call. Whether they stay, for a
  key that one caller brings, or go, is not decided here.
- **A bundle that asks the vault itself** waits on ADR-0047
  (`cloister-2b98c0`).
