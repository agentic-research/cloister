---
title: "ADR-0015: MCP spec alignment — cloister formally adopts the MCP-Proxy-Server framing"
status: Accepted (2026-05-11)
date: 2026-05-11
tags: [architecture, mcp, spec, proxy, registry, lifecycle, manifest]
supersedes_framing: [ADR-0001 §"MCP gateway", ADR-0002 §"httpForward backend kind framing"]
decade: interlace-substrate
thread: mcp-spec-alignment
relates_to:
  - 0001-workerd-mcp-gateway.md
  - 0002-edge-router-protocol-agnostic-backends.md
  - 0006-derived-tool-schemas.md
  - 0007-interlace-substrate.md
sep_draft: docs/mcp-seps/SEP-XXXX-mcp-proxy-server-formalization.md
---

## Context

The Model Context Protocol (MCP) specification at
[modelcontextprotocol.io/specification](https://modelcontextprotocol.io/specification/2025-11-25)
defines three participant types: **Host** (the agent application), **Client**
(the host-side connector that speaks to one server), and **Server** (the
process that exposes tools/resources/prompts). The
[Security Best Practices](https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices)
document additionally names a fourth recurring pattern — **MCP Proxy Server**:

> An MCP server that connects MCP clients to third-party APIs, offering MCP
> features while delegating operations and acting as a single OAuth client
> to the third-party API server.

That document assigns **normative obligations** to MCP Proxy Servers:

1. MUST implement per-client consent before forwarding to a third-party
   authorization server (confused-deputy mitigation).
2. MUST NOT accept tokens not explicitly issued for the MCP server
   (token-passthrough prohibition).
3. MUST validate `redirect_uri` against the registered value.

But the **data-layer** specification has no construct for declaring proxy
status, advertising an aggregated upstream surface, or negotiating
proxy-specific capabilities. A proxy is treated as an undifferentiated
server.

### Where cloister fits

Cloister is *all four* participant types at different layers:

| Layer | MCP role | Notes |
|---|---|---|
| Public face (`POST /mcp`, `GET /mcp` SSE) | **Server** to external Hosts/Clients (Claude Code, agents) | Per ADR-0001/0002 |
| Internal aggregation (composition of mache, rosary, signet, …) | **Proxy Server** per Security Best Practices | Manifest declares upstreams; cloister forwards `tools/call` |
| Upstream connections (HTTP POST to mache, rosary, …) | **Client** to those upstreams | Currently spec-incomplete — see below |
| Operator deployment (workerd as host runtime) | **Host** equivalent for the bundle isolates it loads | Per ADR-0011/0013 |

The Proxy and Client roles are where cloister is currently spec-incomplete.

## The conflation problem

`cloister.capnp` declares upstream backends as:

```capnp
struct HttpForwardBackend {
  urlBinding @0 :Text;
  tools @1 :List(ToolSpec);
  dynamicTools @2 :Bool;
  stripPrefix @3 :Text;
  requiresSession @4 :Bool;
}
```

The naming makes a load-bearing claim: **the upstream relationship is "HTTP
forwarding" plus a session flag**. The implementation (`src/manifest/backends/http-forward.ts`,
`doInitialize` and `fetchUpstreamTools`) reads that claim and lives down to
it: it does an `initialize` POST when `requiresSession` is set, captures
`Mcp-Session-Id`, and forwards subsequent calls with that header. That is
the *thin HTTP forward + a session flag* mental model the field name primes.

But every aspect of that implementation is MCP-specific:

- It sends a JSON-RPC `initialize` request with `protocolVersion`,
  `capabilities`, `clientInfo` — the MCP lifecycle.
- It captures a `Mcp-Session-Id` — the MCP transport binding.
- It forwards `tools/call` JSON-RPC — the MCP data layer.
- It merges upstream `tools/list` into its own advertised catalog — the
  MCP proxy pattern.

What the manifest field calls "httpForward" is, in spec terms, **a fully
fledged MCP Client lifecycle on cloister's side, plus aggregation
semantics on the proxy-as-server side**. The naming hides this. As a
consequence the implementation drops obligations the spec assigns to
clients and proxies — most visibly the `notifications/initialized`
notification, which marks the completion of the MCP client lifecycle.

### The bug class this produces

`cloister-91e5d4` traced a "mache `tools/list` returns empty" failure to
this gap: mache 0.8.0 strictly enforces lifecycle completion and rejects
subsequent requests with "Invalid session ID" when `notifications/initialized`
never arrives. The proxy's catalog-merge code swallows the error and
returns the asserted-tools fallback. End users see the upstream's tools as
"missing"; there is no actionable diagnostic.

The bug is not in any one line of `http-forward.ts`. It is in the **manifest
schema's framing**: declaring the relationship as "HTTP forwarding" primes
implementors to think transport, not lifecycle. The lifecycle gets skipped
silently because the field name doesn't suggest one exists. The fix is not
just "add the notification" — it is to **rename the construct so its
obligations are legible**, then satisfy those obligations.

### The SEP this maps to

