# Wire an MCP client to cloister

Cloister exposes a single MCP endpoint at `/mcp` — JSON-RPC in an HTTP
`POST`, answered in that response (the Streamable HTTP transport). It sends
no message a client did not ask for, so it offers no stream, and a `GET` is
answered 405. An MCP-compatible client connects to it the way it connects to
any other MCP server, with one difference: every request carries a lease, a
signature by a certificate the cluster's authority issued
([Auth](#auth-every-call-carries-a-lease)). A client that cannot sign goes
through the harness shim, which signs for it.

This doc covers:
- The three ways cloister is reachable (local single-worker, local cluster,
  hosted) and what URL to point at in each.
- Client configuration snippets for the most common clients.
- The lease every call carries, and how a client sends one.
- Common failure modes and how to read them.

## TL;DR

```jsonc
// .mcp.json (or per-client equivalent)
{
  "mcpServers": {
    "cloister": {
      "transport": "http",
      "url": "http://127.0.0.1:8799/mcp"
    }
  }
}
```

Start cloister with `task dev` (Path A in [GETTING-STARTED.md §4](../../GETTING-STARTED.md#4-run-cloister-locally)),
start the harness shim in front of it with a program that prints a
certificate under its trust root ([Auth](#auth-every-call-carries-a-lease)),
and restart your client. Its tool list holds `bead_*`, which the gateway serves
itself, and the tools of each upstream that runs where the gateway asks it
([What tools are exposed](#what-tools-are-exposed)).

For the ART tool runbook (`mache` and `rosary` / `rsry`), see
[`docs/deployment/secure-art-tools.md`](../deployment/secure-art-tools.md).

## Pick the right URL

| Where cloister is running | URL the client uses |
|---|---|
| `task dev` (wrangler dev, single worker, local) | `http://localhost:8787/mcp` |
| `task serve:local` (workerd on this machine, serving the cluster directory's `gateway/`) | `http://localhost:8787/mcp` |
| `task cluster:up` (every bundle `cluster.toml` places, in containers) | `http://localhost:8787/mcp` (cloister-router is the public face) |
| `pnpm exec wrangler deploy --config wrangler.toml` (Cloudflare Workers production, serving the `gateway/gateway.json` that `task cluster:toml` last wrote) | `https://<your-subdomain>.<account>.workers.dev/mcp`, once `ALLOWED_HOSTS` in `wrangler.toml` holds that host ([GETTING-STARTED.md §10](../../GETTING-STARTED.md#10-hardening-for-prod)) |
| `task image:run` (self-hosted OCI image, serving the cluster directory's `gateway/`) | `http://localhost:8787/mcp`, and from another machine a tunnel's own URL: see [`docs/deployment/off-platform-peers.md`](../deployment/off-platform-peers.md) for the CF Tunnel / WARP shape |

A client that signs its own requests points at one of these. One that does
not points at the shim, `http://127.0.0.1:8799/mcp`, which forwards each
request to the gateway whose origin its `CLOISTER_BASE_URL` names, such as
`http://localhost:8787`.

Each way of running it on your own machine listens on that machine's loopback
alone, the port `task image:run` publishes included
([ADR-0078 §5](../adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
For a client on another machine, run a tunnel beside it (CF Tunnel, Tailscale,
etc.), name the tunnel's hostname in `ALLOWED_HOSTS`, and give it to the client:
a gateway answers to its own names alone
([ADR-0002](../adr/0002-edge-router-protocol-agnostic-backends.md), amended
2026-12-26).

## Client snippets

### Claude Code

Project-level `.mcp.json` at the repo root (auto-discovered):

```jsonc
{
  "mcpServers": {
    "cloister": {
      "transport": "http",
      "url": "http://127.0.0.1:8799/mcp"
    }
  }
}
```

User-level — add to `~/.claude.json`'s `mcpServers` block.

Restart the Claude Code session to pick up the change. Verify with
`claude mcp list` if the CLI is on your PATH.

### Cursor / Continue / other Claude-API MCP clients

Same shape — point at `http://127.0.0.1:8799/mcp` with the client's
Streamable HTTP transport, in whatever its MCP block is called. The legacy
HTTP+SSE transport is deprecated. The MCP protocol is client-agnostic; only
the config-file location differs.

### Raw curl (sanity check before wiring a client)

```sh
# List tools, through the shim
curl -s -X POST http://127.0.0.1:8799/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq '.result.tools[].name'
```

Sent straight to `:8787`, the same request carries no lease, and the gateway
answers HTTP 401 with JSON-RPC error `-32001`. Through the shim you should see
`bead_create`, `bead_search`, `lsp_hover`, `mache_get_overview`,
`rsry_status`, … An upstream that gives the gateway no tool list is left out of
it (see [GETTING-STARTED.md §6](../../GETTING-STARTED.md#6-wire-upstreams-only-what-you-need)).

## Auth: every call carries a lease

The gateway checks a lease on every `POST /mcp`
([ADR-0053](../adr/0053-lease-gate-authority-resolution.md)). The check is off
in one configuration only: `CLOISTER_MODE=dev` with no authority key, neither
`DEV_CA_MASTER` nor `INTERLACE_ROOT_PUBKEY`. Every other configuration
enforces it, and one with no authority key refuses every call with `-32005`
(CA bundle unavailable). Unsetting `INTERLACE_ROOT_PUBKEY` does not turn the
check off.

A client signs each request with a certificate the authority issued for a key
of the client's own:

| Header | Value |
|---|---|
| `Authorization` | `Signet <certificate>`, the certificate's DER in base64url |
| `X-Signet-Sig` | an Ed25519 signature by the certificate's key over `<method>\n<URL>\n<timestamp>\n<nonce>\n<body>`, in base64url |
| `X-Signet-Ts` | the timestamp signed, in Unix milliseconds, in decimal |
| `X-Signet-Nonce` | at least 16 random bytes in base64url, used once |

Each base64url value is written without padding, and the timestamp as
`String` writes an integer: no sign, point, exponent or leading zero. The
gateway reads each header only so and refuses any other text with `-32001`,
naming what it refused (`missing_required_header`, `malformed_nonce`,
`malformed_ts`, `malformed_sig`, `malformed_cert`), as LLO's
credential-isolation/v1 reference validator does. The signed bytes are
`canonicalRequestBytes` in
[`src/wire/lease-envelope.ts`](../../src/wire/lease-envelope.ts),
with the timestamp as the header writes it and the nonce in base64url. A `tools/call`
needs a certificate whose scope covers `tool:<tool>:<repo>`, each value written
as the scope grammar writes it (`tool:<tool>:*` covers the tool's every
repository), and every other request, a notification included, needs a valid
certificate alone
([interlace-spec 0.2.0-draft SCOPES.md](../../interlace-spec/0.2.0-draft/SCOPES.md)
§4.1). See:

- [ADR-0007 (Interlace substrate)](../adr/0007-interlace-substrate.md) — the lease + attestation + discovery design.
- [docs/security/threat-model.md §13.2](../security/threat-model.md) — the "silence is evidence" invariant the lease chain provides.
- The lease-mint flow in [notme/README](https://github.com/agentic-research/notme) — how a client gets a certificate.

A client that cannot sign can send its requests through the harness shim
([src/harness-shim](../../src/harness-shim/README.md)). The shim takes what a
program on its machine sends it by a loopback name, so a client that runs in a
web page cannot use it. It forwards a request on `/mcp` or a vault proxy path,
and answers any other itself
([What it forwards](../../src/harness-shim/README.md#what-it-forwards)). It
signs each request it forwards with a certificate printed by the program
`HARNESS_SHIM_CERTIFICATE_COMMAND` names
([Run it](../../src/harness-shim/README.md#run-it)), so point the client at
`http://127.0.0.1:8799/mcp`. It relays a 2xx answer on `/mcp` once the
receipt the gateway signs for it verifies against the key it is given,
`HARNESS_SHIM_RECEIPT_KEY`, and names the actor it is given,
`HARNESS_SHIM_RECEIPT_ACTOR_FP`, and answers one without a valid receipt with 502
([What it checks](../../src/harness-shim/README.md#what-it-checks)), keeping
each receipt that verifies in the file `HARNESS_SHIM_RECEIPT_LOG` names
([What it keeps](../../src/harness-shim/README.md#what-it-keeps)).
`cloister run` starts one for its agent, with the run's certificates, its
authority's receipt key and a file of the run's own to keep receipts in.
[`cloister receipts verify`](../reference/cli.md#cloister-receipts-verify)
checks a file of kept receipts at any later time.

## Common failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `connection refused` on `/mcp` | Nothing serves at that port: cloister, or the harness shim the request goes through, isn't running | `task dev` serves cloister at 8787 or ends saying why it cannot, and `task cluster:up` starts the cluster; for the shim, [its README](../../src/harness-shim/README.md#run-it) |
| `tools/list` leaves out an upstream's tools (`lsp_*`, `mache_*`, `rsry_*`) | The upstream gave no tool list when the gateway asked it for one. The gateway's log says why (`"target":"mcp_proxy","op":"list_tools"`) | Start it where the gateway asks it ([GETTING-STARTED.md §6](../../GETTING-STARTED.md#6-wire-upstreams-only-what-you-need)): under `task dev` that is the URL `wrangler.toml` gives its backend's `urlBinding`, and on workerd the address the placement gives its `serviceBinding`. A backend that names a vault service needs that service's secret too ([§10](../../GETTING-STARTED.md#10-hardening-for-prod)) |
| HTTP 404 at every path, with 256 zeros | The client asks by a host that is none of the gateway's names: it answers to `localhost`, an IP address, the name its placement gives it and the hosts its operator names | Name the host the gateway's log gives (`"target":"router","op":"name"`) in `ALLOWED_HOSTS` ([GETTING-STARTED.md §10](../../GETTING-STARTED.md#10-hardening-for-prod)) |
| HTTP 401 with JSON-RPC error `-32001` | The request carries no lease: the client sent it straight to the gateway | Send it through the harness shim, or sign it ([Auth](#auth-every-call-carries-a-lease)) |
| HTTP 403 with JSON-RPC error `-32000`, "a web page asked, and ALLOWED_ORIGINS does not name its origin" | The client runs in a web page, or in an application whose window is one, and its browser wrote the page's origin on the request | Name the origin the gateway's log gives in `ALLOWED_ORIGINS` ([GETTING-STARTED.md §10](../../GETTING-STARTED.md#10-hardening-for-prod)). The page needs a lease as every client does |
| HTTP 503 with JSON-RPC error `-32005` | The gateway has no CA bundle to check a lease against: it was given no authority key, or one the authority no longer signs with, or the authority does not answer. Its log says which | Give it the authority's current public key as `INTERLACE_ROOT_PUBKEY` ([GETTING-STARTED.md §10](../../GETTING-STARTED.md#10-hardening-for-prod), [ADR-0053](../adr/0053-lease-gate-authority-resolution.md)) |
| HTTP 403 `shim_not_a_loopback_name` from the shim | The client calls the shim by another name than `127.0.0.1`, `localhost` or `[::1]`, as a client in a container calls its host | Run a shim beside the client, and point the client at `http://127.0.0.1:8799/mcp` |
| HTTP 403 `shim_sent_by_a_page` from the shim | The client runs in a web page: a browser wrote `Origin` or `Sec-Fetch-Site` on its request | Use a client that sends its requests itself ([What it forwards](../../src/harness-shim/README.md#what-it-forwards)) |
| HTTP 502 `shim_receipt_refused` from the shim | The gateway's answer carries no receipt, or one that does not verify against the shim's key, epoch and fingerprint (`reason` says which) | Have the gateway sign receipts, and give the shim the key and epoch it signs with and, where the gateway names an actor, the actor's fingerprint, without which `reason` is `actor_fp mismatch` ([What it checks](../../src/harness-shim/README.md#what-it-checks)) |
| HTTP 500 `shim_receipt_not_kept` from the shim | The shim could not write a receipt to the file `HARNESS_SHIM_RECEIPT_LOG` names (its stderr names the system's error, such as `ENOSPC`), and answers every later one so until it is restarted | Free the disk or mend the file, then restart the shim ([What it keeps](../../src/harness-shim/README.md#what-it-keeps)) |
| HTTP 503 `shim_receipt_key_unset` from the shim | The shim was given no receipt key | Set `HARNESS_SHIM_RECEIPT_KEY` ([Run it](../../src/harness-shim/README.md#run-it)) |
| HTTP 502 `bad gateway` on `/identity/*`, or a 503 from `wrangler dev` | notme isn't listening where the gateway reaches it | `cd ../notme/worker && wrangler dev --port 8788` (GETTING-STARTED.md §6b), the address `task serve:local` gives `cloister.NOTME`; run standalone, only `/identity/*` fails |
| JSON-RPC error `-32603`, `upstream unreachable: …` | Nothing answers where the gateway asks the tool's upstream | As the row on `tools/list` says |

## What tools are exposed

| Tools | From | What they do |
|---|---|---|
| `bead_*` | The gateway's own store | Beads (work items), kept by repository: create, update, search, list, close and comment on one ([bead-mcp](../tenants/bead-mcp.md)) |
| `mache_*` | mache | Structural code search: overview, call graphs, definitions, diagrams ([mache-mcp](../tenants/mache-mcp.md)) |
| `rsry_*` | rosary | Beads in rosary's own store, dispatch, workspaces, threads, decades and pipelines ([rosary-mcp](../tenants/rosary-mcp.md)) |
| `lsp_*`, `status`, `query`, `propose` and more | ley-line-open's daemon | A parsed source tree, language-server queries by position, and writes of files ([llo-mcp](../tenants/llo-mcp.md)) |
| `get_board` and more | canonical-hours | Its board, and its ticks ([canonical-hours-mcp](../tenants/canonical-hours-mcp.md)) |

The root `cluster.toml` declares these. The gateway's own tools are always
listed, and an upstream's once it answers. `tools/list` gives each tool's input
schema: the gateway's own from `src/tool-schemas/`, and an upstream's as the
upstream gives it. The schema is the contract, so a client reads it rather than
write a tool's arguments down.

## Registry discovery — enumerate cloister's upstream surface

Cloister implements the [MCP Registry OpenAPI](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/openapi.yaml)
read surface (ADR-0016) under `/.well-known/mcp-registry/`. Clients that
already know how to consume an [MCP Registry](https://modelcontextprotocol.io/registry/about)
can list cloister's tenants programmatically without bespoke integration.

### List servers

```sh
curl -s http://localhost:8787/.well-known/mcp-registry/v0.1/servers | jq
```

Response shape (per the OpenAPI spec):

```jsonc
{
  "servers": [
    {
      "server": {
        "$schema": "https://modelcontextprotocol.io/schemas/draft/2025-12-01/server.schema.json",
        "name": "art.agentic-research/cloister/rosary",
        "description": "rosary (rsry_* tools) — proxied through cloister, dynamic tools",
        "version": "0.0.0",
        "remotes": [
          { "type": "streamable-http", "url": "http://localhost:8787/mcp" }
        ]
      },
      "_meta": {
        "io.modelcontextprotocol.registry/official": {
          "id": "cloister:art.agentic-research/cloister/rosary",
          "publishedAt": "1970-01-01T00:00:00Z",
          "updatedAt":   "1970-01-01T00:00:00Z",
          "isLatest":    true,
          "status":      "active"
        },
        "art.cloister/v1": {
          "capabilities": ["cloister/credential-isolation/v1"]
        }
      }
    }
    // … one for each backend that reaches an MCP server
  ],
  "metadata": { "count": …, "nextCursor": null }
}
```

A server's name is its backend's, beneath `art.agentic-research/cloister/`. An
upstream whose tools are declared in groups has a backend for each group, so
mache is several servers here (`…/navigation`, `…/callgraph`, `…/mache/lsp`,
and the rest).

### Fetch one server

```sh
curl -s "http://localhost:8787/.well-known/mcp-registry/v0.1/servers/art.agentic-research/cloister/rosary" | jq
```

Returns the same envelope object for the named server, or 404 if unknown.
The 404 body is constant-shape — clients shouldn't gate on body content
beyond `error: "not_found"`.

### Client wiring

The Registry endpoint tells you *what* tenants cloister proxies; the
`/mcp` endpoint is where you actually call them. Typical flow:

1. `GET /.well-known/mcp-registry/v0.1/servers` to enumerate the
   upstream catalog at startup.
2. Configure your MCP client to point at `/mcp` (per "Pick the right
   URL" above).
3. Ask `tools/list` on `/mcp`: one list of every backend's tools, each by the
   name the gateway takes a call of it under (`mache_*`, `lsp_*`, `reparse`).

### What's exposed and what isn't

Only externally-shaped backends appear in the Registry surface:

- **`mcpProxy`** (mache, ley-line-open, …) — yes
- **`leylineNet`** (companion-mediated upstreams) — yes
- **`durableObject`** (the gateway's own store) — no, intra-cluster
- **`serviceBinding`** (a Worker bound to the gateway) — no, workerd Fetcher binding
- **`udsForward`** (a same-host Unix socket) — no

This matches the spec's intent: a Registry entry should be something a
host application could *reach* with the right network placement, not an
implementation detail of the proxy.

## Where to go from here

- [`GETTING-STARTED.md`](../../GETTING-STARTED.md) — full local-dev walkthrough.
- [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) — what the components are and how they fit.
- [`docs/security/threat-model.md`](../security/threat-model.md) — auth model in detail; what a lease proves.
- [`docs/adr/0016-cloister-as-private-mcp-registry.md`](../adr/0016-cloister-as-private-mcp-registry.md) — registry-surface design.
- [`interlace-spec/0.1.0/`](../../interlace-spec/0.1.0/README.md) — vendor-neutral wire spec if you're building a non-cloister implementation.
