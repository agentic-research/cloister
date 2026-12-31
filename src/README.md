# `src/`: the gateway's Worker

The Worker this repository's `cloister-router` runs. It serves MCP over
Streamable HTTP at `/mcp`, gives each request to one of the routes its
declaration names, and each tool call to one of the `/mcp` route's backends.
The same code runs on workerd and on Cloudflare Workers
([ADR-0090](../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).

## What is here

| File | Holds |
|---|---|
| `index.ts` | The entry on workerd, which the image builds |
| `cloudflare.ts` | The entry on Cloudflare Workers, which `wrangler.toml` names and the worker tests run |
| `gateway.ts` | The handler both entries return (`gatewayHandler`), and how the workerd one reads its declaration (`renderedDeclaration`) |
| `durable-objects.ts` | The Durable Object classes both entries export |
| `router.ts` | The `Router` and the `EdgeRoute` interface: which route answers a request |
| `backends.ts` | The `ToolBackend` interface, and MCP's results and errors as the gateway writes them |
| `mcp-client.ts` | The one MCP client: what the gateway sends an upstream server, and how it reads the answer |
| `mcp-error-codes.ts` | The error codes MCP's schema fixes, read from the schema |
| `beads.ts` | `BeadStore`, the Durable Object that holds one repository's beads and answers the bead tools |
| `blob-store.ts` | `BlobStore`, the Durable Object of content named by its digest ([ADR-0003](../docs/adr/0003-content-addressed-bead-store.md)) |
| `trust-store.ts` | `TrustStore`, the one Durable Object of the cluster's trust state: lease counters, attestations, nonces, the registry's tags ([ADR-0012](../docs/adr/0012-truststore-vs-beadstore.md)) |
| `vault-store.ts` | `CredentialVault`, the Durable Object that holds each credential and makes the requests it is for ([ADR-0013](../docs/adr/0013-slice-grant-enforcement.md), [ADR-0082](../docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md)) |
| `core-env.ts` | What core reads from its environment, `CoreEnv` ([ADR-0081](../docs/adr/0081-cloister-is-a-core-drivers-and-features.md)) |
| `types.ts` | `Env`, which adds the platform's bindings to `CoreEnv`, and the message types of JSON-RPC and MCP |
| `node-util.d.ts`, `wasm.d.ts` | The types of two imports the platform or the build resolves |
| `routes/` | What the gateway serves, a file for each surface, and the lease check ([README](routes/README.md)) |
| `manifest/` | The declaration as code reads it: its reader, its checks, its routes and its backends ([README](manifest/README.md)) |
| `storage/` | The tables of the Durable Objects, one file each ([README](storage/README.md)) |
| `wire/` | The formats the gateway reads and writes: capnp messages, certificates, leases, receipts, header fields ([README](wire/README.md)) |
| `tool-schemas/` | The input schema of each tool the gateway's own code serves, and the reading of a call's arguments by it |
| `obs/` | The structured log every part of the gateway writes (`logEvent`) |
| `memoize/` | `glob-closure/v1`, the rule a memoized step's inputs are listed by. Nothing in the gateway calls it yet |
| `harness-shim/` | A program of its own, not a part of the Worker: it signs a lease for a client that signs none ([README](harness-shim/README.md)) |
| `generated/` | What the schemas and `cluster.toml` render, committed and never edited by hand |
| `Taskfile.yml` | The tasks that run the Worker and its tests |
| [`CLAUDE.md`](CLAUDE.md) | What a change to this code needs to know: Claude Code loads it once a session works here |

## How a request is answered

```mermaid
flowchart TB
    REQ["a request"]
    R["Router (router.ts)<br/>the declaration's routes, in order"]
    M["McpEdgeRoute<br/>/mcp"]
    H["HealthRoute<br/>/health"]
    I["NotmeIdentityRoute<br/>/identity/*"]
    W["the other routes<br/>routes/"]
    B["DurableObjectToolBackend<br/>the gateway's own bead tools"]
    L["McpProxyToolBackend<br/>an MCP server the gateway reaches"]
    O["the other backends<br/>manifest/backends/"]

    REQ --> R
    R -->|"the first whose claims match"| M
    R --> H
    R --> I
    R --> W
    M -->|"the one that handles the tool"| B
    M --> L
    M --> O
```

The Router knows no protocol
([ADR-0002](../docs/adr/0002-edge-router-protocol-agnostic-backends.md)): it
gives a request to the first route whose claims match, and the MCP edge, one
route among them, gives a tool call to the backend that lists the tool.

## Where to make changes

| Goal | File(s) |
|---|---|
| Add a route | A kind in `manifest/cluster.capnp`, each binding it names typed in `manifest/types.ts`, what it answers in `manifest/route-claims.ts`, its class in `routes/<name>.ts`, and its branch in `manifest/runtime.ts` |
| Add a kind of MCP backend | A kind in `manifest/cluster.capnp`, each binding it names typed in `manifest/types.ts`, its class in `manifest/backends/<kind>.ts`, and its branch in `manifest/runtime.ts` |
| Add a tool to a backend | Declare it in `cluster.toml`, with its input schema registered in `src/tool-schemas/` when the gateway's code serves it, or as its `inputSchemaJson` when an upstream does. `task cluster:toml cluster:ts` writes `gateway/gateway.json` and `src/generated/cluster.ts` |
| Change the capnp wire format | `wire/cloister.capnp`, its codec in `src/wire/`, and the fixtures, which `task wire:fixtures` writes (`task lint` fails until you do) |
| Add a Durable Object | Its class in a file beside `beads.ts`, exported from `durable-objects.ts` and declared in both `wrangler.toml` and `config.capnp` |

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
keeps work a route starts running after it answers, or though its client leaves.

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
