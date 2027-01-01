---
title: "ADR-0002: cloister as SSE/HTTP edge router with protocol-agnostic backends"
status: Accepted
date: 2026-04-28
tags: [architecture, routing, mcp, sse, workerd, capability]
supersedes_framing: [ADR-0001]
---

## Context

ADR-0001 framed cloister as "a portable MCP gateway." That framing is too narrow and is
already misleading the implementation. Two facts force a reframe:

1. **MCP is a JSON-RPC convention layered on SSE/HTTP.** The wire is just `text/event-stream`
   for the server-push side and `application/json` for `POST /mcp`. The router does not need
   to know about MCP to deliver bytes; MCP is one *tenant* of an SSE/HTTP edge.

2. **notme has a no-network local vault.** The vault is reachable only via workerd service
   binding — an unforgeable intra-process reference. cloister is the *only* thing on the
   network in front of it. Fewer knobs than Istio because the substrate (workerd service
   bindings + `globalOutbound` per-binding) already enforces what Istio bolts on with sidecars
   and a CA.

Concrete consequences this ADR must support:

- `cloister-ac8bcf` will add an `lsp_*` tool family that egresses over HTTP/UDS to
  `notme-proxy` → `leyline daemon --mcp-port`. Tool prefix routing must extend without
  touching the existing `bead_*` path.
- `cloister-acbf27` (CC plugin) is a pure MCP client of the edge — it does not see backends.
- Future tenants on the same edge: identity HTTP (already present), gRPC over h2 (workerd
  supports it natively), raw WebSocket streams.

The hardcoded if/else in `src/index.ts` (`if pathname === "/mcp"`, `if startsWith("/identity/")`,
`if toolName.startsWith("bead_")`) does not scale to that surface and will collide with the
parallel agent runs on `cloister-ac8bcf`.

## Decision

Two layers of routing, each with a small explicit interface.

### 1. `EdgeRoute` — outer HTTP/SSE multiplexing

```ts
interface EdgeRoute {
  match(request: Request): boolean;
  handle(request: Request, env: Env): Promise<Response>;
}
```

A `Router` holds an ordered table of `EdgeRoute`s and dispatches first-match-wins, falling
through to a 404. Routes are constructed once at module load; they read from `env` at
`handle` time (env is per-request). Concrete routes today:

- `HealthRoute` — `GET /health`, returns service metadata
- `NotmeIdentityRoute` — `/identity/*` → `env.NOTME` service binding (vault, no-net)
- `McpEdgeRoute` — `GET|POST /mcp`, owns SSE + JSON-RPC dispatch, fans out to `ToolBackend`s

Future routes plug in without touching existing ones (e.g. a `GrpcEdgeRoute` matching
`content-type: application/grpc`, a `WebSocketRoute` matching `upgrade: websocket`).

### 2. `ToolBackend` — inner MCP tool dispatch

```ts
interface ToolBackend {
  tools(): McpTool[];                                        // self-advertises in tools/list
  handles(toolName: string): boolean;                        // typically a name-prefix check (amended 2026-12-22)
  invoke(name: string, args: Record<string, unknown>, env: Env): Promise<unknown>;
}
```

`McpEdgeRoute` aggregates registered backends:

- `tools/list` returns the union of all `backend.tools()`
- `tools/call` finds the first `backend.handles(name)` and delegates `invoke(...)`
- Unknown tool → JSON-RPC `-32601` (`-32602` since the amendment of 2026-12-22, below)
- A backend signals a structured failure by throwing `JsonRpcInvocationError(code, message)`;
  unknown throws map to `-32603 internal error`

Concrete backends today:

- `BeadToolBackend` — `bead_*` → `env.BEAD_STORE` Durable Object, keyed by `args.repo`

