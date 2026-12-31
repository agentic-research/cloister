---
title: "ADR-0040: Harness-in-cloister: cloister as the audited control + credential plane for agent harnesses"
status: Accepted (2026-12-30)
date: 2026-07-06
---

# ADR-0040 — Harness-in-cloister: cloister as the audited control + credential plane for agent harnesses

- **Tracking bead:** `cloister-f3e3ae` (L1 vault-proxied harness credentials — this ADR frames it)
- **Pairs with:**
  - ADR-0007 (Interlace substrate — the lease + attestation chain every mediated call rides)
  - ADR-0013 / ADR-0024 (slice-grant + `credential-isolation/v1` — the vault pattern the L1 proxy reuses)
  - ADR-0019 (sign-only helper — the same "hold the secret, expose only the operation" shape)
  - ADR-0009 (compute substrate portability — where agent-process *sandboxing* would live; explicitly out of scope here)
  - ADR-0033 (bd substrate binding — establishes workerd has no process-spawn, so dispatch is host-side)

Amended 2026-12-22, below: a run authenticates only in a mode its target
declares, and a target declares at least one. Amended 2026-12-23, below,
four times: the shim's certificates come from the run that started it, or
from a program it runs; the shim forwards a request to the gateway's MCP edge
and vault proxy alone; it follows no redirect; and it relays a 2xx answer on
the MCP edge once the answer's receipt verifies. Amended 2026-12-24, below,
twice: the shim keeps each receipt it verifies, with what the receipt commits
to, before it relays the answer, and a run names it a file of the run's own;
and it takes the actor's fingerprint as the gateway publishes it. Amended
2026-12-26, below: the shim relays each message as it is, less what belongs to
the connection it came on.

## Context

An agent harness — Claude Code, Codex, Gemini CLI — does two things a
substrate should care about: it **spawns agent processes** (via an
orchestrator like rosary) and it **makes LLM API calls** with a
credential (an Anthropic API key, an OAuth token). Today both happen on
the developer's host, in the clear: the API key sits in the harness's
environment, and every LLM call + every dispatch is unaudited.

