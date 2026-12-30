# `src/manifest/` — manifest runtime (TS side)

The TypeScript runtime that reads the gateway's declaration
(`gateway/gateway.json`, which `cloister cluster generate` writes from
`cluster.toml`) and instantiates a list of `EdgeRoute`s ready to plug
into the `Router`. This dir is the **TS half** of the manifest pipeline
([ADR-0090](../../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

**Do not confuse this with [`manifest/`](../../manifest/) at the repo
root.** That dir holds the *Cap'n Proto schemas* — the source of truth: a
declaration is a `Gateway` (`manifest/cloister.capnp`), made of what a
cluster declares (`manifest/cluster.capnp`). `src/manifest/` is the TS
runtime that reads one by the zod schema generated from them
(`src/generated/cloister.zod.ts`).

```mermaid
flowchart LR
    SCH["manifest/cloister.capnp,<br/>of manifest/cluster.capnp's types<br/>(schema, source of truth)"]
    ZOD["src/generated/cloister.zod.ts"]
    DECL["gateway/gateway.json<br/>(generated from cluster.toml)"]
    READ["src/manifest/declaration.ts<br/>(readGatewayDeclaration)"]
    TYP["src/manifest/types.ts<br/>(the generated types, and<br/>which fields name a binding)"]
    RT["src/manifest/runtime.ts<br/>(instantiate)"]
    IDX["src/gateway.ts<br/>(gatewayHandler: src/index.ts on workerd,<br/>src/cloudflare.ts on Cloudflare)"]

    SCH -->|schema-bridge| ZOD
    ZOD --> READ
    DECL --> READ
    ZOD -->|types| TYP
    READ -->|"typed as Gateway"| RT
    TYP --> RT
    RT --> IDX
```

## Files

| File | Responsibility |
|------|----------------|
| `types.ts` | The declaration's types, as the gateway's code reads them: the ones generated from the schemas (`src/generated/cloister.zod.ts`), and what a schema has no way to say, which fields name a binding (`BindingName`) and which it keeps for their ordinals alone. Per [ADR-0025](../../docs/adr/0025-bidi-toml-pipeline.md), amended 2026-12-30. |
| `declaration.ts` | `readGatewayDeclaration(json, toolSchemas)` — the one function a declaration goes through. Parses it with the generated `GatewaySchema`, gives each tool the input schema its code registers in `src/tool-schemas/` (a declared schema must be the same one), refuses a value for a field the schema keeps only for its ordinal, and runs `checkGateway`. The gateway runs it at start; `cloister cluster generate` runs it before it writes `gateway/gateway.json`. |
| `schema-issues.ts` | What a generated schema refuses a value for, said one way for the declaration, `cluster.toml` and the lock. |
| `check.ts` | `checkGateway(gateway)` — the checks every declaration passes: route paths and kinds, the prefix a proxy strips, backend prefixes and claims, tool names and input schemas, vault proxy services, and an interlace policy the lease check can apply (`minAlgorithm` `"ed25519"`, `requireInterlock` false). Throws a `TypeError`. |
| `route-claims.ts` | What each route answers: its kind's claims (methods, host, pathnames), where a kind of fixed paths is mounted, what a prefix leaves of a path, and which routes the ones before them answer in full. `check.ts` reads them under Node, and each route matches by them. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-24. |
| `route-paths.ts` | The paths of the two surfaces a harness uses, `/mcp` and the vault proxy's, written once for the gateway, the harness shim and the CLI. |
| `vault-proxy-services.ts` | The services a vault proxy route serves, read from the declaration, for `check.ts` and `runtime.ts`. Per [ADR-0024](../../docs/adr/0024-credential-isolation-capability.md). |
| `runtime.ts` | `instantiate(manifest)` — turns a typed `Gateway` into `EdgeRoute[]`. Three phases: `checkGateway` again (defense in depth), backend instantiation (kind→factory registry), and route instantiation, a class for each kind of route. |
| `spec.ts` | `McpToolSpec` → `McpTool` conversion. Parses `inputSchemaJson` (string in capnp) into `McpTool['inputSchema']` once at startup; throws cleanly on invalid JSON. `backendTools(backend)` reads the tools a backend declares, whatever its kind, for `check.ts` and the documents that list what the gateway serves; `DeclaredTools` holds which calls a backend with declared tools answers. |
| `backends/` | The five backend kind implementations (`durableObject`, `mcpProxy`, `serviceBinding`, `udsForward`, `leylineNet`) — see [`backends/README.md`](backends/README.md) for the per-file map and [`docs/reference/backend-kinds.md`](../../docs/reference/backend-kinds.md) for the operator-facing reference. |

## When to edit

A new manifest field, route kind, or backend kind starts in the schema, as
[`manifest/README.md`](../../manifest/README.md) says:

1. Add the field with the next free ordinal in `manifest/cluster.capnp`, and
   run `task schemas`, which writes every file generated from the schemas, the
   types among them.
2. If it names a binding, type it as one in `types.ts` (this dir).
3. Add the runtime branch in `runtime.ts` if the field is a new union
   variant or backend kind.

Then run `task lint` to type-check.

## Decisions

- **Why `types.ts` says so little** — a declaration's types are generated,
  and a schema has no way to say which fields name a binding. See
  [ADR-0025](../../docs/adr/0025-bidi-toml-pipeline.md), amended 2026-12-30.
- **Why instantiation re-validates** — `readGatewayDeclaration` checks a
  declaration where it is read, and `cloister cluster generate` runs it
  before it writes one. Re-validating here is defense in depth: if a
  manifest reaches the runtime through a path that bypassed the reader
  (e.g. tests injecting raw structs), we surface the same diagnostics as
  `TypeError` at boot rather than letting bad shape reach the network.
- **Why backends live in a sub-directory** — a file for each kind of the
  `Backend` union, and what they share. Keeping them flat in
  `src/manifest/` mixes the union-variant impls in with the type
  definitions and the runtime dispatcher; the sub-directory makes the
  kind→file mapping obvious.
