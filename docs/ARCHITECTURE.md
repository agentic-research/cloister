# Architecture

cloister is one idea: **you declare which part of a system may reach which,
and the place each part runs is made to enforce that, at a strength cloister
states.**

`cluster.toml` is the declaration. A *bundle* is a part; a *connection* (or a
*wire*) is "this bundle may reach that one"; a *placement* is where a bundle
runs in one environment. Everything else in this repository is that sentence
applied to a different place:

| Where a bundle runs | How the declared graph is held | Strength today |
|---|---|---|
| a microVM | cloister builds the node. It holds only the sockets its declared connections grant, so there is nothing else to dial | `capability` |
| Kubernetes | cloister writes the workload, NetworkPolicies that admit only its own pods and its declared callers, and one that holds its pods to the calls it declares. The policies in its manifest are held to the same callers and calls | `policy` |
| Kubernetes, a port with `expose = "edge"` | the same, and the policies in the bundle's manifest say who else reaches the port | `none` |
| Kubernetes, a port that a microVM dials | the same, and every source is admitted to the port, since nothing tells a caller through a node port from another | `none` |
| Knative | cloister writes or checks the Service, which answers outside the cluster only where its port has `expose = "edge"`, and refuses any other way in from there that its manifest holds. Nothing says which in-cluster caller may reach it | `none` |
| Cloud Run | cloister writes the Terraform of the service, its account and a grant to each declared caller, which its operator applies. It compares the plan with the declaration, and holds nothing once that is applied | `none` |
| anything else a plan describes | cloister reads the plan and compares it with the declaration. It writes nothing there | `none` |
| inside another bundle's workerd (two Workers of one host) | the edge does not leave the process. It is a service binding, written into the host's config from the declared connection. The rail that shows the config gives the target Worker no other way in is not built | `none` |
| the compose cluster (`cluster up`), a socket in a directory of its own | the directory is a volume mounted only into the bundle that binds there and the bundles wired to it. Holding the mount is the grant | `capability` |
| the compose cluster, an HTTP port | the wire is a network of its two ends alone, no container is on a shared one, and ports are published on the host's loopback | `capability` |
| the compose cluster, a shared socket directory | each bundle is handed the address of what it is wired to, and whoever else is in that directory can reach it too | `none` |

