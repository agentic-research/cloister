# `src/routes/` — HTTP route handlers

Concrete `EdgeRoute` implementations that the manifest runtime
instantiates and the `Router` dispatches against, and what they ask in
common. A file owns one HTTP surface, or one question several of them ask.
The **MCP edge is the primary public face**; everything else is either a
discovery surface, an auth gate, or a non-MCP tenant on the same router
substrate per
[ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md).

Routes are declarative: which routes a deployment exposes is decided
in [`cluster.toml`](../../cluster.toml) (`[[routes]]`), not in
TypeScript. `cloister cluster generate` writes them to the gateway's
declaration, [`gateway/gateway.json`](../../gateway/gateway.json)
([ADR-0090](../../docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)).
The runtime ([`src/manifest/runtime.ts`](../manifest/runtime.ts)) reads
the declaration and wires the right concrete `EdgeRoute` class into the
`Router` chain.

## Files

| File | Surface | Responsibility |
|------|---------|----------------|
| `mcp.ts` | `POST /mcp`, and a browser's preflight for it (every other method 405) | The primary MCP edge: JSON-RPC lifecycle (initialize, ping, tools/list, tools/call), tool dispatch across registered `ToolBackend`s. Per [ADR-0001](../../docs/adr/0001-workerd-mcp-gateway.md). |
| `lease-middleware.ts` | asked by every lease-gated route: `mcp.ts`, `disclosure.ts`, `oci-registry.ts` for a push, `vault-proxy-route.ts`, and the token endpoint of `well-known-identity.ts` | The lease check (`gateAndVerify`): the lease's headers, its time, its certificate under the pinned root, the epoch, the validity and the declared lifetime, then the body, up to the route's bound, the signature over the request, whether its scope meets what the request needs, and, in one call to TrustStore, that the request is new and the peer's counter advanced. The route is handed the body the signature is over. Per [ADR-0007](../../docs/adr/0007-interlace-substrate.md), and [ADR-0053](../../docs/adr/0053-lease-gate-authority-resolution.md), amended 2026-12-28. |
| `lease-gate.ts` | asked by `lease-middleware.ts` | Whether the gate enforces (`resolveLeaseGate`). The one "off" is dev mode with no authority. Per [ADR-0053](../../docs/adr/0053-lease-gate-authority-resolution.md). |
| `lease-scope.ts` | asked by every lease-gated route | The scope grammar: what a certificate's scope says, what a request needs of a lease, and whether the first covers the second. Per interlace-spec 0.2.0-draft [`SCOPES.md`](../../interlace-spec/0.2.0-draft/SCOPES.md). |
| `actor-fingerprint.ts` | asked where the gateway names its actor | The fingerprint of the gateway's actor, and what a fingerprint's text is. |
| `receipt-emitter.ts` | the 2xx answers of `mcp.ts`, `disclosure.ts`, `oci-registry.ts` and `well-known-identity.ts` to a request a lease admitted | Signs the answer's receipt and writes it in `Interlace-Receipt`. Per RECEIPTS.md §2.6. |
| `web-page.ts` | asked by `mcp.ts`, and by `lease-middleware.ts` when the gate is off | Whether a web page asked for a request whose origin `ALLOWED_ORIGINS` does not name. A page it names is served, and an empty setting names none. Per [ADR-0015](../../docs/adr/0015-mcp-spec-alignment.md) and [ADR-0053](../../docs/adr/0053-lease-gate-authority-resolution.md), amended 2026-12-26. |
| `gateway-names.ts` | asked by the Router for each request, before any route | Which host a request is for: none, when its `Host` says more than a host and a port. And, but for a tenant's, whether that is none of the gateway's names: an address, `localhost`, the name its placement gives it (`CLOISTER_NAMES`) and the hosts `ALLOWED_HOSTS` holds. The Router answers one that is with the 404. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-26 and 2027-01-01. `ownOrigin` is the origin the gateway names itself by in what it publishes: the one it was asked by. |
| `bead-create-orchestrator.ts` | invoked from `mcp.ts` for `tools/call bead_create` | The one tool whose bead and attestation are written together, by the cross-DO handoff: BlobStore.put of the request's canonical bytes, then of the bead's → BeadStore.writeBead, which stages the bead, has TrustStore.applyAttestation take its attestation, whose row names both digests, and then shows the bead, after the call's arguments are read by `bead_create`'s schema (`src/tool-schemas/arguments.ts`). It gives the runtime its run to hold, so a caller that leaves ends none of it. Per [ADR-0012](../../docs/adr/0012-truststore-vs-beadstore.md). |
| `attested-call.ts` | what `mcp.ts` runs a call through when the route names its tool in `attests` | The record of a call that writes in another's store, rosary's for one: the request's bytes and a row that names them before the backend is asked, then the answer's before the client has it. A write that neither the chain nor the pending queue takes refuses the call, and the message says whether the tool was asked. Per [ADR-0012](../../docs/adr/0012-truststore-vs-beadstore.md), amended 2026-12-27. |
| `roots-state.ts` | kept by `mcp.ts`, read by the `mcpProxy` backend | The filesystem roots each peer's client declares, for an upstream that asks for them. |
| `sealed-text.ts` | asked by `mcp.ts` for a tool that asks its client for input, and by `disclosure.ts` for a page's cursor | What the gateway gives a client to bring back, sealed for that client: the state such a tool gives, for the peer and the tool that wrote it, and the place a peer's next page starts at, for that peer. It opens for no other. Per [ADR-0015](../../docs/adr/0015-mcp-spec-alignment.md), amended 2026-12-26, and [ADR-0007](../../docs/adr/0007-interlace-substrate.md), amended 2026-12-27. |
| `disclosure.ts` | `GET /interlace/peers/{fingerprint}` | Streams a peer's lease counter, attestation chain and pending state as JSONL with sealed cursors and constant-time 404s. Each attestation record carries the request its lease signed, so a holder of the page and the master key checks it (ADR-0007, amended 2026-12-24). Lease-gated whenever the gate enforces (`resolveLeaseGate`). Threat-model §9. |
| `notme-identity.ts` | `/identity/*` | Service-binding proxy to the notme bot; strips the `/identity` prefix. |
| `well-known.ts` | `GET /.well-known/interlace/index.json` | Interlace discovery doc synthesised from the manifest's `actor` + `policy` + mcp-route capabilities, and the epochs of the gateway's receipt keys. ADR-0007 §4.1. |
| `ca-bundle.ts` | `GET /interlace/ca-bundle[/{epoch}]` | The key the gateway signs receipts with at each epoch, for checking a receipt long after it was signed. Per RECEIPTS.md §2.3. |
| `published-actor.ts` | what `well-known.ts`, `ca-bundle.ts` and `well-known-identity.ts` say of the gateway | Reads the actor the gateway publishes and the epochs it records, or, in a run, the run's authority and its one epoch. Settings that name no actor, and epochs that cannot be read, are answered 503 (`unpublished`). Per [ADR-0007](../../docs/adr/0007-interlace-substrate.md) and [ADR-0042](../../docs/adr/0042-turnkey-harness-dev-run.md), amended 2026-12-24. |
| `well-known-identity.ts` | `GET /.well-known/{openid-configuration,jwks.json,webfinger,nostr.json}`, `POST /oauth/token` | Multi-format identity discovery bridge — OIDC / JWKS / WebFinger / NIP-05 + a working `client_credentials` OAuth2 IdP. |
| `well-known-mcp-registry.ts` | `GET /.well-known/mcp-registry/v0.1/servers[/{name}]` | Surfaces the manifest's upstream catalog under the [MCP Registry](https://modelcontextprotocol.io/registry) OpenAPI shape. Per [ADR-0016](../../docs/adr/0016-cloister-as-private-mcp-registry.md). |
| `published-page.ts` | every page a cache may keep | Writes the pages the three `well-known*.ts` files and `ca-bundle.ts` build: JSON, how long a cache may serve it, an `ETag` that is its SHA-256, and a 304 for a request that names that tag. Per [ADR-0007](../../docs/adr/0007-interlace-substrate.md), amended 2026-12-24. |
| `vault-proxy-route.ts` | `/vault/proxy/{service}/…` | The vault's proxy, `cloister/credential-isolation/v1`: the lease, the service the path names, and then the call. Per [ADR-0024](../../docs/adr/0024-credential-isolation-capability.md). |
| `vault-proxy.ts` | what `vault-proxy-route.ts` answers | The answer to each outcome of a call, the call's record and its metric, the request an audit passthrough sends, and the grammar of the path. Per [ADR-0082](../../docs/adr/0082-one-credential-injection-applied-by-the-vault-as-declared.md). |
| `vault-proxy-credential-store.ts` | what an admitted call is handed to | The interface a store of credentials implements: it holds the credential and makes the request. |
| `vault-service.ts` | read by the declaration's types and the vault's | A vault service as a cluster declares it: the generated type, whose `credentialBinding` names a secret the gateway is given. The route's own type of a service and the vault's are made of it. |
| `vault-do-credential-store.ts` | that interface on workerd and Cloudflare | Hands the call to the vault's Durable Object, which reads the credential, injects it and asks the upstream. Per [ADR-0021](../../docs/adr/0021-per-bundle-vault-instances.md). |
| `receipt-guard.ts` | the record of a call through the vault | Refuses one that holds what `credential-isolation/v1` forbids it to. |
| `bundle-auth.ts` | called by no route yet (threat model §20) | Which bundle a request to the vault is from: notme's token and its proof, checked by notme's SDK, and whether the token grants what the request needs. Per [ADR-0047](../../docs/adr/0047-vault-bundle-identity.md). |
| `bundle-token-verify.ts` | asked by `bundle-auth.ts` | The two rules cloister adds to the SDK's check: which scopes a token grants, and the name the vault knows the bundle by. |
| `oci-registry.ts` | `/v2/*` | OCI Distribution v1.1: anonymous pulls, and pushes that need a lease (`oci:write:<name>`) for each of their requests, the ones that ask how much of an upload has arrived or give it up included ([ADR-0029](../../docs/adr/0029-oci-per-repo-membership-boundary.md), amended 2026-12-25). A blob is sent whole, or the one range of its bytes a client asks for (amended 2026-12-26). Blobs, and what has arrived of an upload, live in BlobStore, and cross to and from it in parts ([ADR-0003](../../docs/adr/0003-content-addressed-bead-store.md), amended 2026-12-25); tags, which repository holds which content, and what each manifest was pushed as, in TrustStore ([ADR-0029](../../docs/adr/0029-oci-per-repo-membership-boundary.md)). Sibling non-MCP tenant on the ADR-0002 substrate. |
| `oci-manifest.ts` | `/v2/*` manifests | Reads what a push says its manifest is, the JSON media type that its `Content-Type`, or the manifest, names, and the contents a manifest of that type names. Its repository's row keeps the type, and every read of the manifest is served as it. The registry takes the manifest once the repository holds the contents. Per [ADR-0029](../../docs/adr/0029-oci-per-repo-membership-boundary.md), amended 2026-12-24 and 2026-12-25. |
| `not-found.ts` | a request the gateway has nothing for | The one 404 the Router, `tenant-dispatch.ts` and `disclosure.ts` answer with, as interlace-spec 0.1.0 §5.3 writes it. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-25. |
| `method-not-allowed.ts` | a path asked by a method no route takes there | The one 405 the Router and `mcp.ts` answer with: `Allow` names the methods the path does take. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-25. |
| `tenant-dispatch.ts` | a tenant's host, or a path beneath its prefix | Which tenant a request is for, by its host or by its path's prefix, where a prefix is looked for in every row whichever matches. The request is relayed to that tenant's gateway. Per [ADR-0030](../../docs/adr/0030-multi-workerd-tenant-isolation.md). |
| `http-proxy.ts` | an `httpProxy` route's path and every path beneath it | Relays to the upstream whose URL its binding holds, with the client's path, less the route's `stripPrefix`, beneath that URL. Runs on Cloudflare alone. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-25. |
| `relay.ts` | a request handed on whole | Sends the request of `tenant-dispatch.ts`, `notme-identity.ts` or `http-proxy.ts` to its peer alone, following no redirect, and gives the peer's answer, or a 502 when there is none, logged with the binding. Each goes on as it came but for the fields of its connection. Per [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended 2026-12-25 and 2026-12-26. |
| `health.ts` | `GET /health` | The gateway is up: a liveness probe's, with no lease. |
| [`CLAUDE.md`](CLAUDE.md) | none | What a change to a route needs to know, the lease gate's rules first: Claude Code loads it once a session works here. |

