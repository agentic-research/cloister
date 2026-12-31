---
title: "ADR-0006: Tool schemas as Derived evidence — dynamic tools/list passthrough with TTL cache"
status: Accepted
date: 2026-04-30
tags: [architecture, manifest, mcp, schema, caching, evidence]
supersedes_framing: [ADR-0004 §"manifest is source of truth for tool schemas"]
---

## Context

ADR-0004 declared the capnp manifest the source of truth for the gateway's
route table *and* the tool schemas it advertises. Each `httpForward` backend
hand-curates an `inputSchemaJson` blob per tool, copy-pasted from upstream
docs and frozen at build time.

That worked when cloister fronted three backends with stable schemas
(`bead_*` over a DO, `lsp_*` over LLO, the LLO lifecycle trio). It does not
scale. The constellation has more upstreams arriving — `mache` (~17 tools),
`rsry` (eventually 30+), eventual `crumb`, `signet` — and each upstream
already exposes its full schema via MCP `tools/list`. Hand-curating the same
JSON Schema in the manifest is:

1. **Drift-prone.** When mache adds a tool or changes a parameter, cloister's
   advertised schema lies until someone notices and edits the manifest.
2. **Not type-safe in the way ADR-0004 promised.** The `inputSchemaJson`
   field is a `Text`. The build validates it parses as JSON; nothing
   validates it matches what the upstream actually accepts.
3. **Non-composable.** A "fan out from one schema" pipeline (capnp → Zod →
   OpenAPI → MCP `tools/list`) can't include backends whose schemas live in
   another repo's Go source. The manifest becomes a hand-merged digest
   instead of a derivable artifact.

The fix is structural: stop treating tool schemas as *Asserted* facts in the
manifest. Treat them as **Derived evidence** sourced from the upstream MCP
backend at observation time, cached with a TTL, and (eventually) signed for
provenance. The manifest still asserts *which backend handles which prefix*;
it stops asserting *what tools that backend exposes*.

## Decision

Add two fields to `HttpForwardBackend` (manifest/cloister.capnp):

```capnp
struct HttpForwardBackend {
  urlBinding   @0 :Text;
  tools        @1 :List(McpTool);   # Asserted catalog (used when dynamicTools=false)
  dynamicTools @2 :Bool;             # NEW: fetch tools/list from upstream
  stripPrefix  @3 :Text;             # NEW: prefix to strip on tools/call forward
}
```

Semantics:

- **`dynamicTools = false` (default).** Existing behavior. The `tools` field
  is the catalog. Asserted evidence — drift is the consumer's problem.
- **`dynamicTools = true`.** On the first `tools/list` request the backend
  POSTs `tools/list` to `urlBinding`'s URL (for every page of it, amended
  2026-12-31, below). Each returned tool is advertised
  as `${handlesPrefix}${upstream_name}` (amended 2026-12-23, below: as
  `${stripPrefix}${upstream_name}`). Result is cached with a 60-second
  TTL; concurrent first-fetches share one inflight Promise (amended
  2026-12-31, below: one the runtime sees through, and nobody waits for without
  end).
- **`stripPrefix`.** Applied to tool names before forwarding `tools/call`.
  For mache: advertised `mache_get_overview` → wire `get_overview`. For LLO
  whose upstream already prefixes with `lsp_`, leave `stripPrefix = ""`.

Modal calculus (matching the rosary modal-evidence frame):

| Mode | Source | Lifetime |
|------|--------|----------|
| **Asserted** | Hand-written `tools` list | Until manifest rebuild |
| **Derived** | Upstream `tools/list` response | Cached for TTL window |
| **Stale** (future) | Cache expired, refresh failed | Surfaces as `schema-pending` diagnostic |

When both are present (a backend with `dynamicTools = true` *and* a non-empty
`tools` list), Asserted overrides Derived for the named tool — the manifest
can pin a known-good schema even when upstream is unreachable, and the
Derived set extends rather than replaces.

## Cache shape

In-memory per worker, keyed by URL value (not by binding name — two backends
sharing `MACHE_MCP_URL` share a cache slot, which is correct):

```ts
type CachedManifest = {
  toolsByName: Map<string, McpTool>;  // upstream_name → tool (no prefix)
  fetchedAt:   number;                 // ms epoch
  contentHash: string;                 // sha256 of canonical JSON, future signing key
};
```

Workerd workers are short-lived; cache state does not survive worker
recycling. That is a feature: stale cache cannot outlive a deploy, and a
60-second TTL bounds drift within a worker generation.