Concrete backends planned (not part of this ADR's scaffold):

- `UdsHttpToolBackend` — `lsp_*` → `notme-proxy` via UDS (cloister-ac8bcf)
- `HttpToolBackend` — generic HTTP egress (rosary, future leyline-direct)
- `ServiceBindingToolBackend` — generic intra-process proxy via a `Fetcher` binding

### Protocol-agnosticism contract

The router never imports MCP types. The MCP route is one tenant; identity is another. The
edge does not assume JSON-RPC, SSE, or any specific application protocol. New tenants are
new `EdgeRoute`s.

### Capability boundary

Backends receive `env` only at `invoke` time. A backend cannot capture `env` at construction
and cannot reach bindings other than what `env` exposes. The unforgeable-reference property
of service bindings is preserved end-to-end.

## Consequences

**Positive:**

- `cloister-ac8bcf` becomes one new file (`src/backends/lsp.ts` implementing `ToolBackend`)
  plus one line in the route table. No edits to `McpEdgeRoute`, no edits to `BeadToolBackend`.
- `cloister-acbf27` is unaffected — the CC plugin is a JSON-RPC client; it sees the edge,
  not the backends.
- `tools/list` aggregation is the obvious place to enforce a "no duplicate tool names"
  invariant (testable, table-driven).
- Each `EdgeRoute` and `ToolBackend` is a plain class — unit-testable without `SELF.fetch`.
- Future protocols (gRPC, WebSocket) extend the table; existing routes do not change.

**Negative / risks:**

- Indirection cost: ~100 LOC of glue (`router.ts`, `backends.ts`, three route classes, one
  backend class). Worth it because the existing surface is *already* heterogeneous (DO,
  service binding, HTTP env-var) and was being faked behind sequential `if`s.
- `EdgeRoute.match` is called for every route on every request. With 3–6 routes this is
  free; if the table grows beyond ~20 we revisit (e.g. trie or method/prefix index).
- `ToolBackend.handles` uses prefix matching (amended 2026-12-22: a backend whose tools are
  declared handles those alone). Two backends claiming the same prefix is a
  silent first-wins bug. The router enforces this with a startup check (duplicate tool name
  in `tools/list` aggregation = throw). Amended 2026-12-23, below: no two backends can list
  one name, which the manifest check holds, and a backend that can list no tool is refused.

**Out of scope for this ADR:**

- Auth/JWT middleware on `POST /mcp` (stays in ADR-0001's work items)
- The CC plugin LSP-stale-didChange protocol (cloister-acbf27)
- The lsp_* UDS backend implementation (cloister-ac8bcf)
- gRPC tenant route

## Work items

- [x] Land the `Router` + `EdgeRoute` + `ToolBackend` scaffold in `src/` (commit `c176e4e`)
- [x] Migrate existing `bead_*` and `/identity/*` paths through the new abstraction
- [x] Add contract tests: route matching, tools/list aggregation, backend isolation,
      duplicate-tool detection
- [x] (cloister-ac8bcf) Implement `LspToolBackend` exposing `lsp_*` over HTTP to
      `LLO_MCP_URL`, register it (commit `45cc5cb`). Note: shipped as HTTP rather than
      UDS — UDS is fronted by `notme-proxy` in prod, so cloister stays HTTP-only.
- [x] (cloister-acbf27) Add `LeylineLifecycleBackend` (`reparse | enrich | status`) and
      ship the `cloister-stale-sync` Claude Code plugin in this repo (commit `c46a8f5`).
      Plugin auto-fires `reparse` on every Edit to keep `lsp_*` results fresh.
      **Superseded 2026-07-27 (cloister-68e5ed):** the plugin half was retired.
      ley-line-open ships `leyline-stale-sync` (`wrappers/claude-code`), which
      talks to the daemon directly; LLO owns the parse / LSP surface per
      ADR-0035, and running both double-fired `reparse` on every edit. The
      `LeylineLifecycleBackend` half of this item still stands.
- [x] Add `LLO_MCP_URL` to both `wrangler.toml` and `config.capnp` (commit `4f970f6`)

## Amendment — 2026-05-11 (cloister-c9922f)

**First non-MCP tenant has landed.** `WellKnownIdentityBridgeRoute`
publishes the cluster's existing Interlace identity (master pubkey +
manifest-declared capabilities) under three additional standard wire
formats — OIDC discovery + JWKS, WebFinger, Nostr NIP-05 — plus a
minimal `client_credentials` OAuth2 token endpoint at `/oauth/token`.
Five concrete paths share one `EdgeRoute` entry in `cloister.capnp`
because they all project the same underlying identity surface; the
handler's `match()` dispatches by URL pathname.

This validates the protocol-agnostic framing this ADR introduced:
adding the bridge required zero edits to `McpEdgeRoute`, `BeadStore`,
or `lease-middleware`. One new `RouteKind` variant
(`wellKnownIdentityBridge`), one new file
(`src/routes/well-known-identity.ts`), one new branch in
`runtime.ts`. The token-signing delegation reuses the existing NOTME
service binding (the same one `notme-bundle-fetcher.ts` calls for
the CA bundle) — no new trust boundary.

The MCP+identity routing fabric is now demonstrating two tenants of
genuinely different shapes (JSON-RPC over POST vs JRD/JWK/JWT over
GET+POST). Adding further tenants (gRPC, WebSocket, anything HTTP-
shaped) plugs into the same table without touching the substrate.

## Amendment — 2026-05-11 (cloister-cabd57)

**Second non-MCP tenant has landed.** `OciRegistryRoute` serves the
OCI Distribution Spec v1.1 read-only pull path at `/v2/*`. The wire
shape has nothing in common with MCP JSON-RPC or the identity
bridge's JWK/JRD: binary content, content-addressed multi-step
semantics, opaque `application/vnd.oci.image.*` media types, multi-
segment repository paths. Yet the integration touched only one new
`RouteKind` variant (`ociRegistry`), one new file
(`src/routes/oci-registry.ts`), and one new branch in `runtime.ts` —
exactly the same shape as the identity-bridge integration.

The substrate reuse runs deeper than the seam: blob bytes flow from
`BlobStore`, the same DO that holds bead canonical bytes for the
ADR-0012 cross-DO handoff. The OCI digest `sha256:<hex>` *is* the
BlobStore key (sans-prefix). Only the mutable tag → manifest pointer
needed a new table (`TrustStore.registry_tags`); everything else is
the existing content-addressed monoid (ADR-0003 phase 1).

Three tenants of genuinely different wire shapes (MCP/JSON-RPC,
identity-bridge/JRD+JWK, OCI/binary-CAS) now ride the same router
table with no cross-cutting changes. The protocol-agnostic framing
holds. Adding gRPC, WebSocket, or `application/grpc-web` plugs into
the same seam — confidence in ADR-0002 is no longer theoretical.

## Amendment — 2026-12-22 (cloister-ca2582)

**An unknown tool is `-32602`.** §2 had `McpEdgeRoute` answer a tool no
backend handles with `-32601`, JSON-RPC's code for a method that does not
exist. The method, `tools/call`, exists, and MCP has an unknown tool name
answered with `-32602` (`InvalidParamsError`, 2026-07-28), so the edge now
writes that. What a backend's `JsonRpcInvocationError` carries when an
upstream refuses a call is decided in ADR-0015's amendment of the same date.

**A backend whose tools are declared handles those alone.** §2 had `handles`
be, typically, a check of the name's prefix, and the four kinds whose tools
are all declared (`durableObject`, `serviceBinding`, `leylineNet`,
`udsForward`) answered every name under theirs (`DeclaredTools`,
`src/manifest/spec.ts`). `tools/list` offers the declared tools alone, so a
call of another name under the prefix is of a tool the client was never
offered. The backend passed it on, and the bead store answered it with
`-32601`, as a method it does not serve. Each of the four now handles the
tools it declares, so the edge finds no backend for any other name and
answers it as unknown. The prefix still names a backend's tools: the manifest
check refuses a declared tool that does not start with it
(`src/manifest/check.ts`). `mcpProxy` derives its tools from its upstream, so
it claims by its prefix or its `claims` as before, and its upstream answers a
name it does not serve. The bead store's `bead_get`, which it serves for
cloister's own reads and no declaration lists, is no longer reached through
the edge. A test holds every tool a Durable Object backend declares to a
method its store serves (`test/mcp.test.ts`).

## Amendment — 2026-12-22, the bead store's tools (cloister-ca2582)

The amendment above left `bead_get` in the bead store, unreached through the
edge. Only tests called it, and no declaration lists it, so it is gone: the
store serves the six tools its declaration lists and answers MCP's
`tools/call` for each (ADR-0015, amended 2026-12-22). The test holds every
tool a Durable Object backend declares, in this repository's declaration and
in each recipe's, which `cloister init` copies as it is, to one the store
serves: a call of it reaches the tool's schema, which names what its
arguments lack (`test/mcp.test.ts`).

## Amendment — 2026-12-23, work after the answer (cloister-ca2582)

**A route is handed what keeps its work running after it answers.** §1's
`handle(request, env)` gave a route no way to keep work it starts running
once it has answered, and the runtime may cancel what a request started then:
an execution context's `waitUntil` is what keeps it. The MCP edge accepts a
notification with 202 before it acts on it (ADR-0015, amended 2026-12-23), and
when a legacy client says its roots changed, it tells each upstream it
proxies after that answer. It started a request to each and handed none of
them to anything that keeps them running. `handle` takes a third argument:

```ts
interface AfterAnswer {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeRoute {
  match(request: Request): boolean;
  handle(request: Request, env: Env, afterAnswer: AfterAnswer): Promise<Response>;
}
```

The Worker's `fetch` hands the Router the request's execution context, and
the Router hands each route an object of its own that holds the context's
`waitUntil` alone (`src/router.ts`). The context itself is never handed on: it
carries the props a binding sets (`ctx.props`), which would give a route a
slot for an identity its caller asserts, and the route interface has none
(cloister-99a85a). `waitUntil` takes a promise and returns nothing, so no
value reaches a route through it. A route that does nothing after it answers
declares the two parameters it reads. `test/edge-route-contract.test.ts` holds
the Router to the three arguments, the third to that one function, and the
work a route hands it to the request's own `waitUntil`;
`test/contracts.test.ts` holds the edge's 202 to come before the upstreams
are told, each under `waitUntil`.

## Amendment — 2026-12-23, one backend per tool name (cloister-ca2582)

**`handles` names the tools a backend lists, and no two backends can list one
name.** The Consequences had two backends that claim the same prefix be a
silent first-wins bug, held by a startup check of duplicate names in
`tools/list`. The check compares the tools each backend lists when the edge
is built, and an `mcpProxy` backend lists its upstream's tools only once it
has asked for them, so it compared none of them; the manifest check compared
prefixes for equality, so prefixes that nest passed it. An `mcpProxy` backend
claimed by its prefix or its `claims` (the amendment of 2026-12-22, above),
and a backend that claims also handled each claimed name without its
`stripPrefix`, a name another backend may list. The edge sends a call to the
first backend whose `handles` answers yes, so two that both did were decided
by the order of the declaration.

An `mcpProxy` backend now handles the names it declares and the names it
lists for its upstream's tools, each computed from the declaration alone
(ADR-0006, amended 2026-12-23). The manifest check takes the names each
backend of a route can list, whatever its kind, and refuses two backends
whose names meet (`src/manifest/check.ts`). So at most one backend handles a
name, and the edge's first match is its only match. The startup check stays,
over the tools the backends declare.

## Amendment — 2026-12-23, a backend that can list no tool (cloister-ca2582)

**A backend that can list no tool is refused.** Since the amendment of
2026-12-22 a backend serves the tools it declares, and an `mcpProxy` whose
`dynamicTools` is true its upstream's as well. One that declares none and
lists none of its upstream's is a route no call reaches, and the manifest
check passed it. The `agent-cluster` recipe declared one: a `leylineNet`
backend for `rsry_*` with no tools, whose companion names an image nothing
builds (the companion of ADR-0005 is unwritten). The check now reads the
names each backend can list from its declaration (`listableNames`) and
refuses one that can list none, naming it (`src/manifest/check.ts`). The
recipes that run rosary reach it as the repository's own declaration does:
an `mcpProxy` backend for `rsry_*` over the connection `ROSARY_BUNDLE`,
which lists rosary's tools. `agent-cluster` runs rosary on a unix socket in
place of the companion, and `rosary-dev`, which connected rosary but
declared no backend for its tools, declares that backend.

## Amendment — 2026-12-24, a route's path is where it is mounted (cloister-ca2582)

**A route's path is its mount.** §1 has the router ask each route's
`match()` in order and give a request to the first that takes it, and the
schema called `Route.path` a prefix. Each kind now states what it answers as
claims: sets of requests named by their methods, an optional host, and
pathnames written in URLPattern's syntax as whole segments
(`src/manifest/route-claims.ts`). A route's `match()` is built from its
claims (`claimMatcher`, `src/router.ts`), and each claim lies at or beneath
the route's path, so a route answers only requests at its path or beneath
it, segment by segment.

**A kind that serves where a specification or a client looks for it is
mounted there.** The OCI distribution API's endpoints are fixed beneath
`/v2`; RFC 8615 places the well-known URIs at a host's root, and the
identity bridge serves its token endpoint, `/oauth/token`, beside them, so
the bridge is mounted at `/`; the MCP edge is at `/mcp`, where a run's shim
forwards. Each such kind's mount and claims are stated once (`FIXED_MOUNTS`),
and the check refuses the kind declared at any other path, naming its mount.
The declarations this repository ships move with it: the disclosure route
is mounted at `/interlace/peers`, the identity bridge at `/`. An `httpProxy`
route answers its path and every path beneath it. A `tenantDispatch` row
answers what its mode matches: an SNI row every path at its host, so its
route is mounted at `/`, and a path-prefix row its prefix and every path
beneath it. A row's value is a host or a path a request can carry, or the
table refuses it, and a row whose prefix is `/` takes every path and strips
nothing.

**A route the routes before it answer in full is refused.** The check
compared paths as text and refused two routes at one path. Two routes may
share a path, or one be mounted beneath another, so long as each answers some
request: an `httpProxy` at `/` declared after the identity bridge serves every
request the bridge does not. The check now refuses a route with a claim whose
every request (its methods, its host and its pathnames) the routes before it
answer, naming the routes that answer first, and a tenant row the rows before
it answer, in the order the table reads them (`unreachable`). A claim that
names a host is read before every claim that names none since 2026-12-26 (the
last amendment below). The check reads a pattern as URLPattern reads it, under
Node too, where the CLI runs it: `test/manifest/route-claims.test.ts` holds the reading to URLPattern
over every pathname up to a length, each route's `match()` to its claims, and
the containment the check decides to a count over every request up to a
length.

## Amendment — 2026-12-24, a HEAD is answered as its GET (cloister-ca2582)

**A route answers a HEAD wherever it answers a GET.** RFC 9110 has a server
support both (§9.1), and has a HEAD's answer be its GET's without the content,
under the fields the GET's is sent with (§9.3.2). The claims of the amendment
above named GET alone for every page but the registry's, so no route claimed a
HEAD of one: the router answered it 404, as it answers a path nothing serves,
or gave it to a later route that takes every method. Each such claim now names
both methods (`READ`, `src/manifest/route-claims.ts`), and a route writes one
answer for the two. The runtime sends a HEAD's without the content and with
the content's length, so a page's route does nothing for a HEAD.

**The disclosure alone takes no HEAD.** Its receipt is signed over the bytes
of its answer (interlace-spec 0.2.0-draft RECEIPTS.md §2.1), and a peer checks
it against the bytes it received (§2.2.1 step 10), of which a HEAD's answer
has none.

The registry's HEADs were answers of their own: a manifest's gave the default
media type whatever the manifest was, and neither a manifest's nor a blob's
gave the content's length. One function now answers each read of either
(ADR-0029, amended 2026-12-24).

`test/manifest/route-claims.test.ts` holds each claim that takes a GET, but
for the disclosure's, to take a HEAD. `test/routes/published-page.test.ts`
asks the shipped gateway for each such claim both ways and holds the two
answers to one status and one set of fields, and
`gen/test/emit-workerd-code.test.mjs` reads both off the wire, from the built
gateway on the workerd its image runs.

## Amendment — 2026-12-25, one 404 for a request nothing takes (cloister-ca2582)

**A request the gateway has nothing for is answered one way.** Three things
answer one. The Router answers a request no route takes. A tenant row answers
one for a tenant whose binding is not wired. The disclosure answers for a peer
it holds nothing of, and one it refuses, with the 404 interlace-spec 0.1.0
§5.3 fixes to the byte, so that no answer says which. A tenant that is a
gateway is asked for its disclosures through the Router in front of it, so its
404 is read beside that Router's: where the two differ, they say that a tenant
is there. One function now writes all three (`notFound`,
`src/routes/not-found.ts`), in the spec's form, which a peer of any
implementation reads. The Router's had been the text `not found`, sent with no
word to a cache.

**A route with more to say of what it lacks says it in its own 404.** The
registry's is the OCI distribution API's error, the MCP registry's is that
API's, and the epochs' pages say which page it is.

What still shows a tenant is what it answers anyone, the time an answer
takes, and a request that fails because the tenant cannot be reached; the
threat model keeps each (§13.7.1).

`test/routes/not-found.test.ts` holds the function to the spec's vector, asks
every gateway a cluster directory here declares for a path none of its routes
takes, and asks the multi-tenant recipe's, with this repository's gateway
behind one tenant's binding, for each way a request reaches nothing.
`gen/test/emit-workerd-code.test.mjs` asks on the wire, each gateway in a
workerd of its own, where no tenant is and of a tenant's gateway, and compares
the answers byte for byte.

## Amendment — 2026-12-25, a path asked by another method is answered 405 (cloister-ca2582)

**A path the routes serve, asked by a method none of them takes there, is
answered 405.** A claim names the methods its route answers at a path, so the
gateway knows by which a path is served. Yet a request by another got the 404
of a path nothing serves. RFC 9110 has a server tell the two apart: a 405 says
the path takes other methods, and its `Allow` names them (§15.5.6). Each route
now carries the claims its matcher is built from (`EdgeRoute.claims`,
`src/router.ts`). When no route takes a request, the Router reads which of the
claims take its path. Where some do, the answer is the 405 one function writes
(`methodNotAllowed`, `src/routes/method-not-allowed.ts`), and `Allow` names
every method they name there, whichever route's they are. Where none does, it
is the 404 of the amendment above. Go's `http.ServeMux` answers so, and looks
for the other methods as late: a request some route takes costs what it did.

**A route that takes every method answers for itself.** An `httpProxy`, a
tenant's row and the proxies to notme and the vault each claim every method at
their paths, so the Router never writes a 405 there. The MCP edge claims every
method at `/mcp` too, and answers all but POST with the same 405, under the
header a browser's client reads an answer by
([ADR-0015](0015-mcp-spec-alignment.md), amended 2026-12-23).

**The answer is the declaration's.** The Router writes it having handed the
request to no route, so it is the same for every peer a disclosure's path may
name, and for every repository and digest the registry's may. A disclosure's
own answers still say nothing of whether a peer has rows. No cache may keep a
405, which one otherwise may (RFC 9110 §15.5.6): what a path takes changes
with the declaration.

`test/router.test.ts` holds the rule over claims of its own.
`test/routes/method-not-allowed.test.ts` asks the shipped gateway at each path
it serves, holds that no store is reached, and asks every gateway a cluster
directory here declares at each path its routes name methods for, by each
method they do not name. `test/manifest/route-claims.test.ts` holds each
route's claims to the ones the declaration's check reads.

## Amendment — 2026-12-25, a relayed request whose peer gives no answer gets a 502 (cloister-ca2582)

**A request the gateway relays is answered, whatever becomes of its peer.**
Three kinds of route hand a request on whole and give back its peer's answer:
a tenant's row, to the tenant's gateway; the proxy to notme; and an
`httpProxy`, to its upstream. When the peer had no address, refused, reset or
closed the connection before it answered, the failure left the route, and
workerd closed the client's connection with no answer. The client could not
tell a peer that is down from a gateway that is. A peer that answered
something other than HTTP, or whose unix socket did not exist, gave the
runtime's bare 500. Each of these requests is now answered 502 (RFC 9110
§15.6.3). One function writes it, and each relay hands that function the
answer it waits for (`relayed`, `src/routes/relay.ts`). Go's
`httputil.ReverseProxy` answers so, and so does the vault's proxy for an
upstream it does not reach ([ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)).

