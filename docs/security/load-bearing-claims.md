# Load-bearing claims (and how they're defended)

The security properties cloister publishes are defended by running code and
tests, not by the ADRs that state them. This page is the short version: each
claim, what holds it, and what is still open.

The contract is [`threat-model.md`](threat-model.md), which has a row for each
invariant. A row cites the test, the rail or the CI job that holds it, or says
**OPEN** and names the work that closes it. This page names a row by its ID,
such as `L.21`, and an open one under a heading *Open* and nowhere else.
`task lint:test-contract` holds each row to the tree, and this page to the rows.

---

## Silence is evidence (§13.2)

**Claim.** Each request the lease gate admits advances its peer's counter, a
hash chain the trust store keeps. Each call that writes a bead leaves its rows
in the peer's attestation chain. Anyone who has the authority's public key can
check those rows for themselves, so a call that was answered and has no row is
one the gateway kept off the record.

| A peer can show | By | Rows |
|---|---|---|
| that each of its requests was counted | The counter folds in each request's certificate, nonce and time, so a peer computes it from what it sent. It holds no signature, and says nothing of what a request asked. | `T.3`, `T.4`, `T.10`, `D.1` |
| what it asked, of a call that wrote a bead | The attestation row holds the lease's certificate and the request's signature, and the peer's disclosure page carries the request beside them. | `H.5`, `H.8`, `H.9`, `H.11`, `D.6` |
| what it was answered | The gateway's receipt is signed over the request and over the answer's status, headers and body. | `L.21`, `L.28`, `L.31` |

[`test/security/disclosure-attestation-smoke.test.ts`](../../test/security/disclosure-attestation-smoke.test.ts)
runs it end to end: from the peer's page alone, a third party checks the row
`bead_create` wrote, and the rows of each change of the bead.

**Receipts.** Once a TLS session ends, nothing shows a third party what was
said in it, which is what a receipt is for
([RECEIPTS.md](../../interlace-spec/0.2.0-draft/RECEIPTS.md)). The gateway
signs each 2xx answer a lease admitted on `/mcp`, on the disclosure endpoint,
to a push to the registry and on the token endpoint. In a run, the run's
authority signs. Elsewhere notme's signer does, or the gateway's own
`RECEIPT_SIGNING_KEY`. With none of them, the default, nothing is signed. A
receipt names the epoch of its key. The gateway records a key of its own at
that epoch before it signs with it, and serves it at `/interlace/ca-bundle`,
so a receipt can still be checked once the key has changed (`L.29`).

One peer takes no answer without a valid receipt: the harness shim, for a 2xx
on `/mcp` or to a push (`R.15`). A run's shim keeps each receipt it has checked
(`R.17`), and `cloister receipts verify` checks the kept ones by a key its
auditor names ([ADR-0040](../adr/0040-harness-in-cloister.md), amended
2026-12-26).

### Open

- The vault route's answers carry no receipt (`W.15`), so the shim relays them
  unchecked (`R.16`).
- Where notme signs, an answer whose content has origins carries none, since
  notme's signer does not take `origins_hash` yet (`L.24`).
- A receipt that is left out shows only to a peer that asks for one. That every
  peer does is Phase 2 of RECEIPTS.md §8.3.
- An actor whose key has leaked says so by a compromise notice (RECEIPTS.md
  §2.7). The code that makes and checks one is tested, and the gateway serves
  one with the epoch it is about. No command or route makes one yet (ADR-0007).

---

## One 404 for every refused disclosure (§9.4)

**Claim.** `GET /interlace/peers/{fp}` does not tell its caller which peers
exist. A caller the gate refuses, a cursor the gateway did not give with a page
of that peer's, and a peer with no row get the same bytes, after work that does
not depend on which it was.

- `notFound` ([`src/routes/not-found.ts`](../../src/routes/not-found.ts)) writes
  the answer and takes no reason: 256 bytes and three headers, as interlace-spec
  0.1.0 §5.3 writes them (`D.3`). The Router gives it to a request for a host or
  a path the gateway has nothing for too, so a disclosure asked where no tenant
  is reads as a refused one (`D.7`).
- Each of the three asks `TrustStore.peerHasChain`, which looks for one row in
  each table and answers yes or no, so its work does not grow with a peer's
  rows. A cursor the request brings is checked beside it, whatever the gate
  said (`D.5`).
- Asked by another method, the path is answered 405 from the declaration alone,
  the same for every peer (`D.8`).

How long the answer takes is measured by `task bench:disclosure`, which no gate
runs. On 2026-05-10 a peer with no row took 0.345 ms and a refused cursor
0.285 ms, within one tick of workerd's clock. Before the probe the first took 17
times as long as the second
([the writeup](../perf/2026-05-10-disclosure-endpoint.md)).

---

## A bundle holds no credential (ADR-0013, ADR-0082)

**Claim.** Taking over a tool's server gives nobody a credential. The vault
makes the upstream request itself, and it decides who may use a credential
before it reads it.

- A service names the binding that holds its credential, a secret the
  deployment gives the gateway, which no file this repository renders holds
  (`W.18`). The vault's Durable Object reads it, writes it into the upstream
  request as the service's declaration says (`W.1`), and hands back what the
  upstream answered (`W.9`). No method of it gives out a credential.
- A caller the service does not admit is refused before the credential is read,
  with the answer a credential that is not there gets (`W.10`, `W.17`, `W.20`).