`docs/mcp-seps/SEP-XXXX-mcp-proxy-server-formalization.md` (drafted in this
repo per ADR-0001's reference-implementation convention) proposes a
`proxy` capability block, a `proxy/upstreams` introspection RPC, and a
normative list of obligations that align exactly with what cloister
needs internally. The SEP's `mcpProxy` backend kind is what `httpForward`
becomes when its real shape is named.

This ADR is the cloister-side counterpart to the SEP: it ratifies the
naming change locally and sequences the implementation work.

## Spec trajectory: why phase order matters

Two SEPs already in the upstream queue change the MCP wire substantially:

| SEP | Status | Effect |
|---|---|---|
| [SEP-2575](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2575) | Accepted | Removes `initialize` handshake. Replaces with per-request `MCP-Protocol-Version` header + `_meta` clientInfo / clientCapabilities. Adds `server/discover` RPC for capability introspection. |
| [SEP-2567](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2567) | Final | Removes server-side sessions. `Mcp-Session-Id` is no longer required for stateless clients; `tools/list` becomes cacheable across what used to be session boundaries. |

Taken together: the *current-spec* lifecycle is being deprecated. A
proxy that ships strict 2025-11-25 lifecycle compliance today is
implementing soon-to-be-deprecated behavior. A proxy that ships
sessionless-only is incompatible with mark3labs/mcp-go upstreams
(mache, rosary) which strictly enforce 2025-11-25.

The cloister substrate has to speak both for an overlap window. That
makes phase ordering load-bearing.

### Phase order: 0 → 3 → 2 → 1 (foundation, then ecosystem, then future, then current LAST)

| Phase | Scope | Why first/last |
|---|---|---|
| **Phase 0** (this bead, `cloister-a2b76f`) | ADR + spec-compliance test fixture | Foundation. The fixture becomes the executable contract for what Phase 1/2/3 must satisfy. No source code changes. |
| **Phase 3** (next) | MCP Registry surface — `GET /.well-known/mcp/servers` mapping to `proxy/upstreams` shape | Ecosystem citizenship. The MCP Registry [spec](https://modelcontextprotocol.io/registry/about) already defines server.json; cloister-as-private-registry is a structural fit. Doing this before Phase 2 keeps cloister discoverable to current-spec hosts during the protocol-version overlap window. |
| **Phase 2** | Sessionless-protocol support (SEP-2575 + SEP-2567) for upstreams that speak it | Future protocol. Build the dual-path code while the current path is still working — easier to refactor toward sessionless than to retrofit sessionless onto a hardened current-spec implementation. |
| **Phase 1** | Current-spec compliance — backend kind rename + `notifications/initialized` + version negotiation per upstream | Last. This is the smallest-surface, highest-risk change (touches every existing upstream); doing it last means the test fixture, registry surface, and dual-path code already exist as scaffolding, and Phase 1 is "satisfy the contract Phase 0 wrote." |

The intuition: "fix the bug" (Phase 1 in isolation) would patch a
deprecated path. The phase ordering ensures we *only* implement
current-spec strictness once the substrate is ready to also speak the
next protocol — minimizing the window where cloister is locked into
deprecated behavior.

## Decision

Cloister adopts the MCP-Proxy-Server framing formally.

1. **Naming**. The manifest backend kind currently called `httpForward`
   is conceptually an MCP Proxy upstream. It will be renamed `mcpProxy`
   in Phase 1, with a one-release deprecation alias so existing
   manifests keep working through the migration window.

2. **Phase 0 deliverables (this bead)**:
   - This ADR (the local design contract).
   - `test/spec/fixture-mcp-server.ts` — an importable strict-assert
     MCP server fixture that records spec violations on every request.
   - `test/spec/mcp-proxy-server-compliance.test.ts` — tests that
     exercise the obligations from the SEP §3 against
     cloister-as-MCP-client. Marked `it.skip` for the Phase 1/2/3
     contract; not gated yet.

3. **Phase 1 (future bead)**: rename `httpForward` → `mcpProxy`, with
   deprecation alias. Add `notifications/initialized` to the client
   lifecycle. Implement version negotiation per upstream (mark
   incompatible upstreams as `unreachable` rather than fall back).
   Tighten capability declaration (non-empty `capabilities` block in
   `initialize`). The Phase 0 fixture goes from `.skip` to gated.

4. **Phase 2 (future bead)**: dual-path support. When an upstream
   advertises SEP-2575 / SEP-2567 support, cloister speaks the
   sessionless protocol (per-request `MCP-Protocol-Version` header,
   `_meta` clientInfo, `server/discover` instead of `initialize`).
   The same fixture under its `mode: "next"` configuration exercises
   this path.

5. **Phase 3 (future bead)**: registry surface. A new well-known
   route kind (e.g. `mcpRegistry`) added to the manifest schema,
   mounted at `GET /.well-known/mcp/servers`, returns cloister's
   upstream catalog in the format the MCP Registry OpenAPI spec
   defines. This is the spec-aligned form of the SEP's `proxy/upstreams`
   RPC.

6. **SEP submission gating**. The SEP draft cannot be submitted
   upstream until cloister has shipped Phases 1–3 — the spec process
   requires a working reference implementation. Phase 0 (this bead)
   is the structural commitment that the reference implementation
   is being built. Phases 1–3 are the implementation.

## Consequences

**Positive:**

- The naming of `mcpProxy` makes the implementor read the MCP
  Specification's Lifecycle and Security Best Practices pages.
  `httpForward` does not. This is the single largest change.
- The Phase 0 fixture is the contract Phase 1/2/3 must satisfy. It
  defines what "cloister is MCP-spec-compliant" means in code, not
  in prose. A future change to `http-forward.ts` (or its successor)
  that breaks a fixture obligation fails the gate.
- The SEP gains a working reference implementation through cloister.
  This is the precondition for upstream submission.
- The phase order avoids implementing deprecated behavior twice.

**Negative / risks:**

- The `httpForward` → `mcpProxy` rename touches `cluster.capnp`,
  every cluster fixture, ARCHITECTURE.md, and the manifest TS
  mirror. The migration is mechanical but wide. Mitigation: ship
  the rename with a deprecation alias accepting both names for one
  release.
- The spec-compliance fixture lives in `test/spec/` — a new test
  directory. It must be excluded from the lint gate (the tests
  fail today, by design — they're the contract) until Phase 1
  lands. Mitigation: use `.skip` with a frontmatter comment
  pointing at this ADR.
- The Phase 0 contract may need revisions once Phase 1 implementation
  reveals corner cases. Mitigation: the fixture is a test file,
  not an external contract. Revising it in Phase 1 is normal.

**Cost:**

- One ADR, one fixture, one test file in Phase 0.
- Phase 1 is a single-PR rename + lifecycle add. Bounded.
- Phase 2 is a dual-path branch in `http-forward.ts` (post-rename
  `mcpProxy`). Larger; sequenced after Phase 3 to keep ecosystem
  visibility during the overlap window.
- Phase 3 is one new backend kind + one new route handler. Bounded.

## Alternatives considered

### Extend MCP Extensions framework (SEP-2133) instead of core data-layer change

The Extensions SEP-2133 provides a namespace (`io.modelcontextprotocol/<vendor>/<ext>`)
for modular and experimental MCP additions. We could declare the
proxy capability as an extension rather than asking for it in core.

**Rejected** because:

1. The "MCP Proxy Server" pattern is already named in the Security
   Best Practices document. It is not experimental; it is widely
   deployed. Extensions are explicitly for "modular, specialized, or
   experimental" additions. Putting `proxy` in extensions
   misclassifies its maturity.
2. The Security Best Practices' MUSTs already apply to proxies.
   Putting the proxy capability in extensions means a client that
   doesn't load the extension cannot tell it is talking to a proxy
   — but the security obligations still apply. The capability needs
   to be visible to *every* MCP client, which means it belongs in
   core capability negotiation.
3. The extension namespace (e.g. `io.modelcontextprotocol/proxy`)
   is awkward for what should be a first-class concept the spec
   already names.

### Do nothing (status quo)

Keep `httpForward(requiresSession=true)`. Add `notifications/initialized`
as a one-line bug fix to `doInitialize`. Skip the rename.

**Rejected** because:

1. It patches the current path without addressing the conflation.
   The bug class returns: the next spec obligation the implementation
   misses (version negotiation, capability declaration, token
   passthrough check) has the same root cause — the manifest field
   name doesn't prime the implementor to look at the MCP spec.
2. It implements deprecated behavior. SEP-2575 + SEP-2567 are landing.
   A proxy that hardens 2025-11-25 lifecycle compliance today has
   to refactor it out tomorrow.
3. It forfeits the SEP submission opportunity. Without a reference
   implementation aligned to the SEP, the upstream submission has
   no working code to cite.

### Implement Phase 1 first, then Phase 0 retroactively

Skip the test fixture. Fix the bug. Write tests after.

**Rejected** because:

1. The fixture is the contract. Writing tests "after" loses the
   benefit of test-driven specification — the implementation
   defines the tests instead of the spec defining the tests.
2. The Phase 1 PR becomes harder to review. Reviewers can't tell
   "is this behavior intentional?" without a fixture that asserts
   "this is what the spec requires."
3. The SEP submission requires the fixture to be lift-portable
   into `modelcontextprotocol/spec`'s test suite. Writing it
   against the cloister implementation rather than against the
   spec couples it to the implementation in ways that block
   upstreaming.

## Cross-references

- [ADR-0001](0001-workerd-mcp-gateway.md) — original MCP gateway
  framing. The "single MCP endpoint" claim is sound; what this ADR
  refines is *what cloister is on the wire* (a Proxy Server per
  the Security Best Practices doc).
- [ADR-0002](0002-edge-router-protocol-agnostic-backends.md) — the
  protocol-agnostic-backends framing. `httpForward` was one of the
  named backend kinds; this ADR renames it to its spec-aligned form
  in Phase 1.
- [ADR-0006](0006-derived-tool-schemas.md) — derived tool schemas
  (the `dynamicTools` field). This ADR retains the derivation
  semantics; it just renames the construct that uses them.
- [ADR-0007](0007-interlace-substrate.md) — the identity substrate.
  Per Obligation 3 of the SEP (token-passthrough prohibition),
  cloister obtains its own Interlace lease for each upstream and
  never forwards a client-issued lease. This ADR ratifies that
  property locally. *Amended 2026-12-31:* an upstream that asks for a
  credential of its own, a token say, is sent the deployment's by the
  vault, which makes the backend's requests
  ([ADR-0092](0092-a-backends-credential-is-the-vaults.md)).
- `docs/mcp-seps/SEP-XXXX-mcp-proxy-server-formalization.md` —
  the upstream draft this ADR is the local counterpart to.
- `cloister-91e5d4` — the mache lifecycle-skip bug that motivated
  surfacing the conflation. Its fix lands in Phase 1.
- `cloister-a2b76f` — this bead, Phase 0 deliverable.

## What this ADR does NOT decide

- **The exact wire shape of `proxy/upstreams`**. The SEP draft has
  one; Phase 3 will exercise it and may iterate. Locked in Phase 3.
- **Whether `perUpstreamConsent` defaults true or false in
  cloister**. Phase 1 default is `true` (manifest grants are
  per-upstream already, per ADR-0013); revisited if the SEP forces
  a different default.
- **Backend-kind enum vs string** in the renamed manifest schema.
  Phase 1 decision; mechanical.
- **Whether the Phase 0 fixture is unit-test-style (fetch-injected)
  or integration-test-style (real workerd serving on a port)**.
  Phase 0 uses fetch-injected to fit vitest-pool-workers; a future
  bead may add an integration variant once the contract is stable.

## Amendment 2026-12-21 — a tool's result reaches the client whole

The edge wrote every tool's result as one text. An `mcpProxy` or
`serviceBinding` backend read the first content block, parsed it as JSON when
it parsed (`toolTextValue`), and the edge wrote that value back as JSON. Every
other block was dropped: an image, an embedded resource, a resource link, a
second text, and `structuredContent`. A plain sentence came back quoted, as a
JSON string. A companion's several items came back as the JSON of a list
inside one text, a resource among them in a shape MCP does not define. A
tool's own failure (`isError: true`) became a JSON-RPC error, `-32000`, with
its text, or the `error` of the JSON its text held, and the proxy also took a
body holding `ok: false` or an `error` for one. MCP has a tool report its
failure inside the result, `isError` set, and not as a protocol error, so that
the model reads it and can correct itself (`CallToolResult.isError`,
2026-07-28).

So a backend returns MCP's `CallToolResult` (`ToolBackend.invoke`,
`src/backends.ts`), and the edge writes it whole:

- **An MCP upstream's result is forwarded as the upstream wrote it**
  (`upstreamToolResult`): every content block, `structuredContent`,
  `isError`, and a field a later revision adds. It is held to MCP's own schema
  for `CallToolResult` first: `src/generated/mcp/protocol.2026-07-28.json`,
  vendored from the ley-line-open release cloister pins
  (`rs/ll-core/mcp-protocol-schema`, whose build pins its digest). A result
  the schema does not admit is refused with `-32603`, naming where it fails;
  cloister does not repair one. A `resultType` other than `complete` is
  refused: cloister carries no interim result, so it does not pass one on as
  final. The `_meta` keys MCP reserves describe the upstream's response to
  cloister, such as its `serverInfo`, so they are dropped and the edge writes
  its own. A key MCP does not reserve is the upstream's and is kept.
- **A companion's result** (`leylineNet`, `udsForward`) becomes the blocks its
  items are (`callThroughCompanion`, `src/manifest/backends/companion.ts`): a
  text is a text, a binary item is an image (its bytes in base64, with its MIME
  type), and `isError` is carried. A resource item is an embedded resource
  whose `resource` is the item's bytes read as UTF-8 JSON: MCP's resource
  contents, a URI with its text or its base64 blob. The frame already carries
  a call's arguments as JSON bytes (`argumentsJson`). ley-line-open's
  `leyline-net/v1` writes the item as opaque bytes forwarded verbatim, but
  MCP has no form for bytes with no URI, so this is the one reading that
  re-emits the item without a translation. Bytes that are not UTF-8 JSON are
  refused, not guessed at, and the schema refuses JSON that is not a
  resource's contents.
- **A value cloister composes** (a Durable Object's, the bead-create
  orchestrator's) is one text, its JSON (`valueResult`), as before.
- **The edge holds every result to the schema before it writes one**
  (`writtenToolResult`, `src/routes/mcp.ts`), so a result a backend builds is
  held as an upstream's is. On the sessionless surface the edge then adds
  `resultType` and its own `serverInfo`, as before.
- **A tool's failure is its result.** `isError` and the upstream's blocks
  reach the client as written. A JSON-RPC error from an upstream is its
  refusal of the call and is passed on as before. ley-line-open's daemon sets
  `isError` from an op's `ok: false`, which every error envelope it writes
  holds, so an LLO op that fails reaches the client the same way
  (`dev/e2e-smoke.sh`'s `lsp_hover` of a file outside the source tree).
- **The bead-create orchestrator reads rsry's result the same way**
  (`createBeadViaRsry`). An `isError` from `rsry_bead_create` stops the
  handoff before any attestation is written, with rsry's own text, bounded
  (`boundedQuote`). The bead row is rsry's `structuredContent` when it
  sends one, else the JSON of its one text block; anything else is refused.

What a tool declares in `tools/list` (its `title`, `annotations`,
`outputSchema` and `icons`) is not changed here.

## Amendment 2026-12-22 — an upstream's refusal, as the client reads it

An upstream refuses a call in one of two ways: an HTTP status other than 2xx,
or a JSON-RPC error. Each backend read them its own way. The companion, the
proxy and a service binding each read a refusing body whole and passed on its
first 200 UTF-16 code units, marked with an ellipsis; the bead-create
orchestrator passed on rsry's first 200 unmarked, and the proxy's `initialize`
passed on none. A JSON-RPC error was passed on with the code and the message
the upstream wrote, whatever they were.

So one reader in `src/backends.ts` says what a refusal passes on, and every
backend that calls an upstream uses it:

- **A refusing body is read to a bound** (`upstreamBodyText`): at most
  `MAX_UPSTREAM_BYTES`, then the rest of its stream is cancelled. It is read
  by the Encoding standard's UTF-8 decode, which fetch's `text()` is defined
  by, and cut by code point to `MAX_QUOTED_TEXT`, with the mark
  `boundedQuote` writes, the bound a tool's own failure text already
  has. However the bytes before the byte bound are written, they decode to
  more code points than that (UTF-8 writes one in four bytes at the most, the
  decode drops a byte order mark, and a character the bound cuts in two is
  left out), so what it passes on is what reading the whole body would. The
  refusal is the edge's internal error, `<who>
  returned HTTP <status>: <text>` (`upstreamHttpRefusal`), from the companion,
  the proxy (its `initialize` too), a service binding and rsry.
- **A JSON-RPC error is held to MCP's `Error`** (`upstreamRpcRefusal`), an
  integer code and a string message, or it is refused as an error MCP does not
  define, naming where. Its message is bounded the same way.
- **Two codes are kept, and every other is written as the edge's internal
  error, naming it** (`<who> refused the call with error <code>: <message>`).
  An upstream's code describes the request cloister made it, and the client's
  request is another:
  - `-32602` is kept. MCP has it for an unknown tool name or invalid tool
    arguments (`InvalidParamsError`), and cloister passes on the client's
    arguments as given, and its tool name less the backend's prefix, so an
    upstream that refuses them refuses the client's call.
  - `-32603` is kept: the upstream could not complete the call, so the edge
    could not.
  - JSON-RPC's other codes (`-32700`, `-32600`, `-32601`) say what the
    upstream made of the request cloister wrote. MCP's own (`-32020` to
    `-32022`) say it of cloister's headers, capabilities and protocol version,
    MCP has each answered with HTTP 400 where the edge answers a call with
    200, and `-32022` carries the versions the upstream supports, which are
    not the edge's.
  - A code from `-32000` to `-32019` is one an implementation defines for
    itself (MCP 2026-07-28), so it means what the upstream says it means, and
    cloister writes its own lease refusals there
    (`src/routes/lease-middleware.ts`), so the client would read an
    upstream's as the edge's.
  - An error's `data` is not carried, as before: the edge's errors carry none,
    and an upstream defines what its own holds.
- **A tool no backend handles is `-32602`**, as MCP's `InvalidParamsError`
  has it, where the edge wrote `-32601`, JSON-RPC's code for a method that
  does not exist: the method, `tools/call`, exists. ADR-0002 is amended to
  match.

The codes are read from the vendored schema (`$defs.InvalidParamsError`,
`$defs.InternalError`), not written by hand.

## Amendment 2026-12-22 — the bead store answers MCP's `tools/call`

The `durableObject` backend sent its object a JSON-RPC request of a shape of
its own: the method was the tool's name, `bead_update`, the params were the
call's arguments, and the object's result was read as a value cloister
composes (`valueResult`). So the store spoke a protocol no other server
speaks, and three callers each wrote their own `tools/call`: the
`durableObject` and `serviceBinding` backends and the bead-create
orchestrator's call of rsry. A call of a bead the store does not hold was
answered as a success: `bead_update`, `bead_close` and `bead_comment`
answered that the bead had changed, and changed nothing.

- **The object answers MCP's `tools/call`** (`BeadStore.fetch`,
  `src/beads.ts`), and one function writes every such call and reads its
  answer (`upstreamToolCall`, `src/backends.ts`): for the `durableObject`
  and `serviceBinding` backends and for `rsry_bead_create`. The answer is
  read as an upstream's is, by the two amendments above: a JSON-RPC error is
  the object's refusal of the call (`upstreamRpcRefusal`), so a `-32602` the
  store writes reaches the client after the binding's name, and the result is
  forwarded whole once MCP's schema holds it (`upstreamToolResult`), which
  names who answered when it refuses one. A value cloister composes is still
  one text (`valueResult`): the store writes its tools' results with it, so
  the backend forwards a result and composes none.
- **The store answers as an MCP server does.** A body that is not JSON is
  `-32700`, one that is not a JSON-RPC request is `-32600`, a method other
  than `tools/call` is `-32601`, naming it, and a tool it does not serve is
  `-32602`, as are arguments its schema refuses (ADR-0006, amended
  2026-12-22). The codes are read from the vendored schema. It serves the six
  tools the declaration lists. `bead_get`, which no declaration lists and
  only tests called (ADR-0002, amended 2026-12-22), is gone.
- **A call of a bead the store does not hold is the tool's failure.**
  `bead_update`, `bead_close` and `bead_comment` name a bead by its id. When
  the store holds none, the tool ran and failed, so its result says so,
  naming the repository and the id, with `isError` set, and nothing is
  written. A comment and the bead's `updated_at` are one write
  (`transactionSync`).
- **The backend refuses a call that names no object.** The key argument
  (`keyArg`) names the Durable Object a call goes to, so a key that is not a
  non-empty string is refused `-32602`, by the argument's name, before any
  object is reached. The backend read the key as text, so `repo: 5` reached
  the store named `5`.
- **The edge calls only the tools a route declares**, `bead_create` among
  them, with the lease gate on as with it off: it finds the backend that
  declares the tool, then runs `bead_create` through the orchestrator.

## Amendment 2026-12-23 — the edge's own errors carry the codes MCP's schema gives them

The edge refused two requests with `-32600`, JSON-RPC's code for a message
that is not a request, where MCP 2026-07-28 has a code for the error:

- **A version the edge does not support is `UnsupportedProtocolVersionError`,
  `-32022`.** A sessionless request whose `MCP-Protocol-Version` header names
  a version the edge does not support is answered with HTTP 400 and, as
  `data`, the versions the edge supports and the one requested, as MCP's
  definition has it. The edge sent the status, the message and the `data`,
  under `-32600`.
- **A `_meta` protocol version that disagrees with the header is
  `HeaderMismatchError`, `-32020`**, MCP's code for a header whose value does
  not match the corresponding value in the body, with HTTP 400. The edge
  answered a missing or malformed header with it already.

Every code MCP's schema fixes is now read from the vendored schema, and none
is written as a number:

- **One rule reads a code from a definition** (`fixedCodes`,
  `src/mcp-error-codes.ts`): it fixes one where a property named `code` has a
  `const`, at any depth. JSON-RPC's codes are fixed on the error object
  (`ParseError`), MCP's own on the response's `error`, in an `allOf`
  (`UnsupportedProtocolVersionError`), so the path the gateway read before,
  `$defs.<name>.properties.code.const`, read JSON-RPC's alone. `schemaCode`
  (`src/backends.ts`) reads each code the gateway writes by the rule, and the
  module refuses to load when a definition fixes no code or more than one.
  The edge, the proxy's `roots/list` answer and the companion backends wrote
  theirs as numbers; each names its constant.
- **`lint:mcp-error-codes` holds it.** It reads every code the vendored
  schema fixes by the same rule, and refuses a negated numeric literal of one
  of them in the gateway's code, read through the gateway's program, however
  the number is written. The codes cloister defines for itself, from `-32000`
  to `-32019`, are not the schema's, so it reads none of them.

The legacy `initialize` keeps `-32600` for a version the edge does not
support. The revisions that govern it have the server answer with a version
it supports instead, and reading that is a change of its own: the 2025-11-25
schema is not vendored.

## Amendment 2026-12-23 — the edge's sessionless answers are MCP's

Three answers the edge wrote on the 2026-07-28 revision were not the ones
MCP's schema defines:

- **`server/discover` answers MCP's `DiscoverResult`.** It wrote
  `protocolVersion` and `serverInfo`, which the definition does not name, and
  left out `cacheScope` and `ttlMs`, which it requires. The revision is the
  request's own header, and the server's name is the `_meta` key every
  sessionless result carries. `cacheScope` is `"private"`: the answer is
  lease-gated (ADR-0016; threat model §13.5), so no cache may serve it across
  authorization contexts. `ttlMs` is `0`: the gateway declares no freshness
  for it, and 0 claims none.
- **`subscriptions/listen` is a method the gateway does not implement.** It
  answered with an acknowledgement MCP does not define (`acknowledged`, the
  request's `subscriptions` echoed, `implementationStatus: "stub"`), read a
  member the request does not have (MCP's is `notifications`), and delivered
  nothing. MCP's listen is a stream: the first message on it is a
  `notifications/subscriptions/acknowledged` that names the notification
  types the server will deliver, so no single JSON answer is one. The gateway
  delivers none. Its capabilities raise no flag that promises one
  (`listChanged`, `subscribe`), and a client re-reads a list when the `ttlMs`
  of its last answer says to. MCP's `MethodNotFoundError` is what a server
  answers for a method it does not implement, and the schema obliges a
  server to implement `server/discover`, not listen. A request for listen
  needs what one for any method the gateway does not serve needs, a valid
  lease alone (interlace-spec 0.2.0-draft SCOPES.md §4.1). Delivering a list
  change would be a
  change of its own: the gateway would hold a stream for each client, follow
  each upstream that raises `listChanged`, and sign each stream as RECEIPTS.md
  §2.4 has it.
- **An error to a request with no id the edge can read leaves `id` out.** A
  body too large to read, a body that is not JSON, and a notification have
  none. JSON-RPC 2.0 writes `null` (§5), but MCP's 2026-07-28 schema has no
  null id: a `RequestId` is a string or an integer, and an error response may
  leave its `id` out. The legacy revision keeps `null` (`answerId`,
  `src/routes/mcp.ts`).

`test/contracts.test.ts` holds each answer the edge writes on the sessionless
revision to MCP's definition of it, read from the vendored schema by the
function that reads an upstream's answer (`definitionProblems`,
`src/backends.ts`): a result to its method's response and to the members its
definition names, and an error to JSON-RPC's error response and to the
definition MCP gives its code.

## Amendment 2026-12-23 — the edge reads each message by its client's revision

The edge read a message by casting it to a JSON-RPC request and taking the
members it used. A body that was not an object, or whose `jsonrpc`,
`method`, `params` or `id` was of another type, reached the lease gate and
dispatch, and a method's params were read only where the method used them:
`tools/list` with no `params` was answered as one with them, and
`tools/call` named its tool by whatever `params.name` held. A sessionless
request's `_meta` was read for its revision alone.

Each message is now read as its client's revision defines it, before the
lease gate (`readSessionlessMessage`, `readLegacyMessage`,
`src/routes/mcp.ts`):

- **The sessionless revision is read by MCP's 2026-07-28 schema**, in the
  order it can be answered:
  1. The revision the header names. One the edge does not serve is refused
     with `UnsupportedProtocolVersionError`, as before, and nothing more is
     read. The answer carries the message's id only when it is a
     `RequestId`, a string or an integer (`readableId`).
  2. The envelope. A message with an `id` member is read by MCP's
     `JSONRPCRequest`, one without by its `JSONRPCNotification` (JSON-RPC
     2.0 §4: a notification is a request with no `id`). One the envelope
     refuses is no message MCP defines: `InvalidRequestError`, HTTP 400,
     with no id, as an answer to a request whose id cannot be read has none
     (§5, and `answerId` above).
  3. The headers. `Mcp-Method` and `Mcp-Name` are held to the body as
     before, and a request whose `_meta` names a revision other than the
     header's, which MCP's `RequestMetaObject` says MUST match it, is
     refused with `HeaderMismatchError`.
  4. The message MCP defines for the method: the member of `ClientRequest`
     or `ClientNotification` whose `method` it is (`clientMessageDefinition`,
     `src/backends.ts`). One that refuses the message is answered with
     `InvalidParamsError`: a request with its id and HTTP 200, as any answer
     to it, a notification with no id and HTTP 400, as Streamable HTTP has a
     server refuse a notification it cannot accept. A method MCP defines no
     message for is read by the envelope alone, and dispatch answers it.

  Each member defines `id`, `jsonrpc` and `method` as its envelope does,
  and nothing beside `params`, so what a member refuses in a message its
  envelope holds is the message's params. Invalid params is JSON-RPC's code
  for that, and MCP's Python SDK answers a request that fails its type's
  validation with it too. `test/backends.test.ts` holds the schema to the
  premise, so a revision whose members differ from their envelope elsewhere
  fails there.
- **What is read before the gate depends on the message and the schema
  alone.** Every method MCP defines is read by its definition, whether the
  gateway serves it or not, and a message its definition holds reaches the
  gate, as one whose method MCP does not define does. So an answer before
  the gate says nothing of which methods the gateway serves, as the gate's
  own refusal says nothing (threat model §13.5). *Amended 2026-12-28:* a
  message is read once its sender's signature verifies
  ([ADR-0053](0053-lease-gate-authority-resolution.md)), so a client the gate
  refuses is told nothing of its message.
- **A refusal names one problem** (`definitionRefusal`): the first, by its
  path in the message, and how many more there are. A path holds the
  message's keys, and a problem's line can be many times longer than what
  it is about, so a refusal that named each could be many times longer than
  the message. The line is bounded as an upstream's text is, and only the
  first is formatted. The bound and its function are renamed
  `MAX_QUOTED_TEXT` and `boundedQuote`, from `MAX_UPSTREAM_TEXT` and
  `boundedUpstreamText`, since a client's text goes through them too. An
  upstream's result that MCP does not define is refused the same way.
- **The legacy revision is read by JSON-RPC 2.0.** The 2025-11-25 schema is
  not vendored, so a message with no revision header is read by JSON-RPC
  2.0's §4 (`jsonRpcProblem`): an object whose `jsonrpc` is `"2.0"`, whose
  `method` is text, whose `params`, if present, is an object or an array,
  and whose `id`, if present, is text, a number or null. One that is not is
  refused with `-32600`, JSON-RPC's null id and HTTP 400. `tools/call` reads
  its params on both revisions (`callTool`): a tool named by no text, and
  arguments that are not an object, are invalid params.
- **The proxy writes the `_meta` MCP's `RequestMetaObject` defines.** On the
  sessionless revision it wrote `clientInfo` and `clientCapabilities`, which
  the object does not name, and left out
  `io.modelcontextprotocol/clientCapabilities`, which it requires. It writes
  `io.modelcontextprotocol/protocolVersion`, `…/clientCapabilities` and
  `…/clientInfo`. The capabilities are an empty object: on this revision a
  server asks its client for input inside a result (`InputRequiredResult`),
  which the proxy does not answer yet, and an empty object declares no
  optional capability. It sends no `notifications/roots/list_changed` on
  this revision, which defines no such notification. The legacy handshake is
  unchanged.

`test/contracts.test.ts` holds each refusal to MCP's definition of it, the
legacy reading to JSON-RPC 2.0, and, under an enforcing gate, the answers to
a method the gateway serves and to one it does not to each other.
`test/manifest/mcp-proxy-dynamic.test.ts` and the compliance fixture
(`test/spec/fixture-mcp-server.ts`) read each message the proxy sends by the
schema, as the edge reads one.

## Amendment 2026-12-23 — a notification is accepted, never answered

A message with no `id` member is a notification (JSON-RPC 2.0 §4.1), and no
answer is written to one. Streamable HTTP has a server accept a notification
with HTTP 202 and no body, and refuse one it cannot accept with an HTTP error,
whose body may be a JSON-RPC error with no id. The edge read every message as
a request and dispatched it: it answered `notifications/initialized` and
`notifications/roots/list_changed` with a result of its own, `{}` with a null
id at HTTP 200, answered any other notification with `MethodNotFoundError`,
and ran the tool that a `tools/call` with no id names.

- **A notification is gated, then accepted with 202 and no body.** It is read
  as its revision has it (the amendment above), then gated as a request is.
  One the gate refuses gets the gate's HTTP error, whose JSON-RPC error names
  no id on the sessionless revision and JSON-RPC 2.0's null id on the legacy
  one. One the gate admits is accepted, and carries its receipt (RECEIPTS.md
  §2.6) over the 202 and the empty body (§2.1), with no content origin. It
  needs a valid lease alone, whatever its method, since it calls nothing
  (interlace-spec 0.2.0-draft SCOPES.md §4.1; ADR-0007, amended 2026-12-23).
- **None is dispatched.** A request's method sent with no id calls nothing:
  no one would read its answer. What a notification does is the gateway's own
  state, by its revision. On the legacy one, `notifications/roots/list_changed`
  forgets the roots the gateway holds for the peer and tells each proxied
  upstream, as before (`notify`, `src/routes/mcp.ts`); 2026-07-28 defines no
  such notification, since a client there gives its roots when it is asked
  for them. `notifications/initialized` ends a handshake the gateway keeps no
  state for. `notifications/cancelled` asks the server to stop a request, and
  MCP says its processing SHOULD cease. The gateway stops none yet: each
  request runs to its end, and its answer is written to a client that will
  not read it. A notification MCP does not define does nothing: JSON-RPC 2.0
  has no answer for one, not even an error (§4.1).
- **A notification's method sent with an id is a request**, for a method the
  gateway does not serve, so it is answered with `MethodNotFoundError`. On
  the legacy revision an `"id": null` makes a message a request too
  (JSON-RPC 2.0 §4); on the sessionless one MCP's `JSONRPCRequest` refuses
  it, since a `RequestId` is text or an integer.

`test/contracts.test.ts` holds each case ("a notification is accepted with
202 and no body"), and `test/spec/interlace-receipts.test.ts` holds the
receipt of a notification the gate admits to its status and its empty body.

## Amendment 2026-12-23 — `/mcp` serves POST alone

`GET /mcp` answered with an event stream whose first event was a JSON-RPC
response, with `id` 0 and a result naming a protocol version and the
gateway's capabilities, and which carried nothing after it but a comment every
15 seconds. That response answered no request: a response's `id` is the id of
the request it answers (JSON-RPC 2.0 §5), and the client had sent none.

- **The gateway sends no message a client did not ask for**, which is what a
  stream would carry. It serves no `subscriptions/listen`, the 2026-07-28
  request that "Replaces the previous HTTP GET endpoint" (MCP's schema), and
  its capabilities name no notification (`SERVER_CAPABILITIES`,
  `src/routes/mcp.ts`).
- **So `/mcp` serves POST alone**, and answers every other method with 405
  and an `Allow` header that names POST (RFC 9110 §15.5.6). On the legacy
  revision, Streamable HTTP has a server that offers no stream at its
  endpoint answer a GET so: a client that asks for one is told there is none,
  and holds no connection open for it.
- **When the gateway has a message to send unasked**, it serves
  `subscriptions/listen`, and what a legacy client's GET is given is decided
  with it.

`test/contracts.test.ts` ("McpEdgeRoute HTTP methods") holds GET, HEAD, PUT
and DELETE to the 405 at the route, and `test/mcp.test.ts` holds GET and
DELETE to it through the Worker.

## Amendment 2026-12-23 — the proxy reads an upstream's answer as the transport writes it

Streamable HTTP has a server answer a POST that carries a request in one of
two ways, which the answer's Content-Type names: `application/json`, one JSON
object, the response; or `text/event-stream`, an event stream, in which the
server may send its own requests and notifications before the response
(MCP 2025-11-25, Transports, "Sending Messages to the Server"). Only
`tools/call` read both. It matched the Content-Type's text, read any answer it
did not take for an event stream as JSON, and passed over a body it could not
parse. It parsed an event stream with a parser of its own, which ended a line
only at LF or CRLF, dispatched an event no blank line ended, read an event of
any type as a message, and passed over one whose data did not parse. It read
only a response to request 0, so it passed over an error that names no
request and a response to another. Once it had the response it released the
stream without cancelling it, so the rest of the stream stayed open. A
listing answered with an event stream was refused as a body that cannot be
read as JSON, and `initialize`'s answer was read only when it was JSON, its
version check passed over otherwise.

- **An answer is read by its media type** (`answer`,
  `src/manifest/backends/mcp-proxy.ts`), which `contentType`
  (`src/wire/media-type.ts`) reads by WHATWG MIME Sniffing's grammar ("parse a
  MIME type"), through `MIMEType` from `node:util`, which workerd serves under
  `nodejs_compat`, set on both deployment paths. `application/json` is one
  JSON-RPC response and `text/event-stream` an event stream. JSON that is no
  object, such as a batch, is refused: the proxy sends one request, which one
  response answers. Any other media type, none, and a value that is no MIME
  type, such as the list two Content-Type headers combine into, are refused by
  name, and the body is let go of unread.
- **An event stream is read as HTML reads one** ("Interpreting an event
  stream"), by `streamEvents` (`src/manifest/backends/event-stream.ts`): a
  line ends at CRLF, LF or CR, a blank line dispatches an event, and the
  stream's end discards one no blank line ended. The platform's
  `EventSource.from` is not used: an event ID set by an event with no data,
  as a priming event is, cannot be read from it; it keeps an `id` that holds
  U+0000, which HTML's steps ignore; it reports the stream's end only as an
  error the platform logs as uncaught; and closing it does not cancel the
  stream it reads.
- **Each `message` event's data is one JSON-RPC message**, which MCP's schema
  defines (`JSONRPCMessage`). An event whose data is empty carries none: MCP
  2025-11-25 has a server prime a stream with one, to give a client an event
  ID to resume from. An event of another type is no message. The upstream's
  requests are answered as they come, its notifications are not read, and the
  response ends the read: the rest of the stream is cancelled, which lets the
  connection go. An event whose data is not JSON, a message MCP does not
  define, a stream that ends before the response, and one that fails, are
  refused. Cloister resumes no stream, so a refusal names the last event ID
  the stream set.
- **The response is the one to the request**: MCP's `JSONRPCResponse`, to the
  request's id (each request the proxy makes is id 0, the one request of its
  POST), or naming none, as an error to a request whose id could not be read
  does. A response to another request is refused. A result that names no
  `resultType` is read as `complete` in either mode, as MCP has a client read
  one from a server of an earlier revision, and as the tool result's reader
  does (`upstreamToolResult`, `src/backends.ts`).
- **Every answer is read so**: `initialize`'s, `tools/list`'s in both modes,
  and `tools/call`'s. `initialize` refuses an error, and a result that names
  no protocol version, which `InitializeResult` requires in each revision
  that has `initialize`.
- **Every Content-Type the gateway reads is read so.** The receipt emitter
  leaves an event stream to its stream wrapper by its media type, and the
  token endpoint reads a form by its own, so a longer type that starts the
  same is another. `lint:media-type` holds the gateway's code to the one
  reader: outside `src/wire/media-type.ts` it refuses a read of the header by
  its name.

`test/manifest/event-stream.test.ts` holds the reader to HTML's steps and
examples, `test/wire/media-type.test.ts` the media type to the grammar, and
`test/manifest/mcp-proxy-dynamic.test.ts` ("an upstream's answer, read as
Streamable HTTP writes it") each answer the proxy reads, refuses and lets go
of.

## Amendment 2026-12-23 — the edge signs each answer whole

The edge answers each request with one JSON body, or with 202 and none (the
amendments above), and a receipt is a header over the whole body
(RECEIPTS.md §2.1). The emitter left an answer whose media type is
`text/event-stream` unsigned, for a stream signer, `wrapSseWithReceiptStream`,
to sign with §2.4's paired commitments. No answer reached it, since the edge
writes no stream, and no production code imported it or the verifiers of its
commitments. It also read §2.4 its own way: it hashed each event's block as
written, every line of it, where §2.4 chains the data lines; it found an
event's end only at `\n\n`, where HTML's steps end a line at CR, LF or CRLF;
and when the stream it read failed, it signed the close with `close_status`
`ok`, the value for a stream that ended as it should. §2.4 has no value for
a stream whose source failed.

- **Every answer is signed whole.** `attachReceipt` signs each 2xx answer
  over its body, whatever its media type. A streamed answer would be read
  whole before its receipt is written, and so would not stream: the edge
  writes none, and one it wrote unsigned would break §2.6, which has every
  authenticated 2xx answer carry a receipt.
- **The stream signer is retired**, with its commitments' types, encoders,
  decoders, signers and verifiers (`src/routes/receipt-stream.ts`, and their
  parts of `src/wire/receipts.ts` and `src/wire/receipt-verify.ts`). No
  other implementation reads a stream receipt, and the spec's vectors cover
  §2.1 alone.
- **When the edge writes a stream**, as `subscriptions/listen` would have it
  do (the amendment above that has `/mcp` serve POST alone), it signs the
  stream as §2.4 has it, with a signer written then. The signer reads the
  events it signs as HTML's steps do, as the proxy reads an upstream's
  (`src/manifest/backends/event-stream.ts`), and before it ships §2.4 says
  which bytes of an event are its `event_data` and gives `close_status` a
  value for a stream its source ended early.

RECEIPTS.md §2.4 says so in its status, and
`test/routes/receipt-emitter.test.ts` holds an event-stream answer to a
receipt over its whole body.

## Amendment 2026-12-23 — one MCP client

Three callers made MCP's `tools/call` with no session through a function of
their own (`upstreamToolCall`, then in `src/backends.ts`): the
`serviceBinding` backend, the `durableObject` backend, and the bead-create
orchestrator's call of rsry. It wrote the request with no `Accept` header,
where Streamable HTTP has a client list both media types an answer may be
(MCP 2025-11-25, Transports, "Sending Messages to the Server"), and with no
`Mcp-Method` or `Mcp-Name` (SEP-2243), which the proxy derived from the
requests it sent through a function of its own, its `initialize` and its
notifications aside. It read every answer as JSON, whatever its media type, so an
answer written as an event stream was refused as a body that is not JSON, and
one of another media type was read as JSON when it parsed. It held the answer
to no definition MCP's schema gives: a response to another request was read as
the answer, and so was a message that names another JSON-RPC version. The
proxy wrote each request and read each answer as the amendment above ("the
proxy reads an upstream's answer as the transport writes it") has it, in code
of its own.

- **One module is cloister's MCP client** (`src/mcp-client.ts`). Every message
  cloister sends an MCP server that names a method, each request and each
  notification, is written there (`messageInit`): a POST of the one message
  that lists both media types (`messageHeaders`), its `Mcp-Method` and
  `Mcp-Name` derived from the message and set nowhere else, as the edge holds
  a client's requests and notifications to them (threat model §13.11, rule 4).
  Every answer is read there (`readAnswer`), as
  that amendment has the proxy read one: by its media type, an event stream
  read as HTML reads one, the response the one to the request and held to
  MCP's schema, and the rest of a stream cancelled.
- **A request an upstream makes in an event stream is answered by the
  caller's rule**, POSTed on its own, as the transport has a client send a
  response (`sendResponse`), and an answer the upstream refuses, or that
  cannot be sent, is recorded. The proxy answers `roots/list` from the calling
  peer's roots, as it did. A `tools/call` with no session declares no
  capability, so it answers each request as one of a method it does not
  serve, `-32601` (`methodNotFound`).
- **`upstreamToolCall` makes its call through it**, so its three callers write
  and read as the proxy does. The `serviceBinding` kind stays: it is the one
  way to declare an MCP upstream that is a Worker reached by a service binding
  on both deployment paths, where the `mcpProxy` backend's service binding is
  held to workerd alone and its URL to Cloudflare alone (`BindingName`,
  `src/core-env.ts`).

`test/mcp-client.test.ts` holds the messages the client writes, each answer it
reads and refuses, and an event-stream answer through each of the three
callers; `test/manifest/mcp-proxy-dynamic.test.ts` holds each answer the proxy
reads, and the method each message it sends names, in a session and out of
one.

## Amendment 2026-12-23 — a backend's protocol mode is one the proxy implements

An `mcpProxy` backend names the MCP revision the gateway speaks to its
upstream in `protocolMode` (item 4 of the Decision): `current` (2025-11-25,
with a session where the upstream requires one), `next` (2026-07-28,
sessionless) or `auto` (sessionless until the upstream refuses
`server/discover`, then `current`). Both schemas declared the field as text,
and the proxy read every value but `next` and `auto` as `current`: the empty
text, and a misspelt mode (`nxt`, `Next`) alike, so a backend declared to
speak 2026-07-28 could speak 2025-11-25 with nothing to say so.

- **The mode is an enum**, `ProtocolMode`, in `manifest/cluster.capnp` and
  `manifest/cloister.capnp`: `current`, `next` and `auto`, the first the
  default. The text field keeps its ordinal, renamed `protocolModeRetired`
  (ADR-0004), and the mode is a new field, `protocolMode @8`, so a
  declaration writes the key it wrote. The generated zod, Go and published
  cluster.toml schemas carry the enum, and the hand types take it from the
  generated zod (`ProtocolMode`), so the modes are written once.
- **A mode the enum does not hold is refused where a declaration is read**:
  cluster.toml's parser and the gateway's declaration reader
  (`readGatewayDeclaration`) name the field and the modes there are, in the
  schema's words. A value of `protocolModeRetired` is refused by name: in
  cluster.toml any value, since the published schema does not define the key
  (`withheld-fields.mjs`), and in `gateway.json` a value but the empty text,
  which a JSON reader cannot tell from one left out, as `upstreamHost` is
  (ADR-0075 §18). The writer (`clusterToToml`) refuses to write one.
- **The proxy restates no default.** The declaration reader gives every
  backend its mode and the gateway's type requires one, so the proxy reads the
  mode it is given, and a value that is none of the three, which only code
  that bypasses both can give, is refused where the proxy reads it, where it
  was read as `current`.
- **The gateway's declaration reader reads a refusal inside a union as
  cluster.toml's parser does** (`capnpIssues`, `src/manifest/schema-issues.ts`,
  which both use): it names the field in the member the declaration names,
  where it named the route's kind as zod's "Invalid input".
- **`gateway/gateway.json` leaves out the value the gateway's reader gives a
  field the file leaves out** (`minimalForm`,
  `cli/lib/cluster/emit-gateway.mjs`). It left out a value that was its
  type's zero (`""`, `0`, `false`, `[]`), and an enum's default is a name, so
  every backend's mode would have reached the file, and so would a field later
  declared as an enum, in every file, where a gateway older than the field
  refuses a key it does not define. The writer asks the reader what it gives
  each key it leaves out, so it states no default, and a backend's mode
  reaches the file only when it is not `current`.

`cli/test/cluster/cluster-toml-roundtrip.test.mjs` holds each mode through
the round trip, and the parser's and the writer's refusals;
`gen/test/cluster-toml-schema.test.mjs` holds the retired field to the
published schema and the parser's refusal; `test/manifest/declaration.test.ts`
holds the gateway's reading of each mode, its refusals, and the default;
`cli/test/cluster/emit-gateway.test.mjs` holds that `gateway.json` writes a
mode that is not the default and leaves out one that is; and
`test/manifest/mcp-proxy-dynamic.test.ts` holds that a mode the schema does
not declare reaches no upstream.

## Amendment 2026-12-26 — the edge serves a web page where its operator names the page's origin (`cloister-ca2582`)

A browser sends what the page it shows asks for, whoever wrote the page, and
writes whose page that is in `Origin`: Chromium 158 was seen to, on a page's
`POST`, form, preflight and WebSocket and on a `fetch` whose answer the page is
to read (ADR-0040, amended 2026-12-26). A program that shows no page has none to
name. So the edge can tell whose request it is before it reads anything else,
and its operator says which pages it serves.

### Decision

**`/mcp` serves a page whose origin `ALLOWED_ORIGINS` names, and no other.** One
function reads the setting (`unnamedPage`, `src/routes/web-page.ts`), and the
edge asks it first, whatever the request's method and whether the lease gate is
on or off.

- *What the setting names.* It is a list, comma-separated. An entry is an
  origin as a browser writes one: a scheme, a host, and a port where it is not
  the scheme's own (`https://app.example`, `http://localhost:3000`). `*` for
  the port names every port (`http://localhost:*`), and `*` alone names every
  page. **An empty setting names none, where it had named every one.** An entry
  that is none of these names nothing. A browser writes `null` for a page whose
  origin it does not tell, and many pages share it, so no entry names it but
  `*`.
- *A page that is not named* is answered 403 before its request's body is read,
  with a JSON-RPC error: `-32000`, the code a body over the bound gets, and the
  id of a request the edge cannot read. No header says the page may read the
  answer, so the log is where the reason is found: one event with the page's
  origin, and with the entries of the setting that are no origin, if it has any.
- *A page that is named* is served as a program is. Each answer of the edge's,
  a refusal too, carries the page's origin in `Access-Control-Allow-Origin`,
  and `Vary: Origin`, written before the answer's receipt is signed.
- *Its preflight is answered.* A browser asks before it sends what no form
  could, and a request with JSON in it is one: it sends an `OPTIONS` with
  `Origin` and `Access-Control-Request-Method` (Fetch, "CORS-preflight
  request"). The answer is 204, and says that the page may send a `POST`, with
  each header it asks to send. The edge reads the headers it knows and passes
  over any other, so it keeps no list of them. The `cors` package vite bundles
  answers so too when it is given no list.
- *A request without `Origin`* is answered with no header for a browser. Those
  answers had carried `*`, or the setting's first entry.

A name for a page is no credential. When the lease gate is on, a named page's
request needs the lease a program's does.

### Alternatives considered

- *Loopback origins by default*, as vite's dev server has it (7.3.8,
  `defaultAllowedOrigins`). A page that another program on the machine serves
  is no more its operator's than one on the internet, and one line of
  configuration names it.
- *One rule in the Router, for every route.* What the gateway publishes it
  serves anyone, and some of it a page of any origin is to read, by the
  specifications it is published under (ADR-0007, WebFinger and NIP-05). A
  request the gateway relays is its peer's to refuse. The lease gate asks the
  same function where it has no lease to go by (ADR-0053, amended 2026-12-26).

### Tests

`test/routes/web-page.test.ts` holds what an entry names and what it does not;
that each method of a page that is not named is refused, in either posture of
the gate, before its message is read; that every answer the edge writes to a
page that is named is the one a program gets, with the two headers; the receipt
over them; and the preflight. `lint:trust-env-locality` holds the setting to its
one reader.

## Amendment 2026-12-26 — a tool's request for input reaches the client, and its answer the tool (`cloister-ca2582`)

On MCP 2026-07-28 a server sends its client no request. A tool that needs
something of the client answers the call with an `InputRequiredResult`: a result
whose `resultType` is `input_required`, with the requests it makes of the client
(`inputRequests`) and a text of its own (`requestState`), one of the two at
least. The client calls again, with its answers (`inputResponses`) and that text.
A request for input is one of three: to ask the user (`elicitation/create`), to
ask a model (`sampling/createMessage`), or to list the client's roots
(`roots/list`).

On this revision the proxy declared no client capability to its upstreams, so a
tool behind the gateway could ask for nothing, and it refused a result that
asked. A tool that needs input could not be used through the gateway.

This rests on MCP's schema for the revision, vendored
(`src/generated/mcp/protocol.2026-07-28.json`). MCP's pages on the pattern were
not read for it.

### Decision

**The gateway carries a tool's request to the client that called it, and the
client's answer to that tool.** It does so where both sides speak 2026-07-28:
the client, and the upstream of an `mcpProxy` backend.

- *What a client can be asked for is what it declares.* Each call the proxy makes
  names the `elicitation`, `roots` and `sampling` of the client's own
  `clientCapabilities`, as the client wrote them, and no other member. The
  gateway does not know what a capability MCP does not define would have it
  carry. A client on the legacy revision has no result that asks for input, so
  its calls declare none.
- *A result that asks is held to three things before it is passed on*: MCP's
  definition of it, its rule that it carries requests or a state, and that each
  request is of a kind the client declared on the call. One that fails is the
  upstream's fault, `-32603`, and says which. One that passes is written to the
  client as the call's result, with the upstream's own fields kept and dropped as
  a complete result's are (`upstreamToolResult`, amended 2026-12-21). The edge
  holds every backend's result to the same three. What a capability says within
  itself (`elicitation`'s `url`, `sampling`'s `tools`) the upstream is told, and
  it is the upstream's to heed.
- *The gateway seals the state.* An upstream sees one client, the gateway, so it
  cannot tell whose state it is given back. The gateway can, and it says so in
  the state: the text a client gets is the upstream's own after a MAC over it,
  the calling peer and the tool's name (`src/routes/sealed-text.ts`). A call
  whose `requestState` carries no such seal, or another peer's, or another
  tool's, is refused with `-32602` before any backend is asked, and the upstream
  gets its own text back. The arguments are not in the seal, nor is a time: what
  a state is good for, and how long, is the upstream's to say, as it is of a
  client that calls it with no gateway between.
- *TrustStore holds the seal's key.* It makes the key itself, from the
  platform's random bytes, the first time one is asked for, keeps it in its own
  storage, and does the sealing and the check, so the key is never read out of
  it (`src/storage/seal-key.ts`). It is given a digest of what is sealed, not
  the state. An operator sets nothing. A gateway whose store is lost refuses the
  states it gave before, and its clients call again from the start.
- *A call that brings answers goes only to a tool that can have asked.* Any
  other tool's is refused with `-32602`: the answers would be dropped, and the
  call would run as if there had been none. `bead_create` never asks (threat
  model §13.12), so such a call of it is refused before a bead is made.
- *A capability a tool needs and the client did not declare is said to the
  client.* The upstream refuses the call with MCP's
  `MissingRequiredClientCapabilityError`, and the gateway passes it on, with the
  capabilities it names and HTTP 400, as MCP has it. When the capability is one
  the gateway does not carry, or the client's revision has no such error, the
  client could do nothing with it, so it is told that instead, as `-32603`.
- *`auto` does not read such a refusal as a server of the old revision.* The mode
  fell back to 2025-11-25 at any refused call. A server that answers with this
  error, as 2026-07-28 defines it, speaks 2026-07-28, and so does one that asked
  for the input a call brings, so neither falls back. What a refusal means goes by
  the revision its request was written for, so a call refused while another moves
  the backend to 2025-11-25 is made once more too, where it was given up.

Each call is a call of its own (threat model §13.12): a lease admits it, its
nonce is new, and its answer is receipted as any is. The gateway keeps nothing
between the two.

### Alternatives considered

- *Pass the state on as the upstream wrote it.* A peer that came by another's
  state could go on with the other's call, and neither the upstream nor the
  gateway could tell.
- *Keep the states and give the client a name for each.* The store would hold
  every state until its client came back, which it may never do, so it would need
  a bound and a sweep. A seal needs neither.
- *Tell the upstream who calls*, so that it can bind the state itself. The proxy
  tells an upstream nothing of its peers today, and an upstream that did not use
  the name would bind nothing.
- *A key from the environment*, as the disclosure cursors' is. The feature would
  be off until an operator set one, and nobody but the store has a use for it.

### Not done

A server of the legacy revision asks inside the event stream of a call it has not
answered. The proxy answers its `roots/list` from what the client gave, and
refuses the other two, as before: to carry one to a client of 2026-07-28 it would
have to hold that call open between the client's two.

### Tests

`test/routes/input-requests.test.ts` runs the whole of it through the edge with
an upstream that asks: the requests and the state reach the client, its answers
and the upstream's own state reach the tool, and another peer's state, another
tool's and a changed one reach nobody. It holds what is declared to an upstream
for each kind of client, each refusal, and the calls that bring answers to a tool
that asked nothing. `test/backends.test.ts` holds the table of capabilities to
MCP's schema, and each result that asks to its definition.
`test/manifest/mcp-proxy-dynamic.test.ts` holds `auto`.
`test/storage/seal-key.test.ts` holds the key: one for the store, kept when it
starts again. `gen/test/emit-workerd-code.test.mjs` asks the built gateway, which
is stopped and started again between the client's two calls.

## Amendment 2026-12-31 — how the proxy holds a session (`cloister-ca2582`)

The proxy holds one session with an upstream that asks for one
(`requiresSession`), for every peer's calls, and makes a request the upstream
refuses in it once more in another, since the upstream may have let go of the
first. Three things about that change:

- **The one held stays in use until another is open.** It was dropped as soon as
  a request was refused in it, so every other call waited for the next
  handshake, and had none where that failed. Now the refused request alone waits
  for it. One refused in a session that another has replaced meanwhile is made
  again in that one, where it had a third opened.
- **An upstream that gives no session id is greeted once.** It was greeted before
  each request, for want of an id to hold.
- **What an upstream asks inside an answer is answered in the session it asks
  in**: the one the request was sent in, whatever has replaced it, and for what
  it asks inside its answer to `initialize`, the one that answer opens. It was
  answered in the session held at that moment.

Which peer a session is opened for, and so whose budget it spends where the
vault asks the upstream, is ADR-0092's to say.
`test/manifest/mcp-proxy-dynamic.test.ts` holds each of the three.