The `contentHash` is computed but unused in this ADR — it reserves the
shape for the signing pass that lands once notme JWT (`cloister-825590`)
ships and a `signed-by-cloister` token can wrap the cached manifest.

## Failure modes and mitigations

- **Upstream down on first call.** `tools/list` fails; if `tools` is
  non-empty (Asserted catalog), advertise that. Otherwise advertise empty
  list and surface a `-32603` for `tools/call` against this backend until
  cache populates. The failure is recorded with why (amended 2026-12-22,
  below).
- **Schema drift mid-TTL.** Upstream changes a param shape; cloister
  advertises stale shape for up to 60s. Acceptable: agents calling with the
  new param get a `-32602`-shaped error from upstream which surfaces
  unchanged. The `schema-pending` diagnostic path is reserved for the
  signing pass.
- **Concurrent first-fetch thundering herd.** Single inflight Promise per
  cache slot; secondary callers await the same fetch. Standard pattern.
  Amended 2026-12-31, below: the fetch goes on though the client whose request
  began it leaves.
- **Tool name collision with another backend.** Build-time validator in
  `scripts/build-manifest.mjs` already rejects duplicate tool names across
  backends; with `dynamicTools = true` we cannot validate at build time
  because the catalog is unknown. Runtime aggregation in `McpEdgeRoute`
  must detect collision and prefer the first-registered backend (matching
  current ordering semantics). Amended 2026-12-23, below: the check refuses
  two backends that can list one name, from what each declares, so no
  listing collides.

## What this enables

- Adding `mache` as a backend becomes one capnp entry plus a binding —
  no copy-paste of 17 schemas. Same for future `crumb`, `signet`, third-party.