- A backend of the gateway's may name a service, and its server is then asked
  with that credential. This opens the service to no peer (`W.21`): a peer gets
  what a tool answers, and only for a call its lease names it in (`W.22`).
- A credential goes to the upstream its service declares, over TLS, and the
  request follows no redirect (`W.17`, `W.5`, `W.8`).
- The vault can also store a credential for one caller, encrypted (AES-256-GCM,
  under a key HKDF derives), and sends it only to the upstream it was stored for
  (`W.2`). Two bundles that share a vault by mistake still have rows of their
  own (`V.1`). Nothing in the gateway stores one yet
  ([ADR-0058](../adr/0058-vault-credential-source.md)).
- A Worker of a tool's that runs inside the gateway's workerd has an isolate of
  its own, and no way out but the service bindings its cluster declares.
  `lint:bundle-isolation` holds every rendered config to that (Inv 1, 4 and
  17). A tool's server that runs as a process has the network and the files its
  placement gives it: [`lint/guarantees.mjs`](../../lint/guarantees.mjs) names,
  for each placement, what holds that and what does not yet.

[`test/security/prompt-injection.test.ts`](../../test/security/prompt-injection.test.ts)
tries a bundle that has been taken over: the edges of its grant, a call for
another's credential, an identity that holds a glob, and what the store keeps.
[`vault/src/__tests__/vault-adversarial.test.ts`](../../vault/src/__tests__/vault-adversarial.test.ts)
tries hostile service names, paths, upstreams and credentials.

### Open

The gateway is the vault's one caller today. Its route admits a caller by its
lease, and names the vault it asks (`bundleIdName`,
[ADR-0021](../adr/0021-per-bundle-vault-instances.md)). A bundle that asks the
vault itself is to bring a token of its own
([ADR-0047](../adr/0047-vault-bundle-identity.md)). The check of one is built
and tested, and nothing calls it yet: the vault has no entry point for a bundle,
and nothing fetches notme's keys or asks whether one is revoked (`20.6`, `20.7`,
`20.8`; `cloister-2b98c0`).

---

## The lease check costs about a millisecond

**Claim.** Checking a request's lease adds about a millisecond.

Measured on 2026-05-10, on local workerd, the whole check took 520 µs on
average and 1 ms at the 99th percentile, which is one tick of workerd's clock.
Most of that is the one call to the trust store. While the replay ledger and the
counter took a call each, it was 925 µs and 3 ms
([the writeup](../perf/2026-05-10-lease-pipeline.md)). What refusing a request
costs was measured on 2026-12-28
([ADR-0053](../adr/0053-lease-gate-authority-resolution.md), amended that day).

`task bench:lease` measures the check again, and [`docs/perf/`](../perf/README.md)
has the other surfaces. No gate runs them. They say what the work costs on one
machine, not how long a client waits, and Cloudflare's network is another one.

---

## The key helper gives the vault its key and signs nothing (§15, §17)

`leyline-sign-helper` ([ADR-0019](../adr/0019-sign-only-helper-protocol.md)) is
ley-line-open's crate, built here from the commit cloister pins. It runs on the
operator's machine and reads keys from the keystore there. The vault asks it for
the key it seals credentials with. As `task helper:start` runs it, it signs
nothing (`V.6`).

§15 has seven rows. Six are closed:

- `15.1`: `/resolve` gives only the keys an allow-list names.
- `15.2`: each request brings a caller's token (`LEYLINE_SIGN_CALLER_TOKENS`).
  The vault sends its own, `KEK_HELPER_TOKEN`, and asks the helper nothing
  without one (`V.5`). `--require-auth`, which `task helper:start` passes, makes
  the helper refuse to start when it is given none.
- `15.3`: each caller has a rate limit of its own.
- `15.5`: `/sign` takes `application/json` alone, which a web page's form cannot
  send.
- `15.6`: a body is held to 64 KiB, whether or not it declares its length.
- `15.7`: the signing library's version is the one ley-line-open's manifest
  names and `rs/Cargo.lock` records.

ley-line-open tests the helper against an adversary
(`rs/ll-open/sign/tests/host_adversarial.rs`). Cloister's gate builds the crate
and runs none of those. It runs the vault's side (`V.5`), and that build of the
helper as `task helper:start` starts it (`V.6`).

### Open

- Nothing that starts the helper checks its binary (`15.4`).
- On Linux the helper reads the Secret Service through a client with known
  advisories, which is ley-line-open's to move (`17.14`).

---

## How to verify these claims yourself

1. **Read the contract:** [`threat-model.md`](threat-model.md) §11. Each row
   names what holds it, or says that nothing does yet.
2. **Run the tests:** `task lint` runs the worker tests, the rails and their
   tests. `task verify` adds the companion's smoke test, and the Rust trees'
   tests and audit.
3. **Read the review reports:** [`adversarial-cycles/`](adversarial-cycles/)
   has what each adversarial review found, and what became of it (ADR-0020).
4. **Run the helper end to end:** [GETTING-STARTED](../../GETTING-STARTED.md#the-key-helper)
   starts it, and asks it with `curl` for a key as the vault does.
5. **Check the wire against another implementation:**
   `interlace-spec/0.1.0/ref-impl-py/` runs that version's vectors in Python,
   and cloister's tests run them in TypeScript. CI runs the Python on each pull
   request that changes the spec. The 0.2.0 draft's vectors run in cloister's
   tests alone.