Cloister already hosts rosary's MCP face as a bundle (`[inputs.rosary]`,
`cloister-cf7a3b`), so `rsry_dispatch` is reachable through `/mcp` —
auth'd by the lease gate, receipted by the §13.4 chain. The question
this ADR answers: **what does "the harness runs in cloister" mean, given
that workerd cannot spawn processes** (ADR-0033: "no filesystem and no
process-spawn primitive")?

The naive reading — "run Claude Code inside a workerd isolate" — is
impossible. A v8 isolate has no `exec`, no fork, no host filesystem. So
the honest formalization is not *compute* containment; it is **control +
credential + audit** containment.

## Decision

Cloister is the harness's **control plane, credential plane, and audit
plane** — not its compute sandbox. Three layers, with a hard boundary:

**L0 — Orchestration mediation (shipped).** rosary's MCP face runs as a
cloister bundle. Dispatch requests (`rsry_dispatch`) traverse `/mcp`, so
they inherit the lease gate (who may dispatch) and the attestation chain
(every dispatch on the record). The *decision to spawn* is mediated by
cloister; the *spawn itself* is not.

**L1 — Credential proxy (the `cloister-f3e3ae` build).** The harness's
LLM credential lives in the `CredentialVault` DO, never in the harness's
environment. The harness points its API base at a cloister route
(`ANTHROPIC_BASE_URL` → cloister); cloister injects the vaulted key,
forwards to Anthropic, streams the response back (SSE, un-buffered), and
writes a **receipt per call** (model, token counts, timestamp, caller
lease). Plaintext key bytes never cross back to the harness — the same
decrypt-inside-the-DO discipline as the vault proxy (ADR-0013). Channel
auth is mTLS + an Interlace lease, not a bearer token.

Implementation note: the existing `vaultProxy` route is lease-gated.
Stock Claude Code can use an `ANTHROPIC_BASE_URL`, but it does not mint
Interlace lease headers by itself. A deployable Claude Code L1 therefore
needs either a lease-aware local shim in front of Claude Code, an mTLS
edge that mints/attaches the lease on behalf of the harness identity, or
an enterprise gateway that already terminates that channel identity.
Without that adapter, cloister can host the proxy surface but must reject
the request safe-closed.

**Boundary (explicit, not a gap).** The agent processes and the harness
CLI **run host-side.** workerd can't contain them; cloister doesn't try.
Sandboxing the *compute* is a different substrate (ADR-0009 —
Firecracker / microVM), deferred until there is a real signal for it.
What cloister contains is the **secrets** (vault) and the **record**
(every dispatch + every LLM call attested).

## Scope of the credential claim (honesty)

The "harness never sees the key" claim is precise:

- **API-key + enterprise-gateway shapes:** TRUE — the key is vaulted;
  the harness holds only a cloister token.
- **Max / Pro OAuth subscription:** the OAuth token lives in the
  *client's* keychain by design; cloister cannot hold what the client
  mints. For that shape cloister provides **audit** (receipts) but not
  **custody**. The receipt claim ("everything's on the record") holds
  for all shapes; the custody claim ("tools never see the key") holds
  only where cloister issues or holds the credential.
- **Codex / non-Anthropic providers:** provider routing is a harness
  concern, not a new proxy primitive. Cloister declares services by
  upstream shape (`authorizationBearer`, `headerNamed`, etc.) and reuses
  the same provider-selection pattern the harness already uses rather than
  forking an Anthropic-only path. **Shipped:** two vaultProxyServices are
  declared — `anthropic` (`x-api-key`, for Claude Code via
  `ANTHROPIC_BASE_URL`) and `openai` (`authorizationBearer`, for Codex via
  `OPENAI_BASE_URL`). Both ride the one lease-gated `/vault/proxy/<name>`
  surface; adding a third provider (Gemini, a Bedrock/Vertex edge) is a
  manifest entry, not a code change — the five injection strategies in
  `src/routes/vault-proxy.ts` are exhaustiveness-checked.

## Consequences

- A harness configured against cloister gets **credential custody + a
  signed, offline-verifiable audit trail** of its LLM usage, without
  changing the harness's code — just its `ANTHROPIC_BASE_URL`.
- The main technical risk is **SSE streaming fidelity**: cloister must
  forward the token stream without buffering (latency + memory), which
  the L1 build must prove against a real Claude Code session.
- It does **not** sandbox the agent. A compromised agent process can
  still do anything the host allows; cloister only ensures it cannot
  *exfiltrate the LLM key* and cannot act *un-recorded*.
- Extends the trust boundary: the vaulted LLM credential + the LLM-call
  receipt chain are new seams. The threat model gains a section before
  the L1 code lands (house rule).

## Alternatives considered

- **Run the harness inside cloister (compute containment).** Impossible
  on workerd; would require ADR-0009's microVM substrate. Deferred.
- **Bearer-token proxy.** Simpler, but a leaked bearer is just a bearer;
  mTLS + lease binds the channel to an attested identity.
- **Do nothing (status quo).** The key stays in the harness env, calls
  stay unaudited. This ADR exists to replace that.

## Amendment (2026-07-07) — audit passthrough for OAuth subscriptions (Claude Code Max)

The "Scope of the credential claim" section above says Max/Pro OAuth gets
**audit** (receipts), not **custody**. This amendment specifies the proxy-layer
mechanism that realizes it, added after verifying Claude Code's behavior against
the docs ([code.claude.com/docs/en/llm-gateway](https://code.claude.com/docs/en/llm-gateway)):

- **Max routes through a proxy with `ANTHROPIC_BASE_URL` alone** — no API key,
  no auth token. Claude Code keeps the subscription active and forwards its own
  OAuth credential; setting `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` would
  *leave* the subscription (billing shifts). So the Max path is base-URL-only
  and there is **no key for cloister to vault**.

- **New injection kind: `passthrough`.** A `vaultProxyService` may declare
  `injection = passthrough`. The route (`vault-proxy-route.ts`) forwards the
  caller's **own** request + auth headers to the upstream and emits the
  `ProxyCallReceipt`, injecting nothing and looking up no credential. It runs
  *after* the lease + service-declaration + `allowedSubs` gates, so cloister's
  own access control still applies. This is **audit, not custody** — cloister
  records every call but holds no credential.

- **The lease/credential header collision is side-channeled.** The lease
  occupies `Authorization: Signet` on the shim→cloister hop, but the harness's
  own credential may also want `Authorization`. The shim (audit mode,
  `HARNESS_SHIM_PRESERVE_AUTH`) moves the harness's `Authorization` to
  `X-Harness-Authorization`; `passthroughToUpstream` strips the lease headers
  (`Authorization: Signet`, `x-signet-*`, `x-interlace-*`) so they **never**
  reach the upstream, then restores `X-Harness-Authorization` → `Authorization`.
  `anthropic-beta` (which carries the OAuth capability) passes through untouched.

- **Reachable today via the dev overlay.** `task harness:dev --audit` (or
  auto-selected when no `ANTHROPIC_API_KEY` is set) forces the service to
  passthrough via the `DEV_PASSTHROUGH_SERVICES` dev-mode overlay (ADR-0042),
  runs the shim with `HARNESS_SHIM_PRESERVE_AUTH`, and prints a base-URL-only
  export. Proof: `test/routes/vault-proxy-dev-mode.test.ts`. Operator-declared
  `injection = "passthrough"` in `cluster.toml` (production audit deployments)
  is a follow-up — the ordinal `@9` is reserved in both manifest schemas.
  *Amended 2026-12-22: a run with no key is in audit where its target
  declares audit, and a target that declares audit alone runs in audit with
  the key set too.*
  *Amended 2026-12-30: a vault service has one schema,
  `manifest/cluster.capnp` (ADR-0031, amended the same day). It has no
  `passthrough` member, so no declaration may hold one yet, and the follow-up
  adds it there, at the next ordinal free.*
  *Amended 2026-12-31: `DEV_RUN_SERVICE` names the one service a run changes,
  and `DEV_RUN_MODE` says that it is in audit (ADR-0042, amended the same
  day).*

The custody claim is unchanged: **API-key shapes get custody; Max/OAuth gets
audit.** This amendment makes the audit path real without pretending to hold a
key that doesn't exist.

## Amendment 2026-12-22 — a run authenticates only in a mode its target declares (`cloister-ca2582`)

**A run could take a mode its target does not declare.** A target declares
the modes a run of it takes (`authModes`, `manifest/cluster.capnp`), and the
declaration made `--audit` on a target that declares no audit a named
refusal. Custody had no such check: a run that held the target's key took
custody whatever the target declared, so a target that declares audit alone
ran in custody, vaulting a key its declaration never takes, and so did one
that declares no mode.

### Decision

**A run takes a mode its target declares, and a target declares at least
one** (`resolveAuth`, `cli/lib/harness/launch.mjs`; `declaredModes`,
`cli/lib/harness/targets.mjs`):

- `--audit` asks for audit, and a target that does not declare it refuses the
  run, as before.
- Otherwise a run that holds the target's key is in custody where the target
  declares custody, and in audit where it declares audit alone. The key is
  then not used: a confined harness is given it in neither mode (ADR-0064).
- A run that holds no key is in audit where the target declares it, as the
  amendment above selects it, and a target that declares custody alone
  refuses the run.
- A target that declares no mode is refused where `cluster.toml` is read, as
  one that declares a mode no run has is.

A run says the mode it took when it starts, and `cloister run --dry-run`
names what the harness's environment holds in each mode the target declares.

### Tests

`cli/test/harness/harness-targets.test.mjs`: the mode a run takes, or its
refusal, for each set of modes a target can declare, with and without
`--audit` and the key; and a target that declares no mode, refused where it
is read.

## Amendment 2026-12-23 — where the shim's certificates come from (`cloister-ca2582`)

The shim had one certificate source, three variables it read when it
started. The implementation note left a source that asks notme for later
(`cloister-c3c7b9`).

### Decision

**A shim has one certificate source, and asks it when a request needs a
certificate** (`src/harness-shim/certificate-source.ts`):

- **The run that started it.** `cloister run` starts the shim with a Node IPC
  channel, and the shim asks over it (`certificate-protocol.ts`). The run
  answers each request with a certificate its authority issues then
  (ADR-0042, amended 2026-12-23), or with why it issued none. The shim exits
  when the channel closes, which Node does when the run ends, however it
  ends.
- **A program.** A shim no run started runs `HARNESS_SHIM_CERTIFICATE_COMMAND`,
  an absolute path, with no arguments, and reads what it prints: one JSON
  object of three texts, each base64url without padding, the certificate's
  DER, the 32-byte Ed25519 seed of the key it names and that key's public
  key. The shim asks it as AWS's `credential_process` and kubectl's exec
  credential plugins are asked, so a deployment's source, a notme client
  among them, is a program the shim runs, not code in the shim.
- A shim given both, or neither, refuses to start, and so does one whose
  program is not named by an absolute path. The three variables are retired:
  the shim reads its settings by the names `settings.ts` lists
  (`CLOISTER_BASE_URL`, `HARNESS_SHIM_PORT`, `HARNESS_SHIM_PRESERVE_AUTH`,
  `HARNESS_SHIM_CERTIFICATE_COMMAND`), and a run starts it with none of the
  operator's (`shimEnvironment`, `cli/lib/harness/launch.mjs`).

**The shim signs only with a certificate it can use.** It holds a certificate
while it is valid now and for the `MAX_CLOCK_SKEW_MS` (60 seconds) a signed
request may take to reach the gateway, read to the second as the gateway
reads its clock (`usableAt`), and asks for the next when it is not. Requests
that need one while it asks wait for that answer; a failed ask fails them,
and the next request asks again. It refuses an identity that is not three
texts of those forms, a certificate that is not X.509 or names another key, a
seed that is not that key's, and a certificate it cannot use, and repeats
nothing a source gave it.

### Tests

`lint/test/harness-shim-cert-source.test.mjs`: each refusal of an identity,
with certificates a run's authority issued; the renewal; the run's channel
(an answer, a refusal, an unasked message, a closed channel); the program
(what it prints, an exit, a signal, a program that is not there); and the
refusals of the sources. `lint/test/harness-shim-lifeline.test.mjs` starts
the shim as a run does, and watches it ask over its channel once for two
requests, sign each with what it was given, and exit 0 when the channel
closes.

## Amendment 2026-12-23 — what the shim forwards (`cloister-ca2582`)

The shim forwarded each request it was sent to the gateway, whatever its path,
and read `CLOISTER_BASE_URL` as text with its trailing slashes cut. Its clients
use two of the gateway's surfaces: a harness's provider base URL names the
vault proxy (`/vault/proxy/<service>`), and an MCP client names the MCP edge
(`/mcp`, `docs/integration/mcp-client.md`).

### Decision

**The shim forwards a request to those two surfaces alone** (`forwarded`,
`src/harness-shim/index.ts`):

- The paths are written once, in `src/manifest/route-paths.ts`, which the
  gateway's routes read where they serve them (`McpEdgeRoute`,
  `VaultProxyRoute`, `parseVaultProxyPath`), where the MCP route is declared
  (`checkGateway`) and where it is named (the registry listing), and which a
  run reads to write its harness's base URL. The module imports nothing, so
  the shim and the CLI read it without the gateway's types.
- A request's target is read in origin-form (RFC 9112 §3.2.1). One that does
  not begin with `/`, in absolute-form or asterisk-form, is answered 400
  (`shim_not_a_path`). One that does is read onto the gateway's origin by the
  URL parser, and its surface is read from the path the parser leaves, its
  dot segments resolved, which is the path the gateway's routes read: `/mcp`
  exactly, or a path beneath `/vault/proxy/`. Any other path is answered 404
  (`shim_not_a_surface`, naming the two). Either answer comes before the shim
  asks for a certificate, so it signs nothing and sends nothing. A run waits
  for its shim with `HEAD /` (`waitForPort`, `cli/lib/harness/launch.mjs`),
  which the shim now answers itself.
- The shim signs the URL it sends, and sends the URL it signs: the gateway's
  origin, then the path and the query as the parser writes them, which is
  what Node's fetch writes on the request line. Neither a fragment nor a `?`
  with no query after it is sent, so neither is signed.
- `CLOISTER_BASE_URL` names the gateway's origin: an http or https URL of a
  host and a port, with no path, query, fragment, username or password (a `/`
  alone is the root). The shim reads it with the URL parser and refuses one
  written otherwise, naming the setting and not its value.

### Tests

`lint/test/harness-shim-surfaces.test.mjs`: the reading of a target, onto a
surface or onto none; other routes the gateway serves, and targets that are
not paths, answered by the shim with nothing sent and no certificate asked
for; a path whose dot segments reach a surface or leave one; the URL the
gateway receives and the signature over it; and `CLOISTER_BASE_URL`'s
refusals, which repeat no value.

## Amendment 2026-12-23 — the shim follows no redirect (`cloister-ca2582`)

The shim's request to the gateway followed a redirect, as `fetch` does unless
a request says otherwise. The vault's request to an upstream follows none: it
relays a 3xx to its caller, the shim, as a reverse proxy relays one (ADR-0082,
amended 2026-12-21). The shim then followed it to the address its `Location`
named: after a 301, 302 or 303 as a `GET`, and after a 307 or 308 with the
method and body it had sent, which `fetch` could not send again, so the
request failed. `fetch` drops `Authorization` when a redirect leaves the
gateway's origin and keeps every other header, so a request it followed
carried the lease's other headers there, and in audit mode the harness's own
`Authorization`, which the shim carries as `x-harness-authorization`.

### Decision

**The shim follows no redirect.** Its request to the gateway sets
`redirect: "manual"`, as the vault's request to an upstream does
(`outboundRequest`, `vault/src/inject.ts`), and a 3xx the gateway answers with
is the answer the shim relays: its status, its `Location` and its body, which
the harness's client may follow itself, as it would with no shim. So what the
shim sends goes to the gateway's two surfaces alone (the amendment above),
whatever the gateway answers.

### Tests

`lint/test/harness-shim-surfaces.test.mjs`: on each surface, for each redirect
status (301, 302, 303, 307, 308), a `POST` with a body and a `GET`, in audit
mode: the client receives the status, the `Location` and the body the gateway
wrote, the gateway receives each request once with the harness's credential,
and the address the `Location` names receives nothing.

## Amendment 2026-12-23 — the shim holds each answer on `/mcp` to its receipt (`cloister-ca2582`)

The gateway signs each 2xx answer it gives a request admitted by a lease with
a receipt, which commits to the request the lease signed and to the answer as
the gateway wrote it (RECEIPTS.md §2.1, §2.6; ADR-0007, amended 2026-12-23).
The shim relayed each answer as it arrived. It is the gateway's peer for the
harness behind it: it signs the harness's requests with its certificate, so
each receipt commits to a request the shim made, and RECEIPTS.md §8.3 has a
peer treat a 2xx without a valid receipt as failed.

### Decision

**On `/mcp` the shim relays a 2xx answer once its receipt verifies**
(`receiptVerdict`, `src/harness-shim/index.ts`), as a peer verifies one
(RECEIPTS.md §2.2.1; `verifyReceiptPLive`, `src/wire/receipt-verify.ts`):

- It is given the key the gateway signs its receipts with, the epoch it signs
  at and the fingerprint its receipts name: `HARNESS_SHIM_RECEIPT_KEY`, the
  base64 of the 32-byte Ed25519 public key, read as the gateway reads its
  root's public key (`ed25519PublicKeyBytes`); `HARNESS_SHIM_RECEIPT_EPOCH`,
  read as the gateway reads `RECEIPT_EPOCH`, 1 when unset; and
  `HARNESS_SHIM_RECEIPT_ACTOR_FP`, read as the gateway reads its actor's
  fingerprint (amended below, 2026-12-24), the SHA-256 of the key when unset.
  A shim given an epoch or a fingerprint with no key, or a setting written any
  other way, refuses to start, naming the setting and not its value.
- It verifies the receipt against the canonical bytes its lease signed, which
  the signer now returns with the headers (`signLease`,
  `src/harness-shim/lease-signer.ts`), and over the status, headers and body as
  they arrived, against its clock as the answer arrived. It asks for the answer
  in the identity coding, whatever the harness asked for, since the receipt
  commits to the answer as the gateway wrote it (§2.2.1, amended 2026-12-23),
  and reads the answer whole before it relays a byte.
- A 2xx that carries no receipt, or whose receipt fails, is answered 502
  (`shim_receipt_refused`, with the verifier's reason), as if the gateway had
  answered 5xx (§2.2.1), and the shim says why on stderr. No byte of the
  answer is relayed. A 3xx, 4xx or 5xx owes no receipt (§2.6), and is relayed
  as it is. A verified answer is relayed with its receipt.
- A shim given no key answers `/mcp` itself, 503 (`shim_receipt_key_unset`,
  naming the setting), before it asks for a certificate. It still serves the
  vault proxy, whose answers carry no receipt yet (§2.6), and streams them back
  unchecked.
- A run gives its shim its authority's key, epoch and fingerprint
  (`shimEnvironment`, `cli/lib/harness/launch.mjs`): the authority signs the
  receipts of the run's gateway (ADR-0042, amended 2026-12-23).

The gateway's emitter, which a test of the shim runs under Node, now makes a
signed 204 or 205 with a null body, as the Fetch standard makes a Response of a
null body status; workerd admitted the empty body it made before, and Node's
constructor refuses it.

### Tests

`lint/test/harness-shim-receipts.test.mjs`, before a stand-in gateway that
signs with the gateway's emitter (`lint/test/fixtures/receipting-gateway.mjs`):
a 2xx whose receipt verifies, a 204 and a 205, relayed; a 2xx with no
receipt, one another key signed, one naming another fingerprint, one of an
epoch the shim is not given, one whose body, header or status changed after it
was signed, one compressed after it was signed, and another request's receipt,
each refused with no byte relayed; a 404 and a 500 relayed; the identity coding
asked for; a pinned epoch and fingerprint honoured; a shim with no key; and
each setting's reading and refusals. `cli/test/harness/receipt-wire.test.mjs`
puts the shim before `wrangler dev`, with a client that accepts gzip.
`cli/test/harness/run-ends.test.mjs` holds the settings a run gives its shim.

## Amendment 2026-12-24 — the shim keeps each receipt it verifies (`cloister-ca2582`)

A receipt is kept by the peer it is sent to (RECEIPTS.md §2.5, §2.6): it is
the peer's record that the gateway admitted its request and answered it so,
which an auditor checks at any later time against the request it commits to
and the answer as it arrived (§2.2.2). The shim verified each receipt on
`/mcp` and relayed it with the answer, and kept none, so neither the request
nor the answer as the shim received them, which no one else holds, was kept.

### Decision

**The shim keeps each receipt that verifies, with what it commits to, before
it relays the answer** (`openReceiptLog`, `src/harness-shim/receipt-log.ts`):

- It is named a file by its absolute path, `HARNESS_SHIM_RECEIPT_LOG`, and
  opens it to append to when it starts, making it readable and writable by
  its owner alone when there is none. A path that is not absolute, a file it
  cannot open to append to or that is not a regular file, and the setting
  given to a shim with no receipt key stop it at start, naming the setting
  and not its value. A shim named no file keeps no receipt.
- It writes one record a line (JSON Lines), in the format
  `cloister/kept-receipt/v1`: the receipt as the answer carried it; the base64
  of the canonical bytes the request's lease signed, which hold its method,
  URL, time, nonce and body (interlace-spec §3.2); the answer's status, each
  header the receipt commits to and the base64 of its body, as they arrived;
  the base64 of the key the receipt was checked against; and the shim's clock
  as the answer arrived. These are what V-archival audit takes (§2.2.2;
  `verifyReceiptVArchival`, `src/wire/receipt-verify.ts`). The headers are
  read by `committedHeaders` (`src/wire/receipts.ts`), which the receipt's
  headers commitment is now computed from.
- It relays the answer once the record's line is written whole and its data
  is on the disk (`fdatasync`), as a write-ahead log acknowledges a write. So
  each answer the harness receives on `/mcp` has its record in the file, and
  a last line written in part is a record whose answer was not relayed. A
  whole record's answer may not have reached the harness, which may have gone
  away, or the shim been stopped, once the record was written.
- A record it cannot write is its own failure: the request is answered 500
  (`shim_receipt_not_kept`) with no byte of the answer, and the shim says why
  on stderr, naming the system's code for the failure and not the file's
  path. Every later record is refused the same way, so no record follows a
  line written in part. A file that ends in part of a line when the shim
  opens it is given the line's end first, and the part stays as written.
- **A run names its shim a file of its own**: `<run id>.jsonl` in
  `harness-receipts`, beneath cloister's state directory
  (`~/.local/state/cloister`, or `$CLOISTER_STATE_DIR`), by the id the run's
  directory in `harness-runs` is named by. The run makes `harness-receipts`
  readable by the operator alone before it starts the shim, and the file
  outlives the run. No grant of a confined run reaches the directory, which
  is held as `harness-runs` is (ADR-0042, amended 2026-12-22): a `--repo`
  that is it, lies inside it or holds it is refused, pointing at
  `CLOISTER_STATE_DIR` to move it. When the run ends it removes the file if
  the shim has ended and the file is empty, and otherwise says where the
  receipts are kept, or that the file could not be read. A run's receipts are
  signed by the run's own authority (amended 2026-12-23, above), whose public
  key each record carries.

The shim's check of a receipt now returns the receipt that verified, which
is kept (`receiptVerdict`). A command that audits a receipt log is outside
this amendment.

### Tests

`lint/test/harness-shim-receipt-log.test.mjs` puts the shim, named a log,
before the stand-in gateway: each verified answer relayed with its record
kept, which V-archival verification accepts, in a file made its owner's
alone; nothing kept of a 404, of a refused receipt or of the vault proxy's
answer; an answer whose record cannot be written answered 500 with no byte
relayed, and each after it; records written whole and in order though the
file system writes part of each at a time, and none after a failed write or
sync; a part line ended at open; and the setting's refusals.
`cli/test/harness/receipt-wire.test.mjs` keeps the record of an answer from
`wrangler dev` and verifies it as an auditor does.
`cli/test/harness/run-ends.test.mjs` holds the file a run names its shim and
what the run says of it when it ends,
`cli/test/harness/run-variables.test.mjs` the directory the run makes, and
`cli/test/harness/checkout-roots.test.mjs` a grant that reaches it.

## Amendment 2026-12-24 — the shim takes the actor's fingerprint as the gateway publishes it (`cloister-ca2582`)

The shim holds each receipt to the fingerprint it is given for the gateway
(amended 2026-12-23, above). It read that as the gateway read
`RECEIPT_ACTOR_FP`: 64 hex digits, in either case. That setting is retired. A
gateway's receipts name the actor its discovery index publishes (ADR-0007,
amended 2026-12-24), and a published fingerprint has one form, `sha256:` and 64
lowercase hex digits.

### Decision

**The shim reads the actor's fingerprint in the form the gateway publishes it**
(`receiptPin`, `src/harness-shim/index.ts`), by the check the gateway's own
reader makes (`isActorFingerprint`, `src/routes/actor-fingerprint.ts`):

- `HARNESS_SHIM_RECEIPT_ACTOR_FP` is `sha256:` and 64 lowercase hex digits, the
  text the gateway is given and its index publishes as `actor.fingerprint`.
  Unset or empty, it is the SHA-256 of the key, which the receipts of a gateway
  that names no actor name. Any other form stops the shim at start, naming the
  setting and not its value.
- A run gives its shim its authority's fingerprint in that form
  (`shimEnvironment`, `cli/lib/harness/launch.mjs`).

A gateway that names an actor names it in every receipt, whichever key signs.
So a shim given such a gateway's key is given the actor's fingerprint too, and
one given the key alone refuses each answer (`actor_fp mismatch`). A
fingerprint that was written as 64 hex digits gains the prefix, in lowercase.

### Tests

`lint/test/harness-shim-receipts.test.mjs` holds the form, the default and each
refusal, and puts the shim before a gateway that names an actor.
`cli/test/harness/run-ends.test.mjs` holds what a run gives its shim.

## Amendment 2026-12-26 — the shim relays each message as it is (`cloister-ca2582`)

The shim asked the gateway with `fetch`, and relayed what `fetch` made of the
answer. `fetch` writes its connection's header fields itself and refuses most of
them from its caller, decodes an answer's content, and gives an answer that
breaks off as an error in a stream. So, measured on Node 22.23.5 with a stand-in
in the gateway's place:

- A request with `Transfer-Encoding: chunked`, `Expect`, `Keep-Alive` or
  `Upgrade` was answered 502 and never sent. Other fields of the harness's
  connection were sent on, `TE` and the ones its `Connection` named among
  them.
- Of an answer's two `Set-Cookie` lines the harness received the last. An
  answer's `Content-Length` was left out, a `HEAD`'s too, and content in a
  coding `fetch` does not decode (zstd) came without the `Content-Encoding`
  that names it.
- A harness that left did not end the shim's request, so the provider went on
  writing an answer nobody would read.
- An answer the gateway broke off ended the shim's process, and a run's later
  requests were refused.

### Decision

**The shim relays each message as it is, less what belongs to the connection
it came on.** It asks the gateway with Node's own HTTP client
(`src/harness-shim/index.ts`), which gives the lines of an answer as they came,
decodes no content and follows no redirect.

- *A connection's fields stay on it.* `relayedFields`
  (`vault/src/relayed-fields.ts`) says which they are: `Connection` and each
  field it names, `Keep-Alive`, `Proxy-Connection`, `TE`, `Transfer-Encoding`
  and `Upgrade` (RFC 9110 §7.6.1), `Trailer`, `Expect`, `Proxy-Authenticate`
  and `Proxy-Authorization`. They are the ones Go's reverse proxy removes
  (`net/http/httputil`), and `Expect`, which the shim's own server answers.
  Every other line goes on, in its order, however many have its name. The
  vault reads its caller's fields by the same function (`forwardedHeaders`,
  ADR-0082). It is written in `vault/src`, which imports nothing from `src/`
  (`vault/NOTICE`).
- *A name the shim writes is never the harness's*: `Host`, `Content-Length`,
  the lease's `Authorization` and `X-Signet-*`, and `X-Harness-Authorization`,
  which is sent in audit mode alone. The shim adds its lines after it has read
  the harness's, so a harness that names one of them in its `Connection` has
  none left out.
- *Content goes on as its bytes*, in the coding it came in and with its length.
  A lease signs a `GET`'s content, and a `HEAD`'s, as empty (interlace-spec
  0.1.0 §3.2), so none is sent. An interim (1xx) answer, the text beside an
  answer's status and a message's trailers are not relayed.
- *On the vault proxy each end's leaving ends the other's exchange.* A harness
  that leaves ends the shim's request, which stops the vault's request to the
  provider (ADR-0082, amended twice 2026-12-23). An answer the gateway breaks
  off breaks off for the harness, so it takes no part of one for the whole.
- *On `/mcp` an exchange is carried to its end* once the harness's request is
  whole, though the harness has left: the receipt is the operator's record of
  what the gateway did, and a request the gateway may have served has one. An
  answer that breaks off there is answered 502, with no byte of it.
- *What failed is said on stderr*, by the error's code where Node gives it no
  message. A harness that left is no failure, and nothing is said of it.
- *The shim keeps its connections to the gateway, each idle for 4 seconds at
  most.* workerd closes one that has been idle for 5 and says nothing of it
  before, so a request sent on it then may be lost. Node's settings for its
  client hold: the certificates it trusts, and a proxy from the environment
  where `NODE_USE_ENV_PROXY` has it read one, which no run sets.

### Alternatives considered

- *Keeping `fetch` and repairing what it changes.* Some of it is not there to
  repair: once `fetch` has read an answer, nothing says which coding its content
  came in. The list would be `fetch`'s, and grow with it.
- *A proxy library.* Node's client, `stream.pipeline` and one function that
  names a connection's fields are what one would be used for here.

### Tests

`lint/test/harness-shim-relay.test.mjs` puts the shim between Node's own client
and server: the lines, content and length of a request and of an answer, in
custody and in audit; an answer's head sent before its content, and each part as
it arrives; a harness that leaves before its request is whole, before the
gateway answers and while it answers, and on `/mcp`; an answer that breaks off
on each surface; a gateway that cannot be reached; one at an https origin; and
how long a connection is kept. `lint/test/harness-shim-lifeline.test.mjs` starts
the shim with a proxy in Node's environment.
`vault/src/__tests__/relayed-fields.test.ts` holds the function.

## Amendment 2026-12-26 — the shim takes what a program on its machine sends it (`cloister-ca2582`)

The shim signs what it forwards, so whose request it takes decides what a run's
certificate is used for. It listens on `127.0.0.1`, where the programs of its
machine reach it. A browser is one of them, and sends what the pages it shows
ask it to. It says on a request that a page asked for it: Chromium 158 was seen
to write `Origin` on a page's `POST`, form, preflight and WebSocket and on a
`fetch` that reads its answer, and `Sec-Fetch-Site` on every request a page
made to `127.0.0.1` but the WebSocket.

### Decision

**The shim takes a request that a program sends it by a loopback name, and none
that a web page asked for.** It answers any other itself, 403
(`callerRefusal`, `src/harness-shim/index.ts`), before it reads what is asked:
no certificate is asked for, nothing is signed and nothing is sent.

- *The name.* `Host` is `127.0.0.1`, `localhost` or `[::1]`, in any case and at
  any port, since a forwarder may listen for the shim at another. A request
  with another `Host`, or with none, is answered `shim_not_a_loopback_name`. A
  browser writes there the name of the site it takes the shim for, whatever
  address that name has.
- *The page.* A request that carries `Origin`, whatever it holds, or a
  `Sec-Fetch-Site` other than `none`, is answered `shim_sent_by_a_page`. A
  browser writes `none` when no page asked, as for an address a person typed.
  A program that shows no page has none to name: Node's clients write neither
  field.
- *No setting adds a name or an origin.* A run gives its harness a loopback
  URL, and so do the guides an MCP client. A client that runs in a web page
  cannot use the shim.

Other servers on loopback read the same fields. wrangler's inspector proxy
takes the same three names in `Host`, and holds `Origin` to a list (4.91.0,
`InspectorProxyWorker`), and mcp-go answers 403 to a request whose `Host` is no
loopback name when it serves on a loopback address (ADR-0075 §18).

What the shim takes says nothing of which program sent it. Every program on the
machine that reaches its port is answered as the harness is, and a browser that
writes no `Sec-Fetch-Site` does not say that a page asked for a `GET`. Telling
the harness from the others is open (threat model §11 R.22).

### Alternatives considered

- *Taking JSON alone*, as LLO's key helper takes a request to sign. The vault
  proxy forwards what a provider's client sends, in the type the provider
  asks for, and a `GET` has none.
- *A secret in the URL the harness is given.* It would tell the harness from
  every other program, and is one way to close R.22. An MCP client's URL is
  written in a file an operator keeps, so how a client learns the secret is
  decided with it.

### Tests

`lint/test/harness-shim-callers.test.mjs` holds how each field is read, and
puts the shim before a stand-in for the gateway: requests by another name, and
each kind of request a page can make, with the lines Chromium 158 writes, are
answered by the shim, on both surfaces and on neither; a program's request by
each loopback name, and one for an address a person typed, reach the gateway.

## Amendment 2026-12-26 — an OCI client pushes through the shim (`cloister-ca2582`)

The gateway's registry admits each request of a push by a lease (ADR-0029), and
no stock OCI client signs one. The repository's own importer
(`task registry:import`) read an archive, printed a plan and sent nothing. A
stock client that cannot sign is what the shim is for.

### Decision

**The shim forwards a request to the surfaces it is given, and the registry is
one it may be given.** `HARNESS_SHIM_SURFACES` names them: `mcp`, `vault` and
`oci`, each at most once, with a comma between two. A shim given none forwards
to the MCP edge and the vault proxy, the two a harness uses, as it did. Any
other value stops the shim, by the setting's name.

A run gives its shim none, so nothing a run's agent sends reaches the registry
through it. A run's certificates have every scope, and what a run gives its
agent is a model and the gateway's tools.

**On the registry the shim signs the requests of a push, and no other.** The
surface is `/v2` and every path beneath it. Which requests are a push's is
written once, beside the registry's paths (`OCI_PUSH_CLAIMS`,
`src/manifest/route-claims.ts`): the `POST` that begins an upload, each request
of that upload, and the `PUT` of a manifest. The registry admits each by a
lease and signs a receipt for its 2xx answer, so the shim does with each what it
does with a request to `/mcp`: it signs it, and relays a 2xx answer once its
receipt verifies and, where the shim keeps receipts, is kept. A shim with no
receipt key answers a push 503.

