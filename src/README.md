# `src/` — cloister worker source

This is the **cloister-router bundle** (per [ADR-0010](../docs/adr/0010-vault-and-bundle-clusters.md)
terminology) — a workerd Worker that fronts the public face
(MCP/JSON-RPC over HTTP/SSE), routes requests to backends declared in
the typed manifest, and exposes Interlace identity surfaces.

## Layout

```
src/
├── index.ts             # composition root — instantiate(manifest) → router
├── router.ts            # Router + EdgeRoute interface (outer-layer dispatch)
├── backends.ts          # ToolBackend interface (MCP-layer dispatch)
├── beads.ts             # BeadStore Durable Object (per-repo bead state) — DEPRECATED per cloister-c8b907; rsry/bd is forward direction
├── blob-store.ts        # BlobStore Durable Object (content-addressed bytes, ADR-0003)
├── trust-store.ts       # TrustStore Durable Object (lease counters + receipts + CA bundles, ADR-0012)
├── vault-store.ts       # CredentialVault Durable Object (ADR-0013 + ADR-0014)
├── types.ts             # Env shape (workerd bindings)
│
├── routes/              # EdgeRoute implementations
│   ├── health.ts                  # GET /health
│   ├── mcp.ts                     # GET|POST /mcp (SSE + JSON-RPC)
│   ├── notme-identity.ts          # /identity/* → notme service binding
│   ├── well-known.ts              # GET /.well-known/interlace/index.json
│   ├── well-known-identity.ts     # GET /.well-known/cloister/identity
│   ├── well-known-mcp-registry.ts # GET /.well-known/cloister/mcp-registry (ADR-0016)
│   ├── lease-middleware.ts        # Interlace lease verification (ADR-0007); gates /mcp + disclosure
│   ├── web-page.ts                # which web pages the operator names (ALLOWED_ORIGINS; ADR-0015)
│   ├── gateway-names.ts           # which hosts the gateway answers to (ALLOWED_HOSTS; ADR-0002)
│   ├── bead-create-orchestrator.ts# Cross-DO bead_create handoff (ADR-0012 / §13.4)
│   ├── attested-call.ts           # the record of a call the /mcp route attests (ADR-0012)
│   ├── disclosure.ts              # GET /interlace/peers/{fp} (peer attestation chain)
│   ├── ca-bundle.ts               # GET /interlace/ca-bundle/[epoch] (RECEIPTS.md §2.3)
│   ├── receipt-emitter.ts         # Interlace-Receipt header construction (RECEIPTS.md)
│   ├── oci-registry.ts            # OCI Distribution Spec Phase 1+2 (cloister-3a3b0d)
│   └── roots-state.ts             # MCP roots-state helpers
│
├── manifest/            # the gateway's declaration → runtime EdgeRoute table
│   ├── declaration.ts       # readGatewayDeclaration: the one reader of gateway/gateway.json (ADR-0090)
│   ├── check.ts             # checkGateway: the checks every declaration passes
│   ├── types.ts             # hand-mirrored Cloister.Gateway TS types
│   ├── cluster-types.ts     # hand-mirrored Cluster.* TS types
│   ├── runtime.ts           # instantiate(manifest): EdgeRoute[]
│   ├── spec.ts              # inputSchemaJson → parsed JSON Schema
│   └── backends/            # ToolBackend factories per kind
│       ├── durable-object.ts
│       ├── mcp-proxy.ts         # formerly httpForward (ADR-0015 Phase 1 rename)
│       ├── service-binding.ts
│       ├── uds-forward.ts       # placeholder, not wired
│       └── leyline-net.ts       # IPC to cloister-companion
│
├── wire/                # hand-rolled capnp codec (ADR-0005)
│   ├── codec.ts             # WireBuilder / WireReader
│   ├── manifest.ts          # encode/decode Manifest (kept for schema parity)
│   ├── tool-call.ts         # encode/decode ToolCall (used by leyline-net.ts)
│   ├── tool-result.ts       # encode/decode ToolResult
│   └── receipts.ts          # Interlace 0.2.0 receipt envelope codec
│
├── storage/             # SQLite-backed helpers used by the DOs (peer-lease-counters,
│                        # actor-ca-bundle, peer-attestations, bundle-canonical,
│                        # disclosure-cursor, seen-nonces, registry-tags, pending-attestations,
│                        # ca-bundle-cache, notme-bundle-fetcher, typed-cid, canonical, workerd)
│
└── generated/           # generated and committed; among them:
    ├── cloister.zod.ts      # zod schemas from manifest/cloister.capnp (task cloister:zod)
    └── tool-schemas.ts      # each tool's JSON Schema from src/tool-schemas/ (task tool-schemas)
```

