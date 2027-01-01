# The gateway's routes: `src/routes/`

What a change to a route needs, beside [`src/CLAUDE.md`](../CLAUDE.md).
[`README.md`](README.md) says what each file is for.

## A route's path is where it is mounted, and it matches by its claims

Each kind of route states what it answers in `src/manifest/route-claims.ts`
(ADR-0002, amended 2026-12-24): methods, an optional host, and pathnames in
`URLPattern`'s syntax (Web Platform standard, workerd-native, no regex). A kind
that serves fixed paths states its mount there (`FIXED_MOUNTS`), an `httpProxy`
takes all of its path (`beneath`), and a tenant row what its mode matches. A
route carries its `claims`, and its `match` is `claimMatcher(claims)`
(`src/router.ts`).

- **A new path a route serves is a claim**, not a pattern compared in `match()`:
  the check reads it under Node, where the CLI runs it. `checkGateway` refuses a
  claim outside its route's path and a route the routes before it answer in
  full.
- **A request no route takes** is answered 405 where the claims name other
  methods at its path, with `Allow` naming them (`methodNotAllowed`), and 404
  where they name none (amended 2026-12-25).
- **A path read by GET is claimed for HEAD too** (`READ`), and one answer is
  written for both: the runtime sends a HEAD's without the content. The
  disclosure alone takes no HEAD, since its receipt is over the body it sends.
- **A route that relays a request whole** returns
  `relayed(binding, peer, url, request)` (`src/routes/relay.ts`), which follows
  no redirect and answers 502 when the peer gives no answer. A relay hands on no
  field of a connection, either way (`connectionFields`,
  `vault/src/relayed-fields.ts`), and an interim (1xx) response is no answer
  (amended 2026-12-26). The URL is the peer's with the client's path joined
  beneath it, never resolved against it, and a prefix comes off a path by
  `pathBeneath`.
- **Before it asks a route, the Router reads which host a request is for**
  (`src/routes/gateway-names.ts`, amended 2026-12-26 and 2027-01-01). workerd
  hands `Host` on unread, so one that says more than a host and a port names
  none (`requestedHost`). A tenant's host is its row's at every path
  (`HostClaim`). Any other must be one of the gateway's names (`unnamedHost`):
  an address, `localhost`, the placement's `CLOISTER_NAMES` or a host the
  operator's `ALLOWED_HOSTS` holds. A request for one that is not gets the 404.

## The lease gate