The registry answers any other request whoever asks, and signs no receipt for
it. The shim sends one on with no lease, asks for no certificate for it, and
relays the answer as it arrives. A client checks what it reads by its digest,
as it does with no shim.

**A client's own `Authorization` goes to the vault proxy alone.** In audit mode
the shim carries it beside the lease, as `X-Harness-Authorization`, for the
vault proxy to give the provider. It carried it to `/mcp` too, where nothing
reads it.

**The certificate is asked for once the request is whole.** The shim asked for
it first. A layer that a client reads from elsewhere as it sends it may take
longer to arrive than a certificate has left.

`task registry:import` and its script are gone. The script would have made a
manifest of its own for the image it read, so the image would have had another
digest in the registry than where it was built. A client sends the manifest it
has.

### What a push through the shim takes

- *A certificate for the repository.* The registry asks for
  `oci:write:<name>`, so the program `HARNESS_SHIM_CERTIFICATE_COMMAND` names
  prints a certificate of that scope. Every program on the machine that reaches
  the shim's port pushes with it while the shim runs (threat model §11 R.22),
  so a shim is started for one repository and stopped after.
- *Memory.* A lease signs a request's content, so the shim holds a request
  whole to sign it, as the gateway does to verify it. An upload's may be up to
  256 MiB.