**The answer names no peer, and the log names its binding.** The 502 is the
same for every relay. It is not the 404 above, which would tell a client that
what it asked for does not exist. A tenant's says that a tenant is there, as
the closed connection did, and as what a tenant answers anyone does; the
threat model keeps it (§13.7.1). Each such request is logged once
(`"target":"relay"`), with its binding and the error's type. The error's
message is left out: it can name the URL, and a relayed URL's query is its
client's.

**An answer that has begun is relayed as far as it goes.** Where a peer stops
partway through one, a client can tell if the answer stated its length. In
chunks it cannot: workerd writes the last chunk all the same, as it does for a
Worker's own body that fails partway, so the gateway could tell the client
only by holding each answer whole before it sent any of it. *(Since 2027-01-01
workerd writes none then, so a client can tell in chunks too: the amendment of
that date.)*

`test/routes/relay.test.ts` holds what a peer is asked, what its client is
answered and what is logged, for each relay, and asks a gateway with a route
of every kind at each path its routes claim, with no peer that answers.
`gen/test/emit-workerd-code.test.mjs` asks on the wire: of a peer that closes
the connection, of one that does not speak HTTP, of a tenant with no address,
and of a peer that stops partway through its answer.

## Amendment — 2026-12-25, a relayed request goes to its peer alone (cloister-ca2582)