- The capnp+zod+OpenAPI fan-out pipeline (math-friend's morphism graph)
  becomes uniform: every backend's schemas come from *its own* type system
  through `tools/list`, not from a hand-merged manifest.
- The signing pass (future) attaches notme provenance to the cached manifest
  hash. Downstream verifiers check the signature once per TTL window;
  individual `tools/call` requests don't pay the verification cost.

## What this does not change

- ADR-0004's claim that the *route table* is manifest-asserted stands. This
  ADR scopes specifically to the per-backend tool catalog.
- `durableObject` and `serviceBinding` backends remain Asserted-only —
  they speak directly to local code whose schemas live in the same repo.
  Dynamic discovery is for upstream MCP servers, not in-process bindings.
- The static-tools path (`dynamicTools = false`) is unchanged. Existing
  backends continue to work without edits.

## Implementation status

Phase 1 (this ADR + initial impl, cloister-827d62):

- [x] Schema additions (`manifest/cloister.capnp`)
- [x] Runtime impl in `src/manifest/backends/http-forward.ts`
- [x] Tests in `test/manifest/http-forward-dynamic.test.ts`
- [x] mache wired up via `cloister.capnp` + `MACHE_MCP_URL` binding
- [x] e2e smoke spawns real mache, asserts `mache_*` round-trip

Phase 2 (deferred; requires notme JWT, cloister-825590):

- [ ] Sign the cached manifest hash with notme keys
- [ ] Surface a `schema-pending` diagnostic when cache refresh fails after expiry
- [ ] Verifiable provenance receipt attached to `tools/list` responses

## Amendment 2026-12-22 — a listing that fails says why (cloister-ca2582)

The client's `tools/list` is answered whether a backend's listing succeeds or
not, so a listing that failed left the upstream's tools missing with nothing to
say why: each failure returned silently. A listing now throws its reason, and
`refreshTools` records it (`logEvent`, target `mcp_proxy`, op `list_tools`,
with the backend's prefix and the names of its bindings, never an address) and
keeps the tools it had. A listing fails when no upstream is bound, when a
request gets no answer, when the upstream refuses (`upstreamHttpRefusal`,
`upstreamRpcRefusal`, as ADR-0015's amendment of the same date reads a
refusal), and when the answer is not a JSON-RPC response whose result lists
tools, which was dropped silently too.

In `auto` mode the sessionless probe, `server/discover`, decides the protocol
by its answer alone: a refusal is the downgrade signal, as before, and a probe
that gets no answer fails the listing, since it says nothing of the protocol
the upstream speaks. In `next` mode a refused probe fails the listing.

Under MCP's Streamable HTTP transport a server that cannot accept a
notification or a response answers with an HTTP error status. So a refused
`notifications/initialized` fails the session handshake with the refusal, since
the session was not initialized, where the proxy went on. A roots notification
and an answer to an upstream's request (`roots/list`) stay best-effort: one the
upstream refused or was not given is recorded (ops `notify_roots_changed` and
`answer_reverse_rpc`). An answer whose body the proxy does not read is
cancelled, never read to its end.

## Amendment 2026-12-22 — a tool the gateway serves takes the arguments its schema describes (cloister-ca2582)

The schema `tools/list` gives for a tool the gateway serves itself, the bead
store's (`src/tool-schemas/beads.ts`), is the one its arguments are read by
(`toolArguments`, `src/tool-schemas/arguments.ts`): a call is taken as the
listing describes it, or refused. The orchestrator read `bead_create`'s
arguments by hand, so a call with no title made a bead titled `""`, a
`priority` the schema refuses became a number anyway, and `labels` went
unchecked. The bead store's other tools are read in the store
(`src/beads.ts`), not yet by this function.

The schemas are strict: an argument the schema does not name is refused,
the first named and the rest counted. Every array in them is bounded,
since a refusal names each problem the schema finds, and an unbounded list
of bad entries made an unbounded answer; the schema counts a list before it
reads an entry, so one over its bound is one problem whatever it holds
(`labels` holds at most `MAX_LABELS`, 64). `bead_create` declares `origins`,
which the orchestrator read as an argument no schema named (ADR-0065 phase
1, threat model §21.5).

A refused call is answered `-32602`, which MCP's schema gives invalid tool
arguments (`InvalidParamsError`), and nothing is read from or written to a
store. `test/manifest/tool-schemas.test.ts` holds every served tool's
published schema to closed objects and bounded arrays.

## Amendment 2026-12-22 — every tool the gateway serves reads its arguments by its schema (cloister-ca2582)

The previous amendment left the bead store's other tools reading their
arguments by hand. The store now reads each call of each tool it serves
through `toolArguments` (`src/beads.ts`), so each takes the arguments its
listing describes: an `id` that is not a string, a `state` the schema does
not name, or an argument the tool does not take is refused `-32602`, naming
each problem, before the store reads or writes anything. A call that sends no
arguments sends none, and a value that is not an object is the schema's to
refuse. The `durableObject` backend reads the one argument it needs before
the store does, the key that names the object a call goes to
(ADR-0015, amended 2026-12-22).

## Amendment 2026-12-23 — a tool is listed with the members its upstream lists (cloister-ca2582)

A derived tool kept its name, description and input schema, and nothing else
its upstream listed: a client showed the tool's name where the upstream gave a
title, and read its results with no output schema. An entry with no input
schema was listed with an empty object schema the gateway made up, one whose
description was not text was listed with `""`, and one that was not an object,
or whose name was not text, was dropped with nothing to say so.

Each entry is now read by MCP's Tool definition, from the vendored schema
(`listedTool`, `src/manifest/backends/mcp-proxy.ts`), with the members the
gateway writes: its name, title, description, input schema and output schema,
each as the upstream lists it. A client reads a listing whole, and one entry
that is not MCP's can fail it, so an entry the definition refuses is left out
alone, and so is one whose name is empty or that the listing gives two
entries, since a call is routed by its tool's name. The listing records what
it left out (`logEvent`, target `mcp_proxy`, op `list_tools`, outcome
`left_out`): each problem once, as `definitionRefusal` words it, with the
entries it left out, by place and name. The client is answered with the rest.

`LISTED_TOOL_MEMBERS` says what the gateway does with each member MCP's Tool
defines, and why. It withholds the upstream's annotations, hints of what a tool
does, which MCP's schema says a client never makes a tool-use decision from
when the server is not one it trusts: a client that trusts the gateway would
act on the upstream's as if the gateway made them. It withholds the icons,
which a client fetches from where they point, and which MCP's schema has on the
server's domain or a trusted one; the gateway is the server the client sees. And
it withholds the upstream's `_meta`, the member the gateway writes its own
metadata in. A test holds the table's keys to the members the vendored Tool
defines, so a member a later schema adds is written by no one until it is
classified.

A result's `structuredContent` conforms to its tool's output schema (MCP's
CallToolResult), and the gateway relays a result's structured content as the
upstream writes it (`upstreamToolResult`), checking neither against the
other: the output schema it lists is the upstream's statement of what its
results hold, as the input schema is of the arguments it takes.

On the 2025-11-25 revision `tools/list` writes each tool's name, description
(`""` when it has none) and input schema, the members it always wrote there:
MCP's schema for that revision is not vendored, so nothing here holds a listing
to it. The sessionless revision writes each tool whole, and the edge's tests
hold its listing to the vendored `ListToolsResult`.

## Amendment 2026-12-23 — a tool is listed under the name a call of it is sent back by (cloister-ca2582)

The Decision had a derived tool listed as `${handlesPrefix}${upstream_name}`,
and `stripPrefix` removed from a call's name before it is forwarded. Three
rules each computed part of a name: the listing added the prefix unless the
upstream's name already began with it, `handles` matched the prefix or, with
`claims`, a claimed name with `stripPrefix` or without it, and the forward
removed `stripPrefix`. They agree where `stripPrefix` is the prefix and the
upstream's names are bare, or where both are empty, and nowhere else. A
backend that claims `a_tool` under the prefix `probe_`, with no
`stripPrefix`, listed `probe_a_tool` and routed only a call of `a_tool`,
which it never listed. A backend that claims handled each claimed name bare,
a name another backend may list: mache's `callgraph` group claims
`find_callers` under `mache_`, and LLO's `query` group lists its own
`find_callers` as it is, so a call of it went to whichever backend the
declaration names first. A backend whose `dynamicTools` is false lists the
tools it declares and handled every name under its prefix. And the
declaration's check compared prefixes for equality, so two backends whose
prefixes nest (`mache_` and `mache_lsp_`) both handled the names under the
longer one, and the edge's listing kept the first backend's tool of a name
both listed.

One rule now names each tool (`ProxyToolNames`, `src/manifest/spec.ts`):

- A backend lists an upstream tool under its `stripPrefix` followed by the
  upstream's name, and sends a call of that name upstream with `stripPrefix`
  removed. So a tool is listed under the name a call of it is sent back by,
  whatever the upstream's names: an upstream that lists `mache_x` and `x`
  behind `stripPrefix = "mache_"` has them listed as `mache_mache_x` and
  `mache_x`.
- It lists the upstream tools its `claims` names or, with none, each whose
  listed name starts with its prefix. A backend whose `dynamicTools` is
  false lists and serves the tools it declares, as the other four kinds do
  (ADR-0002, amended 2026-12-22).
- `handles` is computed from the declaration alone: a name the backend
  declares, or one it lists when its upstream lists the tool. A call can
  come before the backend has asked its upstream for its tools, so the
  answer does not depend on a listing.

The declaration's check holds the names (`src/manifest/check.ts`). It refuses
a claim the backend would list outside its prefix, an empty claim, claims on
a backend whose `dynamicTools` is false, and a backend with no claims whose
prefix and `stripPrefix` leave it no name to list, since neither starts with
the other. It then takes the names each backend of a route can list
(`listableNames`): its declared names, and each claim with `stripPrefix`
added or, with no claims, every name under the longer of its prefix and
`stripPrefix`. It refuses two backends whose names meet, naming both and a
name they share, whatever their prefixes. So at most one backend handles any
name, the order of the declaration decides nothing, and a call reaches the
backend that lists its tool (`McpEdgeRoute`, `src/routes/mcp.ts`), whose
listing has no name to drop. The rows the resolver writes hold to the rule:
`deriveStripPrefix` (`cli/lib/cluster/resolve-inputs.mjs`) makes
`stripPrefix` the prefix when a group's upstream names are bare, and leaves
it empty when they carry it.

`test/manifest/mcp-proxy-dynamic.test.ts` holds each listed name to the name
its call is sent by: for an upstream that lists a name with the prefix and
without it, for claims, for a backend that lists the tools it declares, and
for nested prefixes. `test/contracts.test.ts` calls `find_callers` and
`mache_find_callers` through the edge with the `callgraph`-shaped backend
named first, and each reaches the upstream that lists it.
`test/manifest/runtime.test.ts` holds each refusal.

## Amendment 2026-12-31 — what several requests wait for is seen through (cloister-ca2582)

The Decision has the first fetches that come at once share one promise in
flight, and a session with an upstream that asks for one is opened so too. One
client's request begins the ask, and the others' requests wait for what it comes
to. The runtime cancels what a request started once its client leaves, and a
promise of that then settles for nobody, so whoever waited for it would wait on.

Such an ask is a `SharedAsk` (`src/manifest/backends/shared-ask.ts`), with two
rules:

- **It is seen through.** The request that begins an ask hands the runtime its
  own wait for it (`AfterAnswer`, ADR-0002, amended 2026-12-23), so the ask goes
  on when that client leaves. No more than the ask is kept: what a request asks
  for its own client, a call of a tool above all, still ends when that client
  leaves, as a call through the vault does (ADR-0082, amended 2026-12-23).
- **Nobody waits for it without end.** Each request waits by a timer of its own,
  until 30 seconds after the ask began, and is then told that the upstream did
  not answer. A request that comes later begins another. So what the others are
  given rests neither on the upstream nor on how long a platform keeps what a
  request left behind.

Nothing bounded that wait before. An upstream that does not answer is now left
out of a listing after 30 seconds, which is half of what a client on MCP's
TypeScript SDK waits for an answer unless it is told otherwise
(`DEFAULT_REQUEST_TIMEOUT_MSEC` of version 1.32.3), so the client is given the
other upstreams' tools while it still waits. A call of a tool takes as long as
the tool does, and nothing here bounds it.

A session is held for other requests once the upstream has taken its whole
handshake, `notifications/initialized` included. It was held from the answer to
`initialize`, so a call that came between the two was sent in a session the
upstream did not serve yet, and one whose handshake failed there stayed held.

A Durable Object needs neither rule. What it starts runs on when the caller of
the RPC that had it start goes away, so the vault keeps the promise of its key
itself (`kekPromise`, `src/vault-store.ts`).

Considered:

- *Each request asks for itself.* None waits for another's, and the upstream
  gets a listing for each client that comes at once, which the Decision set out
  to avoid, and a session for each, of which the backend holds one.
- *The runtime sees the ask through, with no limit.* What the others are given
  would rest on the upstream's answer, and on the platform's keeping what it was
  handed for as long as that takes.
- *A limit, with nothing seen through.* Each client that leaves would cost the
  others up to 30 seconds.

`gen/test/emit-workerd-code.test.mjs` has a client leave the gateway the image
runs while three upstreams hold their answers, and has the next one be given
what the first one's request asked for, each upstream asked once.
`test/manifest/shared-ask.test.ts` holds both rules, and
`test/manifest/mcp-proxy-dynamic.test.ts` what of a listing and of a call the
runtime is handed. `lint/test/kept-promises.test.mjs` refuses a promise the
gateway's Worker keeps between requests anywhere else, and
`lint/test/workerd-caller-departure.test.mjs` holds the pinned workerd to what a
Durable Object keeps.

## Amendment 2026-12-31 — a listing that comes in pages is read whole (cloister-ca2582)

MCP lets a server list its tools in pages. A result that others follow gives a
`nextCursor`, and the next page is asked for by sending that back as `cursor`
(`PaginatedResult` and `PaginatedRequestParams`, 2026-07-28). The proxy asked
once and never read the cursor, so every tool after the first page was left out,
and nothing said so.

What the gateway takes from an upstream is now a whole listing, or none:

- **Each page is asked for as the first one is**, by the cursor the page before
  it gave, which goes back as it came. It is asked for on the revision the
  listing began on, in the session held, and for whoever the listing is made for
  ([ADR-0092](0092-a-backends-credential-is-the-vaults.md) §4).
- **A page that gives no cursor is the last.** So is one whose `nextCursor` is
  null or the empty text: a server that writes every member of a result writes
  one of those where it has no value. Any other value that is not text says that
  there is more and not how to ask for it, and fails the listing.
- **A page that cannot be had fails the whole listing**, as the first page
  always has (amended 2026-12-22, above). The tools listed before stay, the log
  says why, and the next `tools/list` begins again at the first page.
- **The entries of all the pages are read together.** So a name that two of them
  give names neither, as on one page.
- **A listing ends.** A cursor the upstream gives twice leads back to a page
  that is read already, and fails the listing. And no page is asked for once 30
  seconds have passed since the listing began, when nobody waits for it any more
  (the amendment before this one).

On 2026-07-28 a server says how long its listing is fresh (`ttlMs`). A listing of
several pages is as fresh as the least any of them says, each from when it came.
The gateway keeps a listing for a minute whatever its upstream says of it, and it
told each client the whole of that time, however old the listing was by then. It
now tells a client what is left of it. It no longer keeps an upstream's
`cacheScope`, which nothing read: what the gateway answers is `private` whatever
an upstream says of its own.

Considered:

- *List the pages that came.* A client may ask for the tools once, when it
  starts, and would then work without the rest for as long as it runs, with
  nothing to tell it so. And a listing that was whole would give way to a part of
  one whenever a page failed.
- *Hand the upstream's pages on.* The gateway's answer is every backend's tools,
  in the order of their names, so no page of an upstream's is a page of it.
- *A limit on how many pages are read.* A server is free to put one tool on a
  page, so any number refuses somebody's whole listing. What a client waits for
  is time, and that has its limit already.

`test/manifest/mcp-proxy-dynamic.test.ts` holds each of these, and
`test/manifest/vaulted-upstream.test.ts` whom each page counts for.