- *A minute.* The gateway admits a request whose content has all arrived within
  60 seconds of its signature. A client that sends a layer in parts has a
  minute for each.

### Alternatives considered

- *A push client of cloister's own.* Several exist, and each would have to be
  written again to sign a lease: `docker buildx`, `crane`, `skopeo`, `oras`.
- *The registry API's token authentication*, where a client told 401 fetches a
  bearer token and sends it with each request. Whoever holds the token may
  push with it. A lease is held to the request it signs (ADR-0007).
- *Forwarding the registry in every shim.* A run's agent could then write every
  repository.
- *Signing the reads too.* The registry reads no lease of one and signs no
  receipt for its answer, so the shim would ask for a certificate that decides
  nothing.

### Tests

`lint/test/harness-shim-surfaces.test.mjs` holds how the setting is read, and
which requests a shim forwards for each value of it.
`lint/test/harness-shim-registry.test.mjs` puts the shim before a stand-in for
the registry: each request of a push signed, and its answer relayed once its
receipt verifies; any other sent with no lease, and its answer relayed as it
arrives. `test/routes/oci-registry-push.test.ts` asks the registry's route for
every request its claims answer, and holds the ones it asks a lease of to
`OCI_PUSH_CLAIMS`. `gen/test/emit-workerd-code.test.mjs` pushes an image through
the shim into the built gateway, with a certificate for the one repository, and
reads it back with no lease under the digest it was pushed with.