**Where a relayed request goes is its route's to say.** The three kinds of
route above name their peer: a tenant's row and the proxy to notme by a
binding, an `httpProxy` by a variable that holds its upstream's URL. The
client gives a path and a query, and the request is made at the peer's URL
with those beneath it. They are joined to it, never resolved against it, so
nothing a path holds is read as part of where the request goes. For a binding
the URL is the authority the gateway's host dials (`addressed`,
[ADR-0075](0075-one-graph.md) §18). For an `httpProxy` it
is written by the function that writes every URL the vault's proxy asks
(`upstreamUrl`, `vault/src/inject.ts`;
[ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)),
so the path of the upstream's own URL is kept: with `https://api.example/v1`
in the variable, `/proxy/users` reaches `/v1/users`. It had reached `/users`.

**A peer's redirect is the answer.** The function that waits for a relay's
answer makes its request too (`relayed`, `src/routes/relay.ts`), and it
follows no redirect, as the vault's does not. A client that is told of another
place may ask there itself.

**What is left of a path is said once.** A proxy takes its `stripPrefix` off
the path, and a tenant's row in `path-prefix` mode its `matchValue`. Each did
so in its own way: by a pattern made from the prefix, by comparing text, and
by a prefix written in the route's code. One function now takes off whole
segments (`pathBeneath`, `src/manifest/route-claims.ts`), from exactly the
paths the claims beneath that prefix take. The proxy to notme takes off the
prefix its route declares; it had taken off `/identity` whatever that was.
`checkGateway` holds a proxy's prefix to its route's path, a path above it, or
none, since no request the route answers has any other to take off.