## Two-layer dispatch

```mermaid
flowchart TB
    REQ["incoming Request"]
    R["Router (router.ts)<br/>ordered EdgeRoute table"]
    H["HealthRoute<br/>routes/health.ts"]
    I["NotmeIdentityRoute<br/>routes/notme-identity.ts"]
    M["McpEdgeRoute<br/>routes/mcp.ts"]
    W["WellKnownInterlaceRoute<br/>routes/well-known.ts"]

    B["DurableObjectToolBackend<br/>bead_*"]
    L["McpProxyToolBackend<br/>lsp_*, mache_*, reparse|enrich|status"]
    LN["LeylineNetToolBackend<br/>(via cloister-companion)"]

    REQ --> R
    R -->|first match wins| H
    R --> I
    R --> M
    R --> W
    M -->|"handles(name)"| B
    M --> L
    M --> LN
```

The outer layer ([ADR-0002 EdgeRoute](../docs/adr/0002-edge-router-protocol-agnostic-backends.md))
dispatches HTTP requests to `EdgeRoute`s. The MCP edge route, in turn,
dispatches MCP tool calls to `ToolBackend`s.

## Where to make changes

| Goal | File(s) |
|---|---|
| Add a new public path | `routes/<name>.ts` + manifest schema entry + `manifest/runtime.ts` branch |
| Add a new MCP backend kind | `manifest/backends/<kind>.ts` + manifest schema field + `manifest/types.ts` mirror + `manifest/runtime.ts` branch |
| Add a new MCP tool to an existing backend | declare it in `cluster.toml`, with its input schema registered in `src/tool-schemas/` when the gateway's code serves it, or as its `inputSchemaJson` when an upstream does; `task cluster:toml cluster:ts` writes `gateway/gateway.json` and `src/generated/cluster.ts` |
| Touch the wire format | `src/wire/<file>.ts` + `wire/cloister.capnp` schema + regenerate fixtures via `task wire:fixtures` (`task lint` fails until you do) |
| Add a Durable Object | new file alongside `beads.ts`, register in `wrangler.toml` + `config.capnp` (must travel together) |

## Worker entry

The Worker has two entries, one per platform, and one handler
(`gatewayHandler`, `src/gateway.ts`). It reads the gateway's declaration
with `readGatewayDeclaration`, hands the result to `instantiate()`, and
returns the `default { fetch(...) }` Worker handler
([ADR-0090](../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)):

```ts
const router = new Router(instantiate(readGatewayDeclaration(declaration, toolSchemas)));
return {
  fetch(request, env, ctx): Promise<Response> {
    return router.handle(request, env, ctx);
  },
};
```

The router hands each route the request and its environment, and an object
that holds the request's `waitUntil` alone (`AfterAnswer`, `router.ts`), which
keeps work a route starts running after it answers.

- `src/index.ts`, the entry the image builds, is the composition root on
  workerd. The declaration is its cluster directory's: the config
  `cloister cluster generate` renders, `gateway/config.capnp`, gives it as a
  binding, and `renderedDeclaration` reads it after comparing the template
  the config was rendered from with the one the code was built from.
- `src/cloudflare.ts`, the entry `wrangler.toml` names, imports
  `gateway/gateway.json`, since a Cloudflare Worker is given no config file.

There is no per-feature flag. The route table is what the manifest says
it is.

## See also

- [`../manifest/`](../manifest/) — capnp schema for what we instantiate
- [`../gateway/`](../gateway/) — this repository's gateway declaration and workerd config, generated from `cluster.toml`
- [`../wire/`](../wire/) — capnp wire schemas (production + test fixtures)
- [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) — runtime model, sequence diagrams
- [`../CLAUDE.md`](../CLAUDE.md) — conventions, gotchas, when-to-write-an-ADR rules