## Amendment 2026-12-26 — a command checks the receipts a shim kept (`cloister-ca2582`)

The shim keeps each receipt it verifies, with the request and the answer it
covers, for a check at any later time (amended 2026-12-24). Nothing here made
that check. `cloister receipts verify <log>` makes it: the audit of
RECEIPTS.md §2.2.2, by whoever holds the log, of what the gateway signed.

### Decision

**The auditor names the key.** Each record carries the key the shim checked
its receipt against. A log held to the keys inside it agrees with itself, and
says nothing of the gateway, since whoever writes the file writes the key too.
So the command checks nothing until it is told whose receipts these should be,
in one of two ways:

- `--key`: the gateway's receipt key, with the epoch it signs at (`--epoch`)
  and the fingerprint its receipts name (`--actor`) where they are not 1 and
  the SHA-256 of the key. A shim pins its gateway by the same three, and one
  function reads both (`readReceiptPin`, `src/harness-shim/receipt-pin.ts`).
- `--index`: a copy of the gateway's discovery index
  (`/.well-known/interlace/index.json`), which names the actor and the key of
  each epoch it has signed at. RECEIPTS.md §2.3 asks an auditor to keep copies
  of it. The command reads a file and asks no network: a key asked for as the
  log is checked is what the gateway says today.