**An upstream is an http or https URL with no username or password, no query
and no fragment.** A request's path and query go beneath it, so it can hold
none of its own after its path. Where the variable holds any other text, or
none, the request is answered 503, and the log says which
(`"target":"http_proxy"`), naming the variable and never its text. The vault
admits an https upstream alone, since a credential is sent to it; an
`httpProxy` sends only what its client sent, and an upstream beside a local
gateway may have no certificate.

`test/routes/relay.test.ts` holds, for each relay, that the peer asked is the
one its route declares, whatever the path, and that no redirect is followed.
`test/routes/http-proxy.test.ts` holds the URL an `httpProxy` asks and what it
takes for an upstream. `test/manifest/route-claims.test.ts` holds
`pathBeneath` to the claims, and the check to its rule.
`gen/test/emit-workerd-code.test.mjs` asks a tenant on the wire.

## Amendment — 2026-12-26, a relay hands on no field of a connection, and no interim response (cloister-ca2582)

**A connection's fields stay on it.** Some of a message's fields say something
of one connection alone: which fields belong to it (`Connection`, and each one
it names), how long it is kept, who a proxy's client is, and what a sender
waits for before it sends its content (`Expect`). A relay stands between two
connections, so it leaves them out (RFC 9110 §7.6.1), as Go's
`httputil.ReverseProxy` does. workerd leaves out six itself, on every message
it sends: `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding` and
`Upgrade`. It hands on the rest, and so did the gateway's relays:
`Expect`, `Proxy-Connection`, `Proxy-Authorization`, `Proxy-Authenticate` and
whatever `Connection` named. A request with `Expect: 100-continue`, as curl
sends one with a large upload, asked the peer for a reply before its answer,
and the client was given that reply for the answer. One function now names
these fields for every relay cloister has (`connectionFields`,
`vault/src/relayed-fields.ts`): the vault's proxy, the harness shim and the
gateway's own, either way. Each other line goes on as it came.