What the gateway answers a `GET` with here, it answers a `HEAD` with too,
without the content, but for the disclosure
([ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md),
amended 2026-12-24).

## How they compose

```mermaid
flowchart LR
    REQ["incoming HTTP"]
    R["Router<br/>(src/router.ts)"]
    LM["lease-middleware.ts<br/>gateAndVerify"]
    MCP["mcp.ts<br/>(JSON-RPC dispatch)"]
    BCO["bead-create-orchestrator<br/>(cross-DO handoff)"]
    ATC["attested-call.ts<br/>(a record around the call)"]
    DSC["disclosure.ts"]
    WK["well-known*.ts<br/>(discovery surfaces)"]
    OCI["oci-registry.ts"]
    VPX["vault-proxy-route.ts"]
    VDO["the vault's Durable Object"]
    NID["notme-identity.ts"]
    HLTH["health.ts"]
    BE["ToolBackends<br/>(src/manifest/backends/)"]

    REQ --> R
    R --> MCP --> BE
    MCP -->|"is this request admitted?"| LM
    MCP -.->|bead_create only| BCO
    MCP -.->|a tool the route attests| ATC
    R --> DSC --> LM
    R --> WK
    R --> OCI -->|a push| LM
    R --> VPX --> LM
    VPX -->|an admitted call| VDO
    R --> NID
    R --> HLTH
```

The Router asks for no lease. Each lease-gated route runs the lease check
itself, before it does what it is asked to, and says what a request needs of a
lease. Of `well-known-identity.ts`, the token endpoint alone does. Whether the
check enforces is one function's to say for all of them (`resolveLeaseGate`).

## Decisions

- **Why routes are declarative** — manifest-driven, not hand-coded, so a
  consumer can swap tenants without touching cloister source. See
  [ADR-0002](../../docs/adr/0002-edge-router-protocol-agnostic-backends.md)
  and [`manifest/README.md`](../../manifest/README.md).
- **Why path matching uses `URLPattern`** — Web Platform standard,
  workerd-native, no regex maintenance burden. See [`CLAUDE.md`](CLAUDE.md).
- **Why bead-create has its own orchestrator** — it makes a bead in the
  gateway's own store, so the bead can wait, out of sight, for its
  attestation. The store's other tools stay intra-DO, and a call of one that
  writes is attested around the call. See
  [`docs/security/threat-model.md`](../../docs/security/threat-model.md)
  §13.4.
- **Why the auth gate has no bypass** — ADR-0007 amendment 2026-05-08
  explicitly removed `INTERLACE_DEV_BYPASS`. Dev uses real short-lived
  certs minted by notme against a real master.