Told neither, it refuses. Git refuses the same way: an SSH signature carries
the key that made it, and Git verifies none until `gpg.ssh.allowedSignersFile`
names the keys to accept.

**A receipt's own epoch names the key that checks it.** The verifier's audit
form (`verifyReceiptVArchival`, `src/wire/receipt-verify.ts`) took one key,
which its caller had to choose before the receipt was read. It now asks for the
key of the epoch the receipt names, as the live check does, and refuses a
receipt of an epoch its caller has no key for. An index is refused whole unless
each entry says whether a notice marks its epoch's key as leaked (RECEIPTS.md
§2.7), so one that says nothing of a key is not read as saying the key is
sound.

**A line is a record when it is the text the shim writes for what it holds.**
One module writes a record and reads one (`src/harness-shim/kept-receipt.ts`).
To read a line it reads the values and writes the record from them again: a
line that is any other text is no record. So a line cut short is refused, and
one that names a field twice, one that holds a field the format does not have
or a header the receipt does not commit to, and one that writes its base64
another way, with no list of the ways to be wrong.

**What it says of a record is what the receipt covers**: the request's method,
URL and time, the answer's status, and the epoch and time the gateway signed
at. The key and the arrival time a record also carries are the shim's own
notes. The command checks neither, and says neither of a receipt that
verifies. Where one does not, it says when the shim held it to a key the
auditor does not name.