**An interim response is no answer.** A server may send responses below 200
before its answer (RFC 9110 §15.2). workerd gives a Worker the first response a
server sends, whichever it is, so the gateway never sees the answer that
follows an interim one. A peer whose first response is one gave no answer: its
client gets the 502 above and nothing of what the peer sent, and the log says
`InterimResponse`. workerd sends none of its own either, so a client that waits
to be told to send its content sends it once it has waited long enough
(RFC 9110 §10.1.1). *(Since 2027-01-01 workerd passes over an interim response,
but for a 101, and sends `100 Continue` itself: the amendment of that date.)*

**A request for a WebSocket asks the peer for one.** The 101 that opens it is
the answer, and it is the one change of protocol workerd carries. A request for
another goes on without it, and is answered in HTTP.

**One function says what of an answer returns: `returnedResponse`
(`vault/src/inject.ts`).** It gave the vault's callers an upstream's answer
([ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)),
and reads what each relay's peer answers too, so both rules hold for every
answer the gateway relays. An answer with nothing to leave out returns as it
is. One with something returns as a copy without it, never written anew from its
status and fields, which would lose the WebSocket it opens.

`vault/src/__tests__/relayed-fields.test.ts` holds which fields are a
connection's, and `vault/src/__tests__/vault-security.test.ts` what of an answer
returns. `test/routes/relay.test.ts` holds both for each relay, and asks a
gateway with a route of every kind at each path its routes claim, with a peer
that says something of its connection and one whose response is interim.
`gen/test/emit-workerd-code.test.mjs` asks on the wire: a request with `Expect`
and its content, a peer whose first response is an interim one, and a
WebSocket.