Strength says whether a bundle that is not the declared caller holds anything
to dial. It does not say what that rests on. A microVM has its own kernel; the
compose containers share the host's, so their `capability` holds only as long
as that kernel does. Kubernetes and Knative rest on the node's kernel too. A
Worker rests on the V8 isolate, inside whatever holds the process that runs
its workerd ([ADR-0089](adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4). [ADR-0070 §3](adr/0070-placements-and-channel-strength.md#3-channel-strength-is-a-property-of-the-placement-and-it-is-ordered)
(amendment of 2026-11-20) keeps the two apart.

A coding tool under `cloister run` is the same idea on your own machine: the
kernel confines it, and cloister is the only address it can reach
([Running a tool under confinement](#running-a-tool-under-confinement)).

A strength is what stops a bundle that is **not** the declared caller. It is
what cloister writes today for that placement, never what is intended:
`cloister cluster graph` prints every edge with its strength and the reason,
so "declared" is not mistaken for "enforced".

```mermaid
graph TB
    RENDERED["what your tools already render<br/>Terraform plan · manifests · wrangler config"]
    TOML["cluster.toml<br/>bundles · connections · placements"]
    GRAPH["cluster graph<br/>every edge, its strength, and why"]

    subgraph places ["one declaration, lowered per placement"]
        direction LR
        VM["microVM<br/>launch plan + socket grants"]
        K8S["Kubernetes · Knative<br/>workloads + NetworkPolicy"]
        CR["Cloud Run<br/>Terraform to apply"]
        GW["workerd gateway<br/>routes · backends · bindings"]
        COMPOSE["compose cluster"]
    end

    FINDINGS["findings<br/>evidenced · unknown · undeclared · contradicted"]

    RENDERED -->|"inspect --draft"| TOML
    RENDERED -->|"inspect (compare)"| FINDINGS
    TOML --> FINDINGS
    TOML --> GRAPH
    TOML -->|"runtime plan"| VM
    TOML -->|"cluster lower · cluster k8s"| K8S
    TOML -->|"cluster lower"| CR
    TOML -->|"cluster generate"| GW
    TOML -->|"cluster generate"| COMPOSE
    TOOL["a coding tool under<br/>cloister run"] -->|"the only address it can reach"| GW
```

The gateway is not a second product. It is a bundle placed like the others,
whose image runs workerd, plus the front door: its public face is MCP over
Streamable HTTP, and the same
TypeScript bundle runs under the `workerd` binary locally and on Cloudflare
Workers in production.

### Where it is not yet one thing

Stated here because a reader would otherwise find them one at a time
([ADR-0075](adr/0075-one-graph.md) §4):

- **An edge under compose is held unless a socket directory is shared.** A
  socket in a directory another bundle binds in is not held. An edge over a
  port is, by a network of its two ends, this repository's own three among
  them; one that leaves a workerd is the next item's. Each that is held
  declares `minStrength = "capability"`, so `cluster generate` refuses a change
  that weakens it. A program that serves on loopback alone, as mache does, says so
  on its port, and compose presents the port with a relay
  ([ADR-0091](adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)).
  A caller that relays (the companion) extends its reach to whoever can
  reach it. `cluster graph` says which, and `task smoke:compose-hold` and
  `task smoke:compose-serves` try it against running containers.
- **An edge inside one workerd is held by its binding, in the config
  `cloister cluster generate` renders.** A connection between two bundles of
  one host is lowered to a service binding. To a Worker the gateway's host
  runs for another bundle it reads `capability`: the config the cluster
  directory renders for that host names the Worker only where a declared
  connection is bound, no socket serves it (`lint:bundle-isolation` Inv 19),
  every placement of the host serves that config, and the host starts
  workerd with nothing that opens another way in. To the host's own Worker
  it reads `none`, because the host's sockets serve it. Nothing renders any
  other host's config, so an edge inside one reads `none`
  ([ADR-0089](adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md) §4).
  An edge from a Worker to another process is its host's edge, with the
  strength the two placements give it. Out of a host whose config nothing
  renders it reads `none`, because no rail reads what the host's other
  Workers reach.
- **An edge across two placements has no address.** A Kubernetes bundle
  calling a microVM one needs a broker that does not exist yet; every emitter
  refuses such an edge by name.
- **A secret does not reach a microVM by an env row.** The path into a guest
  is the vault.
- **A bundle that declares no way out of the cluster still has one on some
  placements.** One that calls hosts outside says `outside = "any"`. Any other
  has no way out in a microVM, nor under compose unless its port is published
  on the host. On Kubernetes and Knative a NetworkPolicy refuses its pods every
  host outside, but at port 53, where names are looked up. On Cloud Run nothing
  holds it in yet
  ([ADR-0078](adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §10). `cluster graph` says which it is for each bundle.
- **What a pod keeps and reaches is read only of the pods a manifest shows.** A
  bundle whose program needs root says `needsRoot = true`, and any other keeps
  none of root's rights, under compose and on Kubernetes, where `cluster k8s`
  refuses a manifest that asks for more. It also refuses one that leaves a pod a
  token for the cluster's API server, where the bundle declares no connection to
  that server, and one that lets the bundle's program change there what holds
  it. A pod that something else makes in the bundle's namespace is refused what
  is its node's by the cluster. It may keep the rights its runtime gives and its
  account's token, and have its node mount a share for it. In a Knative bundle's
  namespace nothing holds it yet, so that bundle's own program is given no right
  to make one
  ([ADR-0078](adr/0078-needs-are-declared-once-every-placement-provides-them.md)
  §11, §12, §14, §15).

This document covers the system as it is implemented today. The decisions
behind it are in the ADRs. Every one, with its **current** design status, is
in the generated [ADR index](adr/INDEX.md); it is derived from each ADR's
frontmatter and never restated here. Start with **0070 → 0074 → 0075** for
the declaration and what holds it, and **0001 → 0002 → 0007 → 0011** for the
gateway.

If you want to *run* cloister, start at
[../GETTING-STARTED.md](../GETTING-STARTED.md). For the reason behind a
decision, follow the linked ADR: the ADRs are the source of truth for why.

## Terms used here

| Term | Meaning |
| --- | --- |
| bundle | one deployable unit: a Worker or a container, with the bindings it is allowed |
| connection | a declared edge: this bundle may call that one |
| placement | where a bundle runs in one environment (for example Kubernetes in `prod`) |
| lease | a short-lived certificate a caller presents with each request; cloister verifies it and counts the call |
| attestation | a signed record that a caller wrote something, kept so the history can be audited later |
| receipt | a signed header on a response, so a caller can prove what cloister answered |
| Interlace | the identity and trust protocol the leases, attestations and receipts follow (ADR-0007) |
| bead | a tracked work item. `cloister-1a2b3c` is a bead id; they are cited here so the history of a decision can be found |
| ley-line-open (LLO), mache, rosary, notme | sibling projects: code intelligence and signing, a code graph, the bead tracker, and the identity service |

## Contents

- [Terms used here](#terms-used-here)
- [Where it is not yet one thing](#where-it-is-not-yet-one-thing)
- [Runtime model](#runtime-model)
- [From cluster.toml to a running gateway](#from-clustertoml-to-a-running-gateway)
- [Request routing — two layers](#request-routing--two-layers)
- [Sequence diagrams](#sequence-diagrams)
- [Transports](#transports)
- [Component map](#component-map)
- [Describing and checking a system](#describing-and-checking-a-system)
- [Bead store per repo](#bead-store-per-repo)
- [Content-addressing — two hash algorithms](#content-addressing--two-hash-algorithms)
- [Bindings](#bindings)
- [Packaging (melange + apko)](#packaging-melange--apko)
- [Lease verification](#lease-verification-adr-0007--adr-0053)
- [Running a tool under confinement](#running-a-tool-under-confinement)
- [Security surface](#security-surface)
- [Adversarial review rotation](#adversarial-review-rotation-adr-0020)
- [Where the code lives, and what gates it](#where-the-code-lives-and-what-gates-it)
- [Where to next](#where-to-next)

## Runtime model

```mermaid
graph TB
    subgraph local ["workerd (the image, or task serve:local: serves gateway/config.capnp)"]
        direction TB
        W["Worker<br/>src/index.ts"]
        subgraph dos ["Durable Objects (SQLite on disk — the gateway's state, /data)"]
            direction LR
            BEAD["BeadStore<br/>per-repo<br/>(ADR-0003)"]
            TRUST["TrustStore<br/>singleton<br/>(ADR-0012)"]
            BLOB["BlobStore<br/>singleton<br/>(ADR-0003)"]
            VAULT["CredentialVault<br/>one per bundle<br/>(ADR-0021)"]
        end
        W --- dos
    end

    subgraph cf ["Cloudflare (wrangler deploy)"]
        direction TB
        CW["Worker<br/>src/cloudflare.ts"]
        subgraph cdos ["Durable Objects (CF-managed SQLite)"]
            direction LR
            CBEAD["BeadStore"]
            CTRUST["TrustStore"]
            CBLOB["BlobStore"]
            CVAULT["CredentialVault"]
        end
        CW --- cdos
    end

    Dev["Developer / Claude Code"] -->|workerd :8787| local
    Prod["Production client"] -->|CF edge| cf
```

The code is identical. Storage differs: local disk vs Cloudflare-managed
Durable Object SQLite. Both use the same DO SQL API (`ctx.storage.sql`).

Each class's tier is ADR-0011's three-criterion test applied to it:

| DO | Keyed by | Tier | Holds |
|---|---|---|---|
| **`TrustStore`** | `idFromName("cluster")`: one per cluster | hypervisor | Lease counters, the nonce ledger, the attestations, landed and pending, the keys the gateway has signed receipts with, the registry's tags and which repository holds which blob, and the key that seals what a client brings back ([ADR-0012](adr/0012-truststore-vs-beadstore.md); [`src/storage/`](../src/storage/README.md) lists its tables) |
| **`BlobStore`** | `idFromName("cluster")`: one per cluster | hypervisor | Content-addressed bytes, each blob under its digest, and what has arrived of each upload to the registry until it is one |
| **`CredentialVault`** | `idFromName(bundleIdName)`: one per bundle ([ADR-0021](adr/0021-per-bundle-vault-instances.md)), named by a `vaultProxy` route's `bundleIdName` | hypervisor | Credentials stored for one caller, sealed under the KEK. Nothing in the gateway stores one yet: a service's credential is the binding it names ([ADR-0058](adr/0058-vault-credential-source.md)), which the vault reads at each call. One bundle's credentials are a different object from another's. Every instance uses the same KEK unless `VAULT_KEK_TENANT_SCOPED=1`, which derives one per instance |
| **`BeadStore`** | `idFromName(repo)`: one per repo | cluster | Bead state, partitioned by repo. ADR-0012 moved it out of the hypervisor tier |

`BeadStore` is the negative example: keying by repo is what makes it
cluster-tier. A hypervisor-tier *bundle* (a unit of deployment, listed in
[`docs/reference/bundle-topology.md`](reference/bundle-topology.md), which is
generated from `cluster.toml`) and a hypervisor-tier *DO* (a class inside the
gateway) are different things, and the ADR-0011 test is applied to each.

## From cluster.toml to a running gateway

Nothing in `src/index.ts` names a route or a backend. They are declared, and
the gateway's directory, `gateway/`, is generated from the cluster's
([ADR-0090](adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)):
its declaration (`gateway.json`) and the workerd config its image serves
(`config.capnp`), which gives the Worker the declaration as a binding.

```mermaid
graph TB
    TOML["cluster.toml<br/>(the operator's file)"]
    INPUTS["[inputs.*]<br/>each tool's server.json,<br/>pinned by ref + version"]
    LOCK["cluster.lock.toml<br/>content digests +<br/>generated backends"]
    MATCH["capability matchmaker<br/>provides / requires (ADR-0027)<br/>unsatisfied or ambiguous fails the build"]
    GEN["cloister cluster generate<br/>(task cluster:toml)"]
    GENTS["gen/cluster-ts.mjs<br/>(task cluster:ts)"]

    CTS["src/generated/cluster.ts<br/>read by this repository's rails and tests"]
    GJSON["gateway/gateway.json<br/>routes + backends (ADR-0090)"]
    GCFG["gateway/config.capnp<br/>the workerd config the image serves,<br/>given at /etc/cloister"]
    COMPOSE["cluster.compose.yaml"]
    READ["readGatewayDeclaration<br/>src/manifest/declaration.ts"]
    RT["manifest/runtime.ts<br/>instantiate()"]
    WORKER["the Worker<br/>src/index.ts on workerd,<br/>src/cloudflare.ts on Cloudflare"]

    INPUTS --> TOML
    TOML -->|"cloister cluster resolve"| LOCK
    TOML --> GEN
    TOML --> GENTS
    LOCK --> GEN
    GEN --> MATCH
    GENTS --> CTS
    GEN -->|"read by the gateway's reader before it is written"| GJSON
    GEN --> GCFG
    GEN --> COMPOSE
    GJSON -->|"embedded as the CLOISTER_GATEWAY binding"| GCFG
    GCFG -->|"workerd: read at start"| READ
    GJSON -->|"Cloudflare: imported by src/cloudflare.ts"| READ
    READ --> RT
    RT --> WORKER
```

- **`cluster.toml` is the only file edited by hand.** `gateway/gateway.json`,
  `gateway/config.capnp`, `cluster.compose.yaml` and `src/generated/*` are
  committed and generated.
  `cloister cluster generate` writes what any cluster directory runs from, and
  a script in `gen/` writes a file only this repository reads (ADR-0087).
  `cluster:toml:check-drift` and `cluster:ts:check-drift` fail `task lint`
  when one does not match `cluster.toml`, and `recipes:check` does the same
  for each recipe's files.
- **The gateway checks its declaration once, where it is read.**
  `readGatewayDeclaration` parses `gateway/gateway.json` with the zod schema
  generated from `manifest/cloister.capnp`, gives each tool the input schema
  its code registers in `src/tool-schemas/`, and runs `checkGateway`
  (`src/manifest/check.ts`). `cloister cluster generate` runs the same
  function before it writes the file, so a declaration the gateway would
  refuse is refused where it is made.
- **What starts a gateway asks first whether its files are current.** An edit to
  `cluster.toml` reaches `gateway/` when `cloister cluster generate` runs. So
  `cloister cluster up`, `cloister run`, `cloister dev serve` and this
  repository's own launchers render the files a gateway would serve, compare
  them with the ones that are there (`cli/lib/cluster/generate.mjs`), and start
  nothing when they differ (ADR-0090 §4).
- **The image is code; the cluster directory is configuration.** The image
  carries the Worker's code and no config. `gateway/config.capnp` imports the
  code from the image (`code.capnp`), and records the digest of the template
  it was rendered from, `config.capnp` at the repository root; the code records
  the template it was built from. The workerd entry, `renderedDeclaration`
  (`src/gateway.ts`), compares the two when it starts and refuses a config the
  image's code does not fit, or one `cloister cluster generate` did not render.
- **The schema is `manifest/cluster.capnp`.** It is projected to a strict zod
  schema, Go types, and the published JSON Schema for `cluster.toml`. The
  parser refuses a key the schema does not define.
- **Tools arrive as inputs.** An `[inputs.<name>]` row pins a tool's
  `server.json`; its tools become generated backends on `/mcp`. Adding a tool
  family is a row in `cluster.toml`, not a TypeScript file.
- **Two launch configs are kept in step by a rail.** `config.capnp` (workerd,
  the template `gateway/config.capnp` is rendered from) and `wrangler.toml`
  (Cloudflare) each declare the bindings; see [Bindings](#bindings).

## Request routing — two layers

ADR-0002 introduces two small interfaces. The outer layer dispatches HTTP
requests to `EdgeRoute`s. The MCP edge route, in turn, dispatches tool
calls to `ToolBackend`s. Both tables are built from the manifest.

```mermaid
graph TB
    REQ["incoming Request"]
    R["Router (ordered table, first match wins)"]

    H["/health"]
    WK["/.well-known/*<br/>interlace index · identity bridge · MCP registry"]
    IL["/interlace/*<br/>peer disclosure · CA bundle"]
    OCI["/v2<br/>OCI registry"]
    VP["/vault/proxy<br/>credential injection"]
    ID["/identity/*<br/>relayed to notme"]
    M["McpEdgeRoute<br/>POST /mcp"]

    DO["DurableObjectToolBackend<br/>bead_* → BEAD_STORE"]
    MP["McpProxyToolBackend<br/>lsp_* · mache_* · rsry_* · …<br/>→ an upstream MCP server"]
    SB["ServiceBindingToolBackend<br/>→ a Worker in the same process"]
    UDS["UdsForwardToolBackend<br/>→ companion → a unix socket"]
    LN["LeylineNetToolBackend<br/>→ companion → signed AEAD wire"]

    REQ --> R
    R --> H
    R --> WK
    R --> IL
    R --> OCI
    R --> VP
    R --> ID
    R --> M
    M -->|"handles(name)"| DO
    M --> MP
    M --> SB
    M --> UDS
    M --> LN
```

A backend is of one of the kinds
[`reference/backend-kinds.md`](reference/backend-kinds.md) lists, with when to
use each. The bead store's is a `durableObject` backend, and each tool family an
input brings over HTTP is an `mcpProxy` one. Where an MCP server asks for a
token, the vault makes its backend's requests
([ADR-0092](adr/0092-a-backends-credential-is-the-vaults.md)).

### EdgeRoute — HTTP/SSE multiplexing

Each `EdgeRoute` answers `match(request)` and `handle(request, env,
afterAnswer)`. The router reads which host a request is for first. One for a
tenant's own host goes to that tenant, whatever its path, and one for a host
that is none of the gateway's names gets the gateway's one 404. It tries the
routes with every other request in order, and the first match wins. When
none takes a request, the Router answers it: 405, with `Allow` naming the
methods, at a path the routes serve by others, and at any other path the
gateway's one 404, the same as a refused disclosure's. A route that relays
a request whole, to a tenant, to notme or to an `httpProxy`'s upstream,
sends it to that peer alone, with the client's path beneath the peer's URL.
It hands on no field of either connection, and answers 502 when the peer
gives no answer
([ADR-0002](adr/0002-edge-router-protocol-agnostic-backends.md), amended
four times 2026-12-25 and twice 2026-12-26). Routes never see one another and
never call back into the Router. `afterAnswer` holds the request's
`waitUntil` alone, which keeps work a route starts running after it answers,
or though its client leaves (`AfterAnswer`, `src/router.ts`); a route reads no
identity from it, and derives the caller's from the lease.

### ToolBackend — MCP tool dispatch

`McpEdgeRoute` aggregates a list of `ToolBackend`s. For `tools/list` it
returns the *union* of every backend's `tools()`: each tool whole on the
sessionless revision, and its name, description and input schema on
2025-11-25 ([ADR-0006](adr/0006-derived-tool-schemas.md), amended
2026-12-23). For `tools/call` it finds
the backend whose `handles(name)` returns true and delegates
`invoke(name, args, env, context)`, whose context is who calls and what their
client says of input. On the sessionless revision a tool of an `mcpProxy`
backend may answer with a request for its client's input, and the client calls
it again with the answer ([ADR-0015](adr/0015-mcp-spec-alignment.md), amended
2026-12-26).

At most one backend handles a name: the declaration's check refuses two
backends of a route that can list one name, from what each declares,
whatever their prefixes ([ADR-0006](adr/0006-derived-tool-schemas.md),
amended 2026-12-23). The route also throws at construction if two backends
list the same tool name.

## Sequence diagrams

### bead_create — local DO

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant R as Router
    participant ME as McpEdgeRoute
    participant BB as DurableObjectToolBackend
    participant DO as BeadStore DO

    C->>R: POST /mcp tools/call bead_create
    R->>ME: match → /mcp
    ME->>BB: handles("bead_create") → true
    BB->>DO: tools/call bead_create, to the object args.repo names
    DO-->>BB: CallToolResult, its value one text
    BB-->>ME: the result, whole
    ME-->>C: {content:[{type:"text", text:"..."}]}
```

That is the path when the lease gate is off. The store answers MCP's
`tools/call` as an MCP server does, and the backend reads its answer as every
upstream's is read (`upstreamToolCall`, `src/mcp-client.ts`; ADR-0015, amended
2026-12-22 and 2026-12-23). When the gate
enforces, `bead_create` alone is intercepted and run by
`routes/bead-create-orchestrator.ts`, which writes the canonical bytes to
BlobStore, creates the bead, and records an attestation in TrustStore against
the certificate that authorized the call (ADR-0012). The store's other tools
stay inside the one Durable Object.

A call of one of those that writes, or of a tool of rosary's that writes a
bead, is recorded around the call by `routes/attested-call.ts`: what was asked
before the tool is, and what was answered before the client is (ADR-0012,
amended 2026-12-27). The `/mcp` route names the tools, in
`[[routes.mcp.attests]]`.

### lsp_hover — MCP proxy to ley-line-open

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant ME as McpEdgeRoute
    participant LB as McpProxyToolBackend
    participant LLO as ley-line-open daemon

    C->>ME: POST /mcp tools/call lsp_hover {file,line,col}
    ME->>LB: handles("lsp_hover") → true
    LB->>LLO: POST via env.LSP_MCP, or env.LLO_MCP_URL — tools/call lsp_hover
    LLO-->>LB: {content:[{type:"text", text:"<json>"}]}
    LB-->>ME: parsed JSON (or raw text fallback)
    ME-->>C: re-wrapped as MCP content
```

### Generic leylineNet via cloister-companion (ADR-0005)

> **Not in use today.** The diagram uses `rsry_status` as its example, but
> the current manifest reaches the `rsry_*` tools another way: an `mcpProxy`
> backend over the `ROSARY_BUNDLE` service binding (`cloister-c2bd47`). The
> `leylineNet` kind is kept for a tool that must be reached across hosts
> over an encrypted, signed wire. No backend of this repository's cluster goes
> through a companion, so the cluster declares none
> ([how one is declared](tenants/notme-proxy-mcp.md)).

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant ME as McpEdgeRoute
    participant LN as LeylineNetToolBackend
    participant CO as cloister-companion (Rust sidecar, same host)
    participant BE as upstream (rsry / mache / etc.)

    C->>ME: POST /mcp tools/call rsry_status {}
    ME->>LN: handles("rsry_status") → true (prefix "rsry_")
    Note over LN: encode capnp ToolCall { upstreamId, toolName, argumentsJson }
    LN->>CO: POST to the companion the backend names — body = capnp bytes (loopback HTTP, no AEAD)
    Note over CO,BE: full leyline-net wire (signed Manifest + AEAD + handshake)
    CO->>BE: forward via UDS / TCP / capnp-RPC per upstream
    BE-->>CO: response
    CO-->>LN: capnp ToolResult bytes
    Note over LN: decode ToolResult → MCP-shaped result
    LN-->>ME: parsed JSON or content array
    ME-->>C: re-wrapped as MCP content
```

The cloister↔companion hop is **IPC** (loopback HTTP, no AEAD) per
ADR-0005's 2026-04-30 amendment. The full leyline-net wire — signed
capnp manifests, ChaCha20-Poly1305 AEAD, X25519 handshake — lives at
the companion↔backend hop where bytes traverse a real network.

### reparse — fired by the CC plugin

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant H as PostToolUse hook (sync.mjs)
    participant CL as cloister
    participant LLO as ley-line-open

    CC->>CC: Edit /x/foo.rs
    CC->>H: stdin = {tool_name, tool_input:{file_path}}
    H->>CL: POST /mcp tools/call reparse {source:"/x/foo.rs"}
    CL->>LLO: forward (McpProxyToolBackend, exact-match tool name)
    LLO-->>CL: {ok:true, files_reparsed:1}
    CL-->>H: 2xx (silently ignored on failure)
    Note over CC,LLO: subsequent lsp_* calls now see fresh data
```

### /identity/* — relayed to notme

```mermaid
sequenceDiagram
    participant C as Client
    participant ME as NotmeIdentityRoute
    participant NM as notme

    C->>ME: GET /identity/health
    Note over ME: env.NOTME is a declared connection.<br/>The placement says what it reaches.
    ME->>NM: GET /health
    NM-->>ME: 200
    ME-->>C: 200
```

The route hands each request beneath `/identity/` to notme whole, with the
prefix taken off, and gives back what notme answers. No request can change
which peer it reaches: the gateway's code names the binding, `NOTME`, and the
placement says what is behind it. On workerd that is the bundle
`notme-identity`, at the address the placement gives the gateway's connection
to it ([ADR-0075](adr/0075-one-graph.md) §14). On Cloudflare it is the notme
Worker, by a service binding. See ADR-0002 §"Capability boundary".

## Transports

The MCP face is **Streamable HTTP**: a client sends JSON-RPC in a `POST /mcp`
and reads the answer from that response. Every tool call above is one such
request. The protocol version cloister advertises is `2026-07-28`.

A message with no `id` is a notification, which no answer is written to. The
edge gates one as it gates a request, and accepts one the gate admits with 202
and no body, which its receipt commits to
([ADR-0015](adr/0015-mcp-spec-alignment.md), amended 2026-12-23).

`/mcp` serves POST alone, and answers every other method with 405 and
`Allow: POST`. A `GET` asks for a stream of the messages a server sends a
client unasked, and the gateway sends none: it serves no
`subscriptions/listen`, which replaces the `GET` endpoint on `2026-07-28`, and
a legacy client that asks for a stream is told there is none
([ADR-0015](adr/0015-mcp-spec-alignment.md), amended 2026-12-23).

```mermaid
sequenceDiagram
    participant C as MCP client
    participant GW as McpEdgeRoute

    C->>GW: POST /mcp — JSON-RPC request
    Note over GW: lease gate, then dispatch to a backend
    GW-->>C: 200 — JSON-RPC result (+ Interlace-Receipt header)

    C->>GW: POST /mcp — JSON-RPC notification, with no id
    Note over GW: lease gate, then the gateway's own state alone
    GW-->>C: 202 and no body (+ Interlace-Receipt header)

    C->>GW: GET /mcp
    GW-->>C: 405 Method Not Allowed (Allow names POST)
```

## Component map

```mermaid
graph TD
    subgraph compose ["Composition root"]
        IDX["index.ts<br/>hands the manifest to instantiate(),<br/>exports the Worker"]
        RTM["manifest/runtime.ts<br/>builds every route + backend<br/>from the manifest"]
    end

    subgraph router ["Routing layer"]
        RR["router.ts<br/>Router + EdgeRoute"]
        H["routes/health.ts"]
        I["routes/notme-identity.ts"]
        M["routes/mcp.ts<br/>McpEdgeRoute<br/>(Streamable HTTP JSON-RPC)"]
        LG["routes/lease-gate.ts<br/>resolveLeaseGate<br/>(ADR-0053)"]
        LM["routes/lease-middleware.ts<br/>verifyAndUpsertLease<br/>(ADR-0007 pipeline)"]
        BC["routes/bead-create-orchestrator.ts<br/>ADR-0012 handoff<br/>(BlobStore → BeadStore → TrustStore)"]
        AC["routes/attested-call.ts<br/>the record of a call<br/>the /mcp route attests"]
        DR["routes/disclosure.ts<br/>GET /interlace/peers/:fp<br/>(JSONL stream, constant-time 404)"]
    end

    subgraph backends ["MCP backends"]
        BI["backends.ts<br/>ToolBackend interface<br/>JsonRpcInvocationError"]
        BB["manifest/backends/durable-object.ts<br/>DurableObjectToolBackend"]
        BL["manifest/backends/mcp-proxy.ts<br/>McpProxyToolBackend<br/>(ADR-0015)"]
        BS["manifest/backends/service-binding.ts<br/>ServiceBindingToolBackend"]
        BU["manifest/backends/uds-forward.ts<br/>UdsForwardToolBackend<br/>(via companion proxy, cloister-46fc1a)"]
        BLN["manifest/backends/leyline-net.ts<br/>LeylineNetToolBackend (ADR-0005)"]
    end

    subgraph durable ["Durable layer"]
        BDO["beads.ts<br/>BeadStore DO<br/>(per-repo)"]
        TDO["trust-store.ts<br/>TrustStore DO<br/>(singleton)"]
        BLO["blob-store.ts<br/>BlobStore DO<br/>(singleton)"]
        VDO["vault-store.ts<br/>CredentialVault DO<br/>(one per bundle, ADR-0021)<br/>rate limit + payload size caps<br/>uses vault/src/{vault,crypto,rate-bucket}.ts"]
    end

    subgraph helper ["Trust-anchor-helper (host process — ADR-0019)"]
        HLP["leyline-sign-helper<br/>(LLO rs/ll-open/sign/, Rust)<br/>POST /sign — sig+kid only<br/>GET /resolve — allow-list gated<br/>--require-auth bearer-token"]
    end

    subgraph receipts ["Signed receipts on responses (ADR-0007)"]
        REM["routes/receipt-emitter.ts<br/>per-2xx Interlace-Receipt header"]
        CAB["routes/ca-bundle.ts<br/>/interlace/ca-bundle<br/>(current and past signing keys,<br/>and a notice if one is compromised)"]
    end

    IDX --> RTM
    RTM --> RR
    IDX --> H
    IDX --> I
    IDX --> M
    IDX --> DR
    M --> LG
    LG --> LM
    M --> BC
    M --> BB
    M --> BL
    M --> BS
    M --> BU
    M --> BLN
    BB --> BDO
    BC --> BLO
    BC --> BDO
    BDO -->|"the bead's attestation"| TDO
    M --> AC
    AC --> BLO
    AC -->|"what was asked,<br/>what was answered"| TDO
    LM --> TDO
    DR --> TDO
    BL -.->|HTTP| LLO[("LSP_MCP, or<br/>LLO_MCP_URL")]
    BLN -.->|"loopback HTTP<br/>capnp ToolCall/Result"| CO[("the companion<br/>its backend names")]
    BU -.->|"loopback HTTP<br/>X-Cloister-Transport: uds"| CO
    VDO -.->|"KEK_HELPER fetch<br/>Bearer KEK_HELPER_TOKEN<br/>(URL spec → bytes)"| HLP
    IDX --> REM
    IDX --> CAB
    M --> REM
```

`router.ts` and `backends.ts` hold the two interfaces; `manifest/runtime.ts`
builds every route and backend from the manifest. A new route kind or backend
kind is a schema field, the type of each binding it names, and a branch in
`runtime.ts` (ADRs 0002, 0005, 0015). A new *instance* of an existing kind is a
line in `cluster.toml`. The diagram shows the main modules, not every file:
`src/routes/` also holds the OCI registry, the vault proxy, tenant dispatch,
and the `.well-known` routes.

## Describing and checking a system

This part of cloister does not run anything. It reads, compares, and writes
files for you to apply. It is all in the `cloister` CLI (`cli/`).

```mermaid
graph TB
    subgraph rendered ["Rendered output (read, never templates)"]
        PLAN["terraform show -json"]
        K8S["Kubernetes / Knative manifests"]
        WR["wrangler config"]
    end

    MAP["provider mappings<br/>cli/lib/facts/mappings/*.json<br/>which resource types are workloads,<br/>where their image, ports and env are"]
    FACTS["facts<br/>workloads · ports · who dials whom · exposure"]
    TOML["cluster.toml<br/>bundles · connections · placements per env"]
    REPORT["findings<br/>evidenced · unknown · undeclared · contradicted"]

    LOWER["cluster lower<br/>one workload file per bundle"]
    POLICY["cluster k8s<br/>namespaces + NetworkPolicy,<br/>and checks the manifests agree"]
    COMPOSE["cluster generate<br/>cluster.compose.yaml"]

    PLAN --> MAP
    K8S --> FACTS
    WR --> MAP
    MAP --> FACTS
    FACTS -->|"inspect --draft"| TOML
    FACTS -->|"inspect"| REPORT
    TOML --> REPORT
    TOML --> LOWER
    TOML --> POLICY
    TOML --> COMPOSE
    LOWER --> POLICY
```

- **The graph is derived, the intent is declared** (ADR-0074). Who talks to
  whom is read from rendered output. What *should* be allowed, and how strongly
  it must be enforced, is in `cluster.toml`. A report says which is which: a
  finding is `evidenced`, `unknown`, `undeclared` or `contradicted`.
- **Nothing is provider-specific in the code.** A mapping file says which
  resource types of a provider are workloads and where their fields are.
  Cloud Run, Cloudflare and Kubernetes resources declared in Terraform are
  each a mapping. A Kubernetes object written as `kubernetes_manifest` is read
  by its kind, checked against Kubernetes' own published schema, or a custom
  resource's CRD (a Knative Service). A checkout may supply the CRD and the
  entry for a kind cloister does not ship (`[inspect]` in `cluster.toml`),
  held to the same validation; a replacement is declared, never inferred. A
  type, or a kind, with no mapping is counted and named as not read.
- **An edge is never guessed.** A Kubernetes Service stands for a workload
  only when its selector matches exactly one. A caller is matched to an
  access grant by the identity the plan says it runs as, never by a similar
  name. A bundle is matched to a resource by name, and a placement row may
  state the name it goes by in that environment.
- **What cannot be read is declared, and said to be.** A secret's value is
  not in a plan, and is in a manifest only when its placement row lists the
  file that holds it. An env row may declare that a secret holds a
  connection's address; reports then show the edge as declared, not observed,
  until a listed file lets `cluster k8s` read the address and hold it.
- **`cluster.toml` is the one description every placement is lowered from.**
  A bundle's image, arguments and environment are declared once. An env value
  that is another bundle's address is a *binding* to a connection, because the
  address differs in every placement and each emitter writes its own: a cluster
  name on Kubernetes and Knative, the guest's loopback in a microVM, a reference
  to the other service in the Terraform for Cloud Run. A manifest that exists is
  not written again: `cluster k8s` refuses one that starts its bundle with
  something else than `cluster.toml` declares, and `inspect` a plan that does.
- **A placement is where a bundle runs in one environment.** The kinds are
  `microvm` and `compose` (cloister constructs these) and `kubernetes`,
  `knative` and `cloudRun` (cloister writes or checks files for these).
  workerd is not one. It is a program a placed bundle's process runs, and a
  Worker inside it names that bundle as its host
  ([ADR-0089](adr/0089-workerd-is-a-runtime-inside-a-placed-bundle.md)).
- **Enforcement strength is stated, not assumed** (ADR-0070). A connection may
  set `minStrength`; `cluster k8s` refuses when the placements at its two ends
  cannot deliver it. Knative, for example, can keep a Service off the outside
  network but cannot say which in-cluster caller may reach it without a mesh.
- **No values are printed.** A report names where a secret or address was
  found, never what it is.

Two CI jobs apply the lowered output to a real cluster (kind, and kind with
Knative) and observe the result: a declared caller connects, an undeclared
pod is refused. Each creates its cluster from the `kind.conf` `cluster k8s`
writes, and applies with the `apply.sh` it writes beside it. One scenario
starts further back, from a rendered Terraform plan: `inspect --draft` writes
the `cluster.toml`, and it is lowered and applied with no edit.

## Bead store per repo

Each repo gets its own Durable Object instance, keyed by repo path:

```mermaid
graph LR
    GW["DurableObjectToolBackend (bead_*)"]
    GW -->|"idFromName('/repos/rosary')"| R["BeadStore<br/>/repos/rosary<br/>SQLite: beads, comments"]
    GW -->|"idFromName('/repos/mache')"| M["BeadStore<br/>/repos/mache<br/>SQLite: beads, comments"]
    GW -->|"idFromName('/repos/crumb')"| C["BeadStore<br/>/repos/crumb<br/>SQLite: beads, comments"]
```

Isolation is physical: separate SQLite files, separate DO instances, no
shared state.

## Content-addressing — two hash algorithms

Cloister uses **two** content-addressing schemes at different layers:

| Layer | Algorithm | Implementation | Used for |
| --- | --- | --- | --- |
| Application | SHA-256 | `crypto.subtle.digest`, or `node:crypto`'s hash for content read in parts (`src/storage/canonical.ts`) | Bead `content_hash`, attestation references, default `BlobStore` key, OCI tag verification |
| Storage | BLAKE3-256 | wasm32 FFI to LLO `leyline-cas-ffi` (`src/wire/cas-hash.ts`) | Blob identity in build-cache/v1, arena roots |

Both produce 64-character lowercase hex digests. The BLAKE3 path is
**synchronous** — CAS hashing is on the attestation / provenance path
and must never yield mid-digest.

**The build-cache/v1 wire overloads the OCI `sha256:` prefix with
BLAKE3 hex** — `sha256:<blake3-hex>`, not `sha256:<sha256-hex>`. This
is a deliberate v1 convention documented in
`leyline-schema-spec/build-cache/v1/wire/digest-encoding.md`. A digest a
caller names is checked against both algorithms (`algorithmOf`,
`src/storage/canonical.ts`), whether its content is put in one call or
uploaded in parts, so OCI-native and build-cache clients both work.

## Bindings

Bindings are declared in two files, one per launcher: `config.capnp` for
`workerd serve` (the template the gateway's config, `gateway/config.capnp`,
is rendered from) and `wrangler.toml` for Cloudflare. **Those files are the
list**, with the bindings the render writes from `cluster.toml`.
`lint:binding-parity` fails when a binding the code reads (`src/` and
`vault/src/`, read by TypeScript's checker) is not declared on both paths, as
the kind the code reads it as, unless it carries a declared asymmetry or is
one of dev mode's names, which no path declares. It reads the
workerd path in `gateway/config.capnp`, the config the gateway runs. A binding
whose name the declaration gives (a backend's, the actor's key, a tenant's)
is read through `bindingNamed`, and the rail holds it on each path its
field's type names, as its kind (ADR-0090 §8). A Durable Object binding binds
one class on both paths, and the class its type writes where it writes one
(`DurableObjectNamespace<TrustStore>`). So this section names the groups and
what each is for, not every entry.

| Group | Bindings | Used for |
| --- | --- | --- |
| Durable Objects | `BEAD_STORE`, `TRUST_STORE`, `BLOB_STORE`, `VAULT_STORE` | beads, lease counters and attestations, content-addressed blobs, per-bundle credentials |
| Service bindings | `NOTME`, `NOTME_JWT`, `NOTME_RECEIPTS`, `LSP_MCP`, `MACHE_MCP`, `KEK_HELPER` | identity, token verification, receipt signing, tool upstreams, key-encryption-key resolution. A service binding is an unforgeable in-process reference, not a URL |
| Upstream URLs | the variable each backend names, its `urlBinding` or its companion's `companionUrlBinding` (`ROSARY_MCP_URL`, `LLO_MCP_URL`, `MACHE_MCP_URL`, `CANONICAL_HOURS_MCP_URL`), which only `wrangler.toml` declares | where a peer is reached on Cloudflare, which has no service binding to it. Under workerd its binding reaches it, and the config holds no URL (ADR-0075 §14) |
| Trust anchors | `INTERLACE_ROOT_PUBKEY`, `INTERLACE_MASTER_PUBKEY`, `INTERLACE_ACTOR_FP` | the authority's master key, whose CA bundle the lease gate takes; the actor's public key, which the identity routes publish; that key's fingerprint, which they publish and each receipt names |
| Receipts | `RECEIPT_SIGNING_KEY`, `RECEIPT_EPOCH` | signed response receipts |
| Vault | `VAULT_KEK_SOURCE`, `VAULT_KEK_TENANT_SCOPED`, `KEK_HELPER_TOKEN` | where the key-encryption key comes from (a URL spec, ADR-0014), and, under workerd, the caller token the vault sends the key helper (ADR-0019, amended 2026-12-23) |
| Vault services | the binding each service names, its `credentialBinding` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), a secret | the credential the vault sends that service's upstream (ADR-0058, amended 2026-12-29), for a caller the service admits or a backend that names it (ADR-0092) |
| Operator knobs | `CLOISTER_MODE`, `ALLOWED_HOSTS`, `ALLOWED_ORIGINS` | dev mode, the hosts the gateway answers to beyond the ones every gateway does (ADR-0002, amended 2026-12-26), the web pages it serves (ADR-0015, amended 2026-12-26) |
| The placement's (workerd only) | `CLOISTER_AUTHORITIES`, `CLOISTER_NAMES` | the authority of each address the placement gives a binding, which every request through that binding names, and the name the gateway's host has on its network, which the gateway answers to (ADR-0075 §18) |
| Dev only | `DEV_CA_MASTER`, `DEV_CA_EPOCH`, `DEV_CA_ISSUED_AT_MS`, `DEV_RECEIPT_SIGNER`, `DEV_RECEIPT_SIGNER_TOKEN`, `DEV_RUN_SERVICE`, `DEV_RUN_PEER`, `DEV_RUN_MODE` | read only when `CLOISTER_MODE=dev`; `lint:no-dev-mode` rejects committed dev material. A run writes each: its authority's master, its epoch and when the run made it, which its gateway publishes as its actor; where its receipt signer listens and the token it answers; and the vault service its harness uses, the peer that service admits for it, and the run's mode (ADR-0042, amended 2026-12-22, 2026-12-23, 2026-12-24 and 2026-12-31) |
| The gateway's directory (workerd only) | `CLOISTER_GATEWAY`, `CLOISTER_TEMPLATE_RENDERED`, `CLOISTER_TEMPLATE_BUILT` | written by the render into `gateway/config.capnp`: the declaration, and the digests of the template the config was rendered from and the code was built from, compared at start (ADR-0090). On Cloudflare the entry imports the declaration |

Each trust secret is read only in its resolver (`lint:trust-env-locality`). A
credential for an upstream is a secret that a vault service names, never a
`[vars]` entry (ADR-0058).

**Where a configuration value comes from under workerd.** The trust anchors,
the receipt key and epoch, `INTERLACE_ACTOR_FP`, `VAULT_KEK_SOURCE`,
`VAULT_KEK_TENANT_SCOPED` and `KEK_HELPER_TOKEN`, and the settings
`ALLOWED_HOSTS` and `ALLOWED_ORIGINS` are values of one deployment, so
`config.capnp` takes each `fromEnvironment`. The render keeps that when the
gateway's host (`cloister-router`) declares an env row of the binding's name in
`cluster.toml`, bound to no connection, and the placement sets the row as a
variable of the gateway's process. It binds one the host does not declare to
the empty text, and one the host declares and the process lacks reads as
`null`. The code reads either as unset
([ADR-0090](adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§5). Compose writes a literal row into the compose file, and a secret row as
`NAME=${VARIABLE:?…}`: compose takes the value from a variable of the
environment it runs in, or the `.env` file beside the compose file, and
refuses to start without it. The file's header names each variable, and the
file holds no value
([ADR-0074](adr/0074-the-graph-is-derived-cluster-toml-holds-intent.md) §4).
`task serve:local` gives workerd each literal and each secret from that
variable of its shell. It stops while the variable is unset or empty, as
compose does. Of the shell's other variables it hands on two,
`SSL_CERT_FILE` and `SSL_CERT_DIR`, by which a host says where it keeps the
certificates it trusts: workerd checks an `https://` upstream against the
certificates of the place it runs in, and the image names its own file by
the first
([ADR-0013](adr/0013-slice-grant-enforcement.md), amended 2026-12-20).

**Environment of the signing helper.** `leyline-sign-helper` is a separate
host process that holds the master signing key (ADR-0019). These variables
are read by that binary, not by the Worker, so they are in neither
`wrangler.toml` nor `config.capnp`:

| Env var                            | Required? | Used by                                              |
| ---------------------------------- | --------- | ---------------------------------------------------- |
| `LEYLINE_SIGN_CALLER_TOKENS`       | Yes (prod; `--require-auth` fail-stops if unset) | bearer-token → caller-name map, written `<caller>=<token>[,...]` (ADR-0019 + threat-model §15.2). `task helper:start` sets it to `vault=$KEK_HELPER_TOKEN`, the token the vault sends, with `--require-auth` (ADR-0019, amended 2026-12-23) |
| `LEYLINE_SIGN_RESOLVE_ALLOW`       | Optional (deny-all if unset) | `/resolve` URL-prefix allow-list (threat-model §15.1; startup-validated per `cloister-9bee1f`) |
| `LEYLINE_SIGN_SIGN_ALLOW`          | Yes for a helper that signs (`--require-sign-allow` fail-stops if unset; without the flag, `/sign` then takes any URL the keystore reads) | caller-name → URL-prefix map of what each caller may sign with, written `<caller>=<prefix>[,...][;...]` (ADR-0019 req 14). `task helper:start` sets one that allows nothing, with `--require-sign-allow`: the vault, its one caller, never signs (ADR-0019, amended 2026-12-26) |
| `LEYLINE_SIGN_OP_BIN`              | Yes for `op://`, which only a `host-extras` build reads (no default: the scheme is refused unless this is the absolute path of a file) | the 1Password CLI, `op`, that the scheme runs (ADR-0019 §"Implementation pins" → "Subprocess hardening"; threat-model §17.3) |
| `LEYLINE_SIGN_SECURITY_BIN`        | Yes for `apple-password://`, by the same rule | macOS's `security`, typically `/usr/bin/security`, that the scheme runs (same subsection) |
| `LEYLINE_SIGN_RESOLVE_TTL_MS`      | Optional (default 60000 for `op://` and `apple-password://`, 0 for every other scheme; a value applies to every scheme, and `0` keeps nothing) | how long the outcome of a keystore read is kept, a failure's too, for `/resolve` and `/sign` alike (ADR-0019 §"Subprocess-scheme TTL cache amendment"; threat-model §17.7 and §17.8) |
| `LEYLINE_SIGN_RESOLVE_CACHE_MAX`   | Optional (default 1024) | how many outcomes are kept, the oldest dropped first (same amendment; threat-model §17.7) |
| `KEYCHAIN_ACCOUNT`                 | Optional (default `cloister`) | the account of a `keychain://` or `secret-tool://` item, whose URL names the service alone |
| `LEYLINE_SIGN_HEALTHZ_PROBE_URL`   | Optional (unset, `/healthz?deep=1` says `unconfigured`) | the key `GET /healthz?deep=1` reads, to say whether the keystore answers (threat-model §17.11) |

## Packaging (melange + apko)

cloister ships as a **distroless OCI image** built by `task image`. The
recipe lives in `melange.yaml` (APK build) + `apko.yaml` (image compose).

```mermaid
graph TB
    subgraph cloister_pkg ["cloister image (apko output)"]
        WD["/usr/bin/workerd"]
        JS["/usr/share/cloister/index.js<br/>(the Worker bundle, with its wasm modules beside it)"]
        CODE["/usr/share/cloister/code.capnp<br/>(the Worker's code, as constants)"]
        RELAY["/usr/share/cloister/relay.capnp<br/>(what compose's relays serve)"]
        CFG["/etc/cloister/config.capnp<br/>(the cluster directory's gateway/, given read-only)"]
        DATA["/data<br/>(the gateway's declared state, a volume: Durable Object SQLite)"]
        CODE --- JS
        CFG -->|"imports /cloister/code.capnp"| CODE
        WD --- CFG
        WD --- RELAY
        WD -.->|"reads / writes"| DATA
    end

    subgraph others ["each backend's own image (ADR-0041)"]
        RB["rosary · mache · ley-line-open · notme"]
    end

    cloister_pkg -->|"bindings and upstream URLs"| others
```

What `task image` produces:

- the workerd binary and the Worker's code: the bundle, its wasm modules and
  `code.capnp`, which `gen/emit-workerd-code.mjs` writes. The binary is the
  one `pnpm-lock.yaml` resolves, which is the one the tests run
  (`lint/test/image-workerd.test.mjs`)
- `relay.capnp`, the config of a relay: a second container of this image, which
  compose runs beside a bundle whose program serves a port on loopback alone
  ([ADR-0091](adr/0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md))
- no config of the gateway's. Every placement gives the bundle that runs the gateway its
  cluster directory's `gateway/` at `/etc/cloister`, read-only (ADR-0090 §4):
  compose mounts it, on Kubernetes it is a ConfigMap that `cluster k8s` writes,
  and the `cluster.toml` parser refuses to place the gateway where nothing gives
  it (`assertGatewayHost`,
  `cli/lib/cluster/gateway-host.mjs`). `gen/test/emit-workerd-code.test.mjs` runs
  the recipe's stage step and serves `gateway/` with what it installs
- no shell and no package manager
- runs as uid 65532, not root
- starts as `workerd serve --experimental -I/usr/share /etc/cloister/config.capnp`
  (`GATEWAY_ARGS`, `cli/lib/cluster/gateway-host.mjs`, which
  `cli/test/cluster/gateway-host.test.mjs` holds `apko.yaml` to), and stops
  there unless its placement gives it `CLOISTER_AUTHORITIES`, the authority
  of each address it gives a connection (ADR-0075 §18)
- declared for two architectures, `x86_64` and `aarch64`. A local
  `task image` builds the host's only
- packages from the same upstream share a layer, so an update pulls only the
  layer that changed

Each backend publishes its own image from its own repository (ADR-0041).
Keeping them out of cloister's image is what lets cloister's stay this
small: a backend that needs a shell, subprocesses or a writable volume has
them in its image, not this one.

`task image:tools` installs melange and apko, and `task image:check` parses
`melange.yaml` + `apko.yaml` end-to-end without running a real build. CI's
`compose-serves` job does both, builds the image, and starts this repository's
cluster with it, each other bundle by the image `cluster.lock.toml` pins
([ADR-0075 §19](adr/0075-one-graph.md)).

## Lease verification (ADR-0007 / ADR-0053)

Tracked in `cloister-bd7770` (the pipeline) and `cloister-b89fdb` (wiring it
into `/mcp`).

Every authenticated `POST /mcp` call is verified by
`src/routes/lease-middleware.ts:verifyAndUpsertLease` before reaching
the JSON-RPC dispatch. The pipeline:

1. **Header parse** — `Authorization: Signet <base64url cert DER>`,
   `X-Signet-Sig`, `X-Signet-Ts`, `X-Signet-Nonce`, read as LLO's
   credential-isolation/v1 reference validator reads them
   (`parseAuthHeaders`): each base64url value only as the one text of its
   bytes (no padding, no stray bits), the nonce at least 16 bytes, the
   signature 64, and the timestamp only as the decimal text of its value.
   A missing or malformed header short-circuits to JSON-RPC error code
   -32001 / HTTP 401, naming the validator's kind.
2. **Cert chain verify** — `verifyCertChain` checks that the cert is, byte
   for byte, one the active master in the CA bundle signed, falling back to
   the previous master during a rotation window (`src/wire/certificate.ts`;
   ADR-0007, amended 2026-12-26), and then has wasm32-built `leyline-sign`
   check it and read its claims. The active master is the key the gateway pins,
   `INTERLACE_ROOT_PUBKEY`, which signed the bundle: the gateway takes no
   bundle that names another (`bundleRootProblem`; ADR-0007, amended
   2026-12-24). Source: LLO `rs/ll-open/sign/src/cert_chain.rs` →
   `src/wire/signet-verify.ts`.
3. **Claims required** — the cert must carry `epoch` + `peer_fp` + `scope`
   (Interlace OID extensions at `1.3.6.1.4.1.99999.1.{4,5,6}`). Certs
   without them fail closed. The scope is read by the lease scope grammar
   (`readScope`, `src/routes/lease-scope.ts`; interlace-spec 0.2.0-draft
   SCOPES.md), and one it does not read is refused -32001, naming the rule
   it breaks.
4. **Epoch currency** — `isCertEpochCurrent` accepts the current bundle
   epoch and, while the bundle names a previous master, `bundle.epoch - 1`.
5. **Validity window** — server clock ∈ `[not_before, not_after]`.
6. **Body** — read once, up to the route's bound (`boundedBody`,
   `src/wire/bounded-body.ts`). The steps above read the request's head alone,
   so a body is held only for a caller whose certificate they admit. What a
   refused request still sends is read past and not held, so that its sender
   reads the refusal (`readPast`; ADR-0053, amended 2026-12-28).
7. **Request signature** — `crypto.subtle.verify("Ed25519", …)` over
   `canonicalRequestBytes(method, url, ts, nonce, body)`, with `ts` the
   `X-Signet-Ts` text as sent and `body` the bytes the request carried,
   which the route acts on: the MCP edge dispatches their
   text, the vault forwards and counts them (interlace-spec 0.1.0 §3.2;
   ADR-0007, second amendment of 2026-12-22). Web Crypto's raw-key import
   path; no extra wasm hop.
8. **Need** — `meets(cert scope, need)`. The route states what the request
   needs (the MCP edge's `requestNeed`): a valid lease alone, or a scope,
   which the cert's covers when it is `*`, or of the need's kind with each
   component `*` or the need's (SCOPES.md §3, §4). No prefix of a scope's
   text is compared. A scope that does not cover the need is -32002 / HTTP
   403.
9. **Replay ledger + lease counter** —
   `TrustStore.verifyLeaseAndAdvanceChain(...)` via workerd RPC, the
   counter's one writer. One transaction records the signing key with the
   nonce and advances the peer's counter chain, so an envelope sent twice is
   refused (-32004) and advances nothing. The chain folds the request's
   nonce and the `X-Signet-Ts` the caller signed, so the caller can
   reconstruct it; the row's `updated_at` and the ledger take the
   gateway's clock (ADR-0007, amendment 2026-12-22). Every
   authenticated call is counted, so a caller with no count provably
   made no call (ADR-0007 §13.2).

The pipeline is end-to-end tested in `test/routes/lease-middleware.test.ts`
and wired into `McpEdgeRoute.handlePost`.

**Whether it runs is decided in one place**, `resolveLeaseGate`
(`src/routes/lease-gate.ts`, ADR-0053):

```mermaid
graph TB
    Q1{"CLOISTER_MODE = dev?"}
    Q2{"an authority set?<br/>DEV_CA_MASTER or<br/>INTERLACE_ROOT_PUBKEY"}
    Q3{"an authority set?<br/>INTERLACE_ROOT_PUBKEY"}
    OFF["off<br/>the only way to turn it off"]
    ENF["enforce<br/>verify against the CA bundle"]
    CLOSED["enforce, then fail closed<br/>-32005 CA bundle unavailable"]

    Q1 -->|yes| Q2
    Q1 -->|no| Q3
    Q2 -->|no| OFF
    Q2 -->|yes| ENF
    Q3 -->|yes| ENF
    Q3 -->|no| CLOSED
```

Unsetting `INTERLACE_ROOT_PUBKEY` alone does **not** disable the gate: outside
dev mode, no authority means every request is rejected. There is no
per-request bypass (`INTERLACE_DEV_BYPASS` was removed by the 2026-05-08
ADR-0007 amendment). The granularity is the deployment's bindings.

## Running a tool under confinement

Everything above describes cloister as a **server**: routes in, backends out.
There is a second execution model, and it is what `cloister run` uses — cloister
as the **only thing a coding tool can reach**.

```
cloister run --harness claude-code --repo /abs/path/to/repo
```

The tool runs on your machine, not in a container. What changes is what the
kernel will let it touch.

### The boundary is the kernel, not a wrapper

Confinement is applied by the `nono` crate, consumed as a **library** (pinned at
`nono = "0.70"` in `tools/harness-sandbox/Cargo.toml`), which maps one declared
policy onto Seatbelt on macOS and Landlock on Linux. Consuming it as a library
rather than shelling out to its CLI matters: the CLI seeds some grants of its
own, so the two do not enforce the same thing. The
launcher builds the policy; `cloister-harness` applies it and then `exec`s the
tool.

Two properties follow, and the design depends on both:

- **It is not advisory.** There is no shim to bypass and no environment variable
  to unset. A denied read returns `EPERM` from the operating system.
- **It is inherited.** Descendants cannot escape it, so a skill's shell script
  that runs Python that runs `curl` is bounded by the same policy. Verified
  three levels deep across a language boundary in
  `tools/harness-sandbox/test/`.

Grants are a **union, not an intersection** — this is the part that surprises
people. Adding a read grant for a subdirectory does **not** narrow a writable
parent, and `deny` is a full deny rather than a write-deny. So the way to make
something read-only is to **move the bytes**, not to add a narrower grant.

### What the policy actually says

| | |
|---|---|
| the repos passed with `--repo` | read + write |
| a per-run scratch directory | read + write |
| system paths needed to execute anything | read only |
| everything else — other repos, `~/.ssh`, `~/.aws`, shell history | denied |
| the network | denied before a packet leaves |
| `127.0.0.1` → cloister | the single reachable destination |

That last row is the point of the whole design. Cloister is not *a* way for the
tool to reach the outside — it is the **only** way, which is what makes the
tools it serves auditable rather than merely available.

The allow-list of system paths was **discovered by hitting errors**, not derived
from a specification. Making `git` work took `/var`, `/etc`, `~/.config/git`,
`~/.gitconfig` and `~/.gitignore_global` — each found when something failed. It
is complete only up to what has been exercised (`cloister-cd30a6`).

### The policy is committed to before it is applied

The policy is not merely built and used. A run mints an ephemeral identity whose
certificate carries the digest of the run's confinement/v1 manifest, and
`cloister-harness` recomputes that digest over the manifest it is about to apply
and compares — **before** the irreversible `apply`. A mismatch stops the run.

```
cloister-harness: §8 confinement commitment verified — the manifest to be applied
  matches the identity-committed digest
```

The manifest is the one list of grants the sandbox is given: `cloister-harness`
compiles it into the kernel's rules itself, as ley-line-open's runtime compiles
one, and refuses a dimension it does not apply. So the manifest names every path
the run grants, as the kernel resolves it, and the shim's port, and its digest
differs from run to run. This is what makes "the tool ran confined" a checkable
claim rather than a launcher's assertion. Per ADR-0042 (amended 2026-12-22) and
the threat model's §19.

### Credentials never enter the tool's environment

Two lanes, chosen by whether `ANTHROPIC_API_KEY` is set:

- **Custody** — the gateway is given the key, and its vault injects it. The tool's
  environment never holds it, so a compromised tool cannot exfiltrate what it
  cannot read. This is `cloister/credential-isolation/v1` (ADR-0024), and every
  call emits a signed receipt.
- **Audit** — no key vaulted; whatever authentication the tool already had is
  forwarded, and calls are still receipted. Under confinement this is often
  *unauthenticated*, because a Claude subscription authenticates through the
  macOS keychain and the sandbox denies keychain access by design. The launcher
  says so before minting anything rather than letting it surface as a confusing
  "not logged in".

### A run owns its processes

`cloister run` starts cloister itself, a lease shim, optionally companion
Workers, and the tool. Each but the tool is spawned into **its own process
group**, and the run stops the group: SIGTERM, then SIGKILL when it has not
ended within five seconds (`stopGroup`, `cli/lib/child-processes.mjs`). The
tool runs in cloister's own group, where the terminal sends it Ctrl-C, and the
run signals the tool alone: that group may hold the shell that started
cloister. What the tool starts is the tool's to stop.

A command that waits on a program to its end does the same: `runtime import`
waits on LLO's importer, `cloister install` first on pnpm's install of the
dependencies, `runtime install` and `cloister install` on cargo, the host
runtime's provisioning of the CAS volume and the installed command's checks,
`artifacts pull` on the container runtime's pulls, and `dev wasm` on cargo.
Each program runs in a process group of its own (`runInGroup`), and from
before it starts the first, the command hears SIGINT, SIGTERM, SIGHUP and
SIGQUIT, and output it can no longer write (`listenForStop`). The first
request stops the group, or the download in flight, and the command records,
installs and pulls nothing more.

A command a signal stopped ends by that signal once what it started has
ended, as GNU `timeout` and git do: the CLI's root raises the signal
`listenForStop` heard first again as the process exits (`endWith`). A shell
reports it as 128 plus the signal's number, and so does an exit with that
status, but only the signal tells a caller that the command was stopped: bash
ends a script whose command Ctrl-C ended, and runs the next line after one
that exited 130, and systemd counts an end by SIGTERM as a clean stop and an
exit with 143 as a failure. SIGQUIT, whose default action writes a core, ends
the command with 131 instead. Output whose reader is gone ends it with 141,
SIGPIPE's, and output that fails another way with 1 (ADR-0071, amended
2026-12-22).

A program in a process group of its own is outside the terminal's job
control, so it is given no terminal to read: it would read beside the shell
while the command ran in the background. A program that asks at a terminal
decides without one: pnpm decides by the settings in `pnpm-workspace.yaml`.

This is not tidiness. `task dev` starts wrangler which starts workerd — those
are grandchildren, and killing only the leader left them holding ports, so an
old gateway answered a later run's health check. A run also starts only while
nothing else holds a port it serves at, and tells each server it starts its
port, so the server serves there or ends (ADR-0042, amended 2026-12-24). Per
`cloister-de4c78`.

### Where the code lives

| | |
|---|---|
| `cli/lib/harness/launch.mjs` | the orchestration — plan, setup, launch |
| `cli/commands/run.mjs` | `cloister run`, calls `launch()` in-process |
| `tools/harness-sandbox/` | the Rust binary that applies the policy and execs |
| `src/harness-shim/` | the localhost endpoint the tool is allowed to reach |
| `docs/RUNNING.md` | the operator walkthrough, including known gaps |

Design decisions: ADR-0042 (turnkey local run), ADR-0044 and ADR-0050
(compute isolation), ADR-0049 (host runtime), ADR-0060 (a tool's selector is not
its executable), ADR-0061 (skills declared and digest-verified).

## Security surface

Each row is one place an attacker could push, what could go wrong there, and
what stops it. The last column says where the decision and its history are.

| Where | What could go wrong | What stops it | Tracked in |
| --- | --- | --- | --- |
| `POST /mcp` | A request runs without proving who sent it | Every POST goes through the lease pipeline above: certificate chain, clock skew, request signature, scope, replay check, call counter. Whether it runs is decided in one place, `resolveLeaseGate`: off only in explicit dev mode with no authority, and rejecting everything when there is no authority outside it | ADR-0007, ADR-0053, `cloister-b89fdb` |
| A lease-gated answer (`POST /mcp`, `GET /interlace/peers/{fp}`, a registry write, `POST /oauth/token`) | A caller cannot prove what cloister answered | Every 2xx answer a lease admitted carries a signed `Interlace-Receipt` header covering the request, the body, selected headers, the time, the actor the gateway publishes and its key's epoch, written by one function, `receiptedAnswer`. `/interlace/ca-bundle` publishes the key the gateway signs with at each epoch, which it records there before it signs, the past ones retired, and a notice if one is compromised. With neither notme's receipt signer (`NOTME_RECEIPTS`) answering nor `RECEIPT_SIGNING_KEY` set, nothing is emitted. **Open** for the vault's proxy, whose answers carry none: it streams the upstream's answer back, and credential-isolation/v1 leaves what that header holds unspecified | ADR-0007 §13.2 (amended 2026-12-23 and 2026-12-24), `interlace-spec/0.2.0-draft/RECEIPTS.md`, threat model rows L.21, L.29, L.31 and W.15 |
| `GET /interlace/peers/{fp}` | Learning whether a peer exists, or how long its history is, from how the endpoint answers; forged history; replaying a page cursor for another peer | Not found, denied and bad cursor return byte-identical 404s in constant time. A cursor is sealed for the peer whose page gave it. Lease-gated whenever the gate enforces (scope `disclosure:<fp>`, the fingerprint's `:` written `%3A`), and an auth failure is the same 404. The stream names the cluster's master key, which a verifier compares with the one it holds, and carries the peer's lease counter and, with each row, the request its lease signed, so a row is checked offline (amended 2026-12-24). Reviewed 2026-05-12 | ADR-0007 §11, threat model §9 and §16 |
| Vault `proxyRequest` / `putCredential` | One caller exhausts the vault in a tight loop; an oversized payload blocks the single-threaded object | A per-caller token bucket (`vault/src/rate-bucket.ts`): reads cost 1, writes 3, proxied requests 5; capacity 100, refill 10 per second. It is stored in SQL, so evicting the object does not refill an attacker's budget. Payload caps (`validateCredentialPayload`): a secret of at most 8 KiB, a username of at most 256 bytes, 64 allowed subjects, and no CR, LF or NUL, checked before anything is encrypted or written. Reviewed 2026-05-12 | `cloister-211b68` (rate limit), `cloister-21b5eb` (size caps) |
| A refused call to the vault | A caller learns which credential names exist from how a refusal answers | A name with no credential, one whose secret the deployment did not give, a caller the credential does not admit, and a credential stored for another upstream are one 404 with one body, each after an access check, and the log alone keeps the reason (`src/vault-store.ts`) | threat model §16.1, `cloister-aa9376`, ADR-0021 |
| Signing helper (`leyline-sign-helper`) | The master key leaks through a response; another local user calls it; a browser is tricked into calling it; an oversized body | A separate Rust process (LLO `rs/ll-open/sign/`). `POST /sign` returns a signature and key id, never key bytes. Per-caller bearer tokens: the vault sends its own, `KEK_HELPER_TOKEN`, and asks nothing without it, and `task helper:start` runs the helper with that token alone, and with a signing list that allows nothing, since the vault signs nothing. Only `Content-Type: application/json` is accepted, which a cross-site form cannot send. Bodies are capped at 64 KiB. `--require-auth` refuses to start without tokens. `/resolve` denies by default | ADR-0019 (amended 2026-12-23 and 2026-12-26), threat model §15 and §15.A, rows V.5 and V.6; `cloister-7aaab1`, `cloister-7afedc`, `cloister-7b5b9d`, `cloister-7c2179`, `cloister-7c737a`, `cloister-7cd202` (first review), `cloister-9bd96c` (second review) |
| Harness shim (`src/harness-shim/`) | A request its harness did not make is signed with a run's certificate | It listens on `127.0.0.1`, takes a request that names it by a loopback name and that no web page asked for, and forwards one to the surfaces of the gateway it is given alone, `/mcp` and `/vault/proxy/` for a run, following no redirect. On the registry, where its operator gives it that, it signs the requests of a push and no other. Which program on the machine sent a request it does not know (threat model §11 R.22, open) | ADR-0040, threat model §11 R.13, R.14, R.21, R.23 |
| BeadStore SQL | Injection | Parameterized queries throughout | |
| TrustStore SQL | Injection; a replayed request; a forked history | Parameterized queries, one object so writes are atomic. A seen-nonce table rejects a replayed request. The attestation chain rejects a fork | `cloister-c5c846` (replay), `cloister-bdcbe7` (chain integrity) |
| Upstream calls (notme, LLO, rosary) | A request makes cloister call an address the attacker chose | The upstream is never taken from a request. Each is a service binding whose address the placement gives, or, on Cloudflare, a URL `wrangler.toml` gives | |
| A web page's request | A page a person visits asks their gateway for something, through their browser | A browser writes whose page asked in `Origin`. `/mcp` answers 403 to a page whose origin `ALLOWED_ORIGINS` does not name, before it reads what is asked, and a lease gate that is off refuses such a page as a caller with no lease. One function reads the setting (`unnamedPage`, `src/routes/web-page.ts`), and an empty one names no page. The browser also writes the name the page asked by in `Host`, and the gateway answers to its own names alone, before it looks for a route (`unnamedHost`, `src/routes/gateway-names.ts`) | ADR-0002, ADR-0015 and ADR-0053, amended 2026-12-26, threat model §6.7 |
| notme | Reaching it from outside the cluster | The compose file publishes none of its ports. Inside the cluster it is on the network of the gateway's connection to it, and [`bundle-topology.md`](reference/bundle-topology.md) says who else is | ADR-0075 |
| Container | A shell, a package manager, or root inside the image | Distroless image: no shell, no package manager, runs as uid 65532 | |

## Adversarial review rotation (ADR-0020)

Security is reviewed by attacking it on a schedule. ADR-0020 defines seven
reviewer roles, each looking for one kind of failure:

| Role | Looks for |
| --- | --- |
| `dos-resilience-auditor` | ways to exhaust a resource, or starve other callers |
| `enumeration-oracle-hunter` | answers that leak whether something exists, by timing or by shape |
| `bundle-isolation-tester` | one bundle reaching another's credentials; a misdeclared manifest |
| `protocol-replay-adversary` | replayed requests, stale certificates, forked histories |
| `trust-root-adversary` | tampering with the signing helper or its key storage |
| `observability-gap-auditor` | failures that are silent, or alerts that fail under load |
| `adversarial-synthesis-lead` | combines the findings and owns the threat model |

Reviewers only read. They file a bead for each finding, tagged
`red-team:<class>`, and do not patch. The lead writes the findings into
[`docs/security/threat-model.md`](security/threat-model.md) and a report under
`docs/security/adversarial-cycles/<date>.md`. The first three reviews ran on
2026-05-12: eleven findings, eight fixed the same day, three tracked as beads.

## Where the code lives, and what gates it

| Directory | Holds |
| --- | --- |
| `src/` (tests in `test/`) | the Worker: router, routes, backends, Durable Objects, wire codecs |
| `cli/` | the `cloister` command, the only part that ships to an operator's machine |
| `manifest/` | the capnp schemas: `cluster.capnp` (cluster.toml) and `cloister.capnp` (the gateway's declaration, made of its types) |
| `lint/` | the rails `task lint` runs |
| `gen/` | code generators and build steps |
| `dev/` | local launchers, smoke tests, git hooks |
| `rs/`, `tools/harness-sandbox/` | Rust: bridge crates to ley-line-open, and the confinement launcher |

```mermaid
graph LR
    PR["pull request"] --> LINT["lint<br/>types · worker tests · rails"]
    LINT --> VERIFY["verify<br/>local and deployed builds agree"]
    LINT --> KIND["lowered-kind<br/>real cluster"]
    LINT --> KN["lowered-knative<br/>real cluster + Knative"]
    LINT --> SMOKE["smoke-e2e<br/>released ley-line + mache"]
    PR --> IMG["install<br/>clean image"]
    VERIFY --> OK["ci-ok"]
    KIND --> OK
    KN --> OK
    SMOKE --> OK
    IMG --> OK
    OK --> MERGE["merge"]
```

`ci-ok` needs every job and is the one check to require. A rule stated in an
ADR or a comment gets a rail in `lint/` in the same change, with a test that
runs against the real tree: an invariant with no rail is a comment.

## Where to next

- Set it up: [../GETTING-STARTED.md](../GETTING-STARTED.md)
- Check the security claims: [security/threat-model.md](security/threat-model.md)
  (§§9.4.b, 13.2, 13.4, 13.6, 15, 16), and the review reports under
  [security/adversarial-cycles/](security/adversarial-cycles/)
- Add a new MCP tool family: add an `[inputs.<name>]` row to `cluster.toml`
  and run `task cluster:toml cluster:ts`. No TypeScript edits in `src/index.ts`
- Add a new route or backend *kind*: a schema field, the type of each binding
  it names (`src/manifest/types.ts`), and a branch in
  `src/manifest/runtime.ts`, after an ADR
- Describe a system you already run: `cloister inspect --terraform plan.json
  --draft --env prod`, described in the [README](../README.md)
- Change the wire, the trust boundary, or a schema: draft a numbered ADR in
  `docs/adr/` (0037 reserved for secure MCP ingress; the current list +
  status is the generated [ADR index](adr/INDEX.md), never hand-counted;
  rules at the top of each ADR file)
- Claude Code stale-sync plugin contract: owned by ley-line-open at
  [`wrappers/claude-code`](https://github.com/agentic-research/ley-line-open/tree/main/wrappers/claude-code).
  Cloister's `cloister-stale-sync` was retired 2026-07-27 (ADR-0035: LLO
  owns the parse / LSP surface)