**What the signer wrote neither stops the check nor reaches the terminal as
written.** The actor under audit wrote the receipts. Each integer of a
commitment is at most 2^53 − 1 (RECEIPTS.md §2.1, amended 2026-12-26), so each
is one number in the command's JSON. A reason that quotes a receipt is printed
in ASCII, each other character as its escape (`asciiText`,
`cli/lib/printed-text.mjs`).

**What it answers.** It prints each line that does not verify and why, then
how many did. It exits 0 when every line does, and 3 when one does not, the
code this CLI ends with for a finding. An empty log gives it nothing to check,
so it exits 1, as `sha256sum --check` does for a list that holds no checksum.
`--json` prints what each receipt covers, in a format declared in
`manifest/cli.capnp` (ADR-0077). The command reads no checkout, so the
one-file build runs it: the auditor need not be the operator.

**A run says how to check its log.** When it ends it prints the command, with
the public key its authority signed under. The authority ends with the run, so
that line, in the operator's terminal or a CI job's log, is where the key
stands outside the log.

**A record is read whole.** A push's record holds what it pushed, on one line,
and the receipt is over all of it. Checking the record of a 32 MiB blob took
0.9 s and 0.5 GiB of memory where this was measured, and of a 255 MiB one,
about the largest the registry takes, 6.4 s and 3.5 GiB. Reading one in parts
would take a format that does not hold them as one JSON string. A line longer
than a string of Node's can be is none the shim wrote, so it is refused, and
its bytes are let go as they are read.