## Amendment — 2026-12-26, a gateway answers to its names (cloister-ca2582)

**A request says which host it is for.** Its `Host` is the host its client was
given (RFC 9110 §7.2), and the client found the gateway's address by resolving
that name. Whoever holds a name chooses what it resolves to, so a request that
reached the gateway under a name does not say that the gateway goes by it. The
gateway read the host in two places alone: a tenant's row matched by it, and the
pages the gateway publishes of itself, which name the host they were asked by.

**A tenant's host is its tenant's.** A `tenantDispatch` row matched by host
takes every request for that host, whatever its path and method, and no other
route sees one, wherever the table stands among the routes. The gateway in front
serves pages of its own that say what that gateway is, its `/health` and its
discovery document, and by a tenant's host the tenant answers for itself. So the
Router gives a request for a host a claim names to that claim's route before it
asks any other, and the type of such a claim says that it takes every request
for its host (`HostClaim`, `src/manifest/route-claims.ts`). The declaration's
check reads claims in the same order: a row matched by host is never out of
reach behind a route that names none, and a second route that names the same
host is refused. Go's `ServeMux` reads its patterns so: of two that conflict,
the one with a host takes precedence (`net/http`, go1.24.7).

**Any other host is held to the gateway's names.** A request whose URL names a
host that is no tenant's and none of the gateway's names gets the one 404
(`notFound`), whatever its path and method, and no route sees it. So does one
whose URL cannot be read, such as one with a port no port can be. *(Since
2027-01-01 so does one whose `Host` says more than a host and a port: the
amendment of that date.)* One function
says which names are the gateway's (`unnamedHost`,
`src/routes/gateway-names.ts`):