`verifyAndUpsertLease` (`src/routes/lease-middleware.ts`) runs the full
pipeline: header parse → clock-skew bound → cert chain verify (the master's
signature over the certificate as sent, then LLO's wasm) → claims required →
epoch + validity-window check → the declared maximum lifetime
(`[gateway.policy]`, which every lease-gated route is built with) → the body, up
to the route's bound → Web Crypto Ed25519 request-sig verify → need check →
replay check and counter upsert, in one TrustStore RPC. A request is known by
the key that signed it and its nonce, whatever certificate it comes with
(ADR-0007, amended 2026-12-26; interlace-spec 0.2.0-draft REPLAY.md).

- **A route reads no body itself.** It gives the gate its bound, and what a
  request asks, as a value where its path says it (`asks`) or as a function of
  the signed bytes where its body does (`read`), and acts on the body the
  verdict hands it. What a refused request still sends is read past (`readPast`,
  `src/wire/bounded-body.ts`), so that its sender reads why (ADR-0053, amended
  2026-12-28).
- **Every scope, a certificate's or a token's, is read by one grammar**
  (`readScope`, `src/routes/lease-scope.ts`; interlace-spec 0.2.0-draft
  SCOPES.md), and each route states what a request needs of a lease
  (`requestNeed` on `/mcp`): a valid lease alone, or a scope, which a granted
  one covers component by component (`meets`). Don't compare scope text by
  prefix anywhere.
- **The gate's posture comes from `resolveLeaseGate`**
  (`src/routes/lease-gate.ts`) per ADR-0053, and the only "off" is
  `CLOISTER_MODE=dev` *and* no authority (neither `DEV_CA_MASTER` nor
  `INTERLACE_ROOT_PUBKEY` set). Everything else enforces, "no authority at all"
  included, which enforces and then fails closed at `resolveCABundle` with
  `-32005 CA bundle unavailable`. Unsetting `INTERLACE_ROOT_PUBKEY` alone does
  **not** disable the gate. Granularity is the deployment binding, NOT a
  per-request bypass.
- **An operator is told of a cluster that gives its gateway no authority** by
  `cloister init`, `cluster generate` and `cluster up` (`noLeaseAdmitted`,
  `cli/lib/cluster/lease-authority.mjs`), and a claim says whether a lease
  admits what it takes (`leased`, `src/manifest/route-claims.ts`; amended
  2026-12-27).
- **An open gate admits programs, and the web pages `ALLOWED_ORIGINS` names**,
  an empty one naming none: `unnamedPage` (`src/routes/web-page.ts`) is its one
  reader, asked there and at `/mcp`, before the request is read, whatever the
  gate's posture (ADR-0015 and ADR-0053, amended 2026-12-26).

The gate is wired into `McpEdgeRoute.handlePost` (`cloister-b89fdb`). The
verified `VerifiedLease` (peerFp + scope + cert DER + sig) is threaded into
`callTool`, so the `bead_create` orchestrator can write attestation rows against
the same cert that authorized the call (`cloister-492c08`).

## `bead_create` crosses three objects

`src/routes/bead-create-orchestrator.ts` runs the ADR-0012 handoff
(BlobStore.put → BeadStore.writeBead → TrustStore.applyAttestation) for the one
tool that makes a bead in the gateway's own store. `McpEdgeRoute.callTool`
intercepts `tools/call bead_create` and delegates there when the lease gate is
on (threat model §8 and §11 row H.5).

`writeBead` carries the rest of it through: it stages the bead and the
attestation it is owed, where no tool reads them, hands the attestation to
TrustStore, and shows the bead once TrustStore has it. Its store's alarm takes
up a bead left staged, and the runtime holds the run to its end though its
caller leaves (ADR-0012, amended twice 2026-12-26). Step 1 puts the request's
canonical bytes, the ones the lease signed, before the bead's, and the row names
both digests (`request_hash`, `content_hash`; ADR-0007, amended 2026-12-24). The
`beads.content_hash` column links bead rows to their canonical-bytes digest.

It reads the call's arguments by `bead_create`'s schema first (`toolArguments`,
`src/tool-schemas/arguments.ts`), refusing one it does not take with -32602
before anything is written, and the row it writes is the bead the digest is over
(ADR-0003, amended 2026-12-22 and 2026-12-26).

The store's other tools (search, list, close, comment, update) stay intra-DO:
the `durableObject` backend sends each to the store as MCP's `tools/call`
(`upstreamToolCall`, `src/mcp-client.ts`, the client every request of an MCP
upstream is written and read by; ADR-0015, amended 2026-12-22 and 2026-12-23).

## A call of any other tool that writes a bead is attested around the call

Rosary shows a bead as it writes it, and the store's own `bead_update`,
`bead_close` and `bead_comment` change one in place, so what the gateway attests
is the call (`src/routes/attested-call.ts`; ADR-0012, amended 2026-12-27): a row
of what was asked, before the backend is asked, and a row of what was answered,
before the client is, with the two digests the call's receipt commits to. The
`/mcp` route names the tools (`[[routes.mcp.attests]]`), and `checkGateway`
refuses one no backend of the route can list.

`test/manifest/attested-tools.test.ts` says of every tool of the gateway's own
store, and of every one rosary's `server.json` names, whether it writes a bead
for its caller, so a rosary upgrade that brings a tool fails until someone has
read what it does. Don't map `bead_create` onto rosary's tool: the two take
different arguments (ADR-0033, Amendment 3).

## The disclosure endpoint

`GET /interlace/peers/{fp}` (`src/routes/disclosure.ts`, the `disclosure` route
kind) streams a peer's lease counter, attestation chain + pending state as
JSONL, with sealed cursors and constant-time 404 error responses (threat model
§9). Each attestation record carries the request its lease signed
(`request_hash`, `request_b64`), read from BlobStore in one call that bounds a
page's bytes (`getWithin`), so a holder of the page and the master key checks a
row without the gateway (ADR-0007, amended 2026-12-24; interlace-spec
0.2.0-draft DISCLOSURE.md, whose §5 runs as `test/helpers/disclosure-check.ts`,
held to its vector).

It is lease-gated whenever the gate enforces, not merely when
`INTERLACE_ROOT_PUBKEY` is set; the scope is `disclosure:<fp>`, the fingerprint
written as a scope value (`disclosure:sha256%3A…`). Auth-failure collapses into
the same constant-time 404 to avoid peer-existence + cert-validity oracles: the
gateway's one 404 (`notFound`, `src/routes/not-found.ts`), which the Router
gives a request for a path no route takes and a tenant row one it cannot
dispatch (ADR-0002, amended 2026-12-25).

## What the gateway gives a client to bring back is sealed for that client

TrustStore makes the key, and makes and checks each seal under it (`seal`,
`sealHolds`; `src/storage/seal-key.ts`), so no setting holds one (ADR-0015,
amended 2026-12-26). On MCP 2026-07-28 a tool may answer a call with a request
for its client's input: the state it gives with it reaches the client sealed for
that peer and that tool (`src/routes/sealed-text.ts`), and a call that brings
any other is refused before a backend is asked. A disclosure page's cursor is
sealed there too, for the page's peer (ADR-0007, amended 2026-12-27). An
`mcpProxy` backend tells its upstream only which of MCP's kinds of request the
client of the call declares that it takes (`inputCapabilities`,
`src/backends.ts`), and the edge holds every backend's result to them
(`writtenToolResult`).

## The registry takes a manifest once its repository holds what it names

`pushedManifest` (`src/routes/oci-manifest.ts`) reads what the manifest names. A
membership row is written by a push of its own content and nothing else, so a
manifest gives its repository nothing it names (ADR-0029, amended 2026-12-25).