### What it does not say

- *That the log is whole.* A line taken out of it leaves nothing to find.
- *What a receipt under a leaked key shows.* An epoch whose key leaked is
  marked in the index by a compromise notice (RECEIPTS.md §2.7), and the
  command vouches for no receipt under it, whenever it was signed.
- *That the gateway recorded the request.* Steps 3 to 5 of §2.2.2 look for it
  in the gateway's disclosure chain.
- *Anything of the vault proxy's answers*, which carry no receipt (threat
  model §11 R.16).

### Alternatives considered

- *Checking against the key in each record when none is named.* It would
  answer another question than the one asked, and read as the answer to it.
  Whoever wants it passes that key with `--key`, and has then said so.
- *Reading a line for what it means, whatever its spacing or the order of its
  fields.* Two readers may then take one line for two records: a field named
  twice is read by one as its first value and by another as its last.
- *Leaving out of the count what cannot be read.* The shim relays no answer
  before its record is whole, so the line a stopped shim leaves in part is one
  whose answer was not relayed. The command counts it all the same, since a
  line cut later looks no different.

### Tests

- `lint/test/harness-shim-kept-receipt.test.mjs`: the format's text, written
  out; that a line is read back as what it was written from; and that no other
  text of it is a record, however the log's bytes arrive.
- `cli/test/harness/receipt-audit.test.mjs`: the check, by a key and by an
  index, and the command: what it prints, its JSON and its exit codes.
- `lint/test/harness-shim-receipt-log.test.mjs` and
  `cli/test/harness/receipt-wire.test.mjs`: the log of a running shim, checked,
  the second by the command as a process, over answers `wrangler dev` serves.
- `gen/test/emit-workerd-code.test.mjs`: the receipts of the built gateway,
  checked by the index it published, once it has stopped.
- `cli/test/harness/run-ends.test.mjs`: the command a run prints, run by a
  shell on the log the run kept.
- `gen/test/bundle.test.mjs`: the one-file build prints what the CLI does.