| Name | Who gives it |
|---|---|
| an IP address | nobody: an address resolves to itself |
| `localhost` | every resolver, which keeps it for the machine it runs on (RFC 6761 §6.3) |
| the name the gateway's host has on its placement's network, under compose its service's | the placement, in `CLOISTER_NAMES` ([ADR-0075](0075-one-graph.md) §18, amended the same day), so a connection declared into the gateway needs no second declaration |
| each host in `ALLOWED_HOSTS`, commas between them | the operator ([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §5, amended the same day) |

An entry of either setting is one host, written as a URL parser writes it: in
lowercase, with no port, since a gateway's name is the same at every port. A
tenant row's host is held to the same rule (`hostProblem`), which refuses a
pattern and an empty label too, since a URL parser takes either for a name. An
entry that is no such host names nothing. In `ALLOWED_HOSTS`, `*` alone names
every host, for a gateway whose name is another program's to check. There is no
pattern for the names beneath one: no deployment has asked for one, and one
added later changes no entry written now.

**The answer is the 404, and the log says why.** HTTP has a status for a request
sent to a server that does not answer for its host, 421 (RFC 9110 §15.5.20).
Threat model §13.7.1 asks that no answer tell a tenant that is declared from one
that is not. The host of a row whose binding is not wired gets the 404 at every
path, so a host no row names gets the same bytes. Each refusal is one line in
the log, which names the host as the setting would write it, and each entry of
the settings that names nothing.

**A public name is the operator's to give, wherever the gateway runs.** One on
Cloudflare is reached by a public name, and so is one behind a tunnel or a proxy
that hands on the client's `Host`. Until `ALLOWED_HOSTS` names it, every request
to such a gateway gets the 404. `wrangler.toml` could have shipped `*`, since
Cloudflare hands a Worker the requests of the routes it is published to. But
`wrangler dev` reads the same file, and it listens on a person's own machine with
nothing in front of it. So the setting has one default, which names nothing.

`wrangler dev` has one more property to hold. Given a host by its config, a
route's or `[dev]`'s own, it writes that host into every request, and the Worker
reads no other (wrangler 4.91.0). So no tracked `wrangler.toml` gives it one
(`lint/test/server-addresses.test.mjs`), and a deploy is told where it is
published on its command line (`wrangler deploy --routes` or `--domains`).

**Prior art.** Django's `ALLOWED_HOSTS` is a server's setting of this name.
Vite's dev server refuses a request whose `Host` is no address, not `localhost`
or beneath it, and not in `server.allowedHosts` (vite 7.3.8,
`isHostAllowedInternal`), and `wrangler dev` holds a debugger's connection to
the loopback names (wrangler 4.91.0, `InspectorProxyWorker.ts`). mcp-go answers
403 to a `Host` that is not a loopback name when it is served on loopback
(ADR-0075 §18). The harness shim takes a request by a loopback name alone
([ADR-0040](0040-harness-in-cloister.md), amended 2026-12-26).

**What it does not ask.** A gateway reached by its address or by `localhost`
answers every program that reaches it so. Who may reach it is where it listens
([ADR-0078](0078-needs-are-declared-once-every-placement-provides-them.md) §5),
and what a caller may do is the lease gate's
([ADR-0053](0053-lease-gate-authority-resolution.md)). A tenant that is a
gateway itself reads the name the router dials it by, and names that in its own
`ALLOWED_HOSTS` when it is dialled by a name.

`test/routes/gateway-names.test.ts` holds what each name is and what each entry
names, and asks a gateway with a route of every kind, at each path its routes
claim, by a host that is not its and by a tenant's.
`gen/test/emit-workerd-code.test.mjs` asks the built gateway on the wire, by each
form of `Host` workerd hands on and by a tenant's host.

## Amendment — 2027-01-01, what the gateway reads of a message itself (cloister-ca2582)

The gateway moved to a newer workerd ([ADR-0001](0001-workerd-mcp-gateway.md),
amended the same day). It hands a Worker some parts of a message as they were
sent, where the one before answered by itself, and passes over others, where the
one before handed them on. Each was asked of both on the wire (1.20260511.1 and
1.20261217.1).

**A request names the gateway by a host and a port, and by nothing more.**
workerd writes a request's URL from the text of its `Host` and its target, and
reads neither. Two `Host` fields it writes one after the other, with a comma
between. So a field such as `localhost/health?a=` would be read as another
path's URL. The workerd before answered each such request 500 by itself. The
Router now reads the field first (`requestedHost`,
`src/routes/gateway-names.ts`): one that holds more than a host and a port names
no host, and its request gets the 404 above before a route sees it.

**An answer is what follows an interim response.** workerd passes over each
interim response a server sends, and gives a Worker the answer after it. What a
server says once it has answered answers nobody. So a client whose peer sends
`103 Early Hints` first gets the peer's answer, and one whose peer sends nothing
else gets the 502. A 101 that nobody asked for still reaches the Worker, and is
refused as before (`returnedResponse`, `vault/src/inject.ts`).

**A client that waits to be told to send its content is told.** workerd writes
`100 Continue` once the Worker begins to read the content, and none where the
Worker answers without reading it. The lease gate reads the content of a request
whose certificate it admits
([ADR-0053](0053-lease-gate-authority-resolution.md), amended 2026-12-28), so a
client refused before that is told why, and sends nothing.

**An answer that breaks off ends without its last chunk.** So its client can
tell, in chunks as by a stated length.

`test/routes/gateway-names.test.ts` holds what a request's host is read as.
`gen/test/emit-workerd-code.test.mjs` asks the built gateway on the wire: by a
`Host` that says more and by two of them, of a peer that sends an interim
response with and without an answer after it, for a client that waits, and of a
peer that stops partway.

## See also

- [ADR-0001](0001-workerd-mcp-gateway.md) — workerd choice and packaging story
- [ADR-0003](0003-content-addressed-bead-store.md) — substrate-free bead storage that plugs under `BeadToolBackend`
- [ADR-0004](0004-capnp-manifest.md) — Cap'n Proto manifest replacing the TS registration site this ADR introduced
- [ADR-0005](0005-internal-wire-leyline-net.md) — adds a `leylineNet` ToolBackend kind under the seam this ADR defines
- [../../README.md](../../README.md) — what each tenant does
- [../ARCHITECTURE.md](../ARCHITECTURE.md) — runtime model + sequence diagrams
- [../../GETTING-STARTED.md](../../GETTING-STARTED.md) — hands-on setup
- [ley-line-open `wrappers/claude-code`](https://github.com/agentic-research/ley-line-open/tree/main/wrappers/claude-code)
  — `leyline-stale-sync`, the plugin that superseded this repo's
  `cloister-stale-sync` (retired 2026-07-27)
