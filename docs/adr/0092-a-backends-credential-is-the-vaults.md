---
title: "ADR-0092: a backend's credential is the vault's, which makes its requests"
status: Accepted (2026-12-31)
date: 2026-12-31
tags: [cluster-toml, backends, mcp, vault, credentials, trust-boundary]
tracking-bead: cloister-ca2582
threat_model: docs/security/threat-model.md
relates_to:
  - 0015-mcp-spec-alignment.md
  - 0024-credential-isolation-capability.md
  - 0026-tool-composition-model.md
  - 0051-uds-input-transport.md
  - 0053-lease-gate-authority-resolution.md
  - 0058-vault-credential-source.md
  - 0078-needs-are-declared-once-every-placement-provides-them.md
  - 0082-one-credential-injection-applied-by-the-vault-as-declared.md
  - 0090-the-gateway-runs-what-its-cluster-directory-declares.md
---

# ADR-0092: a backend's credential is the vault's, which makes its requests

## Status

Accepted (2026-12-31). It gives [ADR-0015](0015-mcp-spec-alignment.md)'s
`mcpProxy` backend a second way to its server: through the one path
[ADR-0082](0082-one-credential-injection-applied-by-the-vault-as-declared.md)
gives a credential, with a secret given as
[ADR-0058](0058-vault-credential-source.md) has a deployment give one. Amended
the same day: an input names a vault service too (§6).

## Context

The gateway is an MCP client of the server behind each `mcpProxy` backend, and
it sent that server no credential. The servers this repository's clusters
declare ask for none: each is a program the operator runs beside the gateway.

A server outside the cluster is somebody's service on the internet, and it may
ask its caller for a token. An operator who wanted its tools gave the token to
the harness, which then called the server itself. That call passes no lease and
leaves no receipt, and the program that does what a model asks of it holds the
token.

Under workerd such a server could not be put behind the gateway at all, whether
it asks for a token or not: a workerd config holds no URL
([ADR-0090](0090-the-gateway-runs-what-its-cluster-directory-declares.md) §5),
so `cloister cluster generate` refuses a backend that gives a URL alone.

The vault does this already for a model provider. A
`[[gateway.vaultProxyServices]]` row says where a service's calls go, which
secret goes with them, how it is presented and how often each caller may call
([ADR-0024](0024-credential-isolation-capability.md), ADR-0058), and the vault's
Durable Object makes the request (ADR-0082). A backend had no way to ask it.

## Decision

### 1. The backend names a vault service

```toml
[[gateway.vaultProxyServices]]
name = "tickets"
upstreamBaseUrl = "https://mcp.tickets.example/mcp"
credentialBinding = "TICKETS_TOKEN"
injection = "authorizationBearer"
rateLimitPerMinute = 60

[[routes.mcp.backends]]
name = "tickets"
handlesPrefix = "tickets_"
kind = "mcpProxy"

[routes.mcp.backends.mcpProxy]
vaultService = "tickets"
dynamicTools = true
stripPrefix = "tickets_"
```

`vaultService` stands in place of `serviceBinding` and `urlBinding`, on both
deployment paths. The server's URL, the secret, how it is presented and the rate
are the service's to say, and the backend repeats none of them. So where a
credential goes is said once, beside the name of the binding that holds it
(threat model W.17).

A declaration is refused, by `cloister cluster generate` and by a gateway as it
starts, where a backend

- gives `vaultService` and either of the other two;
- names a service the gateway does not declare;
- names one with no `credentialBinding`. The vault would look for a credential
  it stored for the caller, and nothing stores one (ADR-0058).

### 2. The vault makes each of the backend's requests

That is a tool's call, the listing of the server's tools, `server/discover`, the
`initialize` handshake, a notification, and the gateway's answer to a request
the server makes of it. The gateway writes each message as it writes one for any
MCP server, and hands it to the vault's Durable Object, which adds the
credential, sends it and returns the answer. The vault alone reads the
credential: the backend, its caller and the gateway's log never have it.

The gateway is given the secret as it is given every service's: by its placement
or by `wrangler secret put` in a deployment (ADR-0058), and by the checkout's
`.env.local` under `task dev` and in a `cloister run`, which itself decides the
one its harness uses ([ADR-0042](0042-turnkey-harness-dev-run.md), amended
2026-12-31).

A message is POSTed to the service's `upstreamBaseUrl` as declared, with nothing
appended. A caller chooses a tool and its arguments. The method, the URL and the
headers are the gateway's.

### 3. Naming the service admits the backend, and no peer

`defaultAllowedSubs` lists the peers that may use a service by the vault's own
route, `/vault/proxy/<service>`, where the caller writes the request. A backend
is admitted by the declaration that names the service: it asks by a name of its
own, `backend:<name>`, and the vault is handed the service with that caller as
the one it admits. So a service that only a backend uses admits no peer, and its
credential serves the backend's tools alone.

Who may call such a tool is asked as it is of every tool: by a lease whose scope
covers it. With the lease gate open (dev mode with no authority,
[ADR-0053](0053-lease-gate-authority-resolution.md)) a call names no peer. The
vault's route refuses every call there, and a tool of such a backend is refused
there too, though its tools are listed.

### 4. A request counts for whoever causes it

The vault bounds the calls each subject has in flight and the calls it makes,
and holds each caller of a service to the service's declared rate (ADR-0082). So
each of a backend's requests says who it is made for.

- **A peer**, by its lease: a call of a tool, and all that the call needs. That
  is a session with the server where none is held, another where the server
  refuses the call in the one that is, and what the gateway answers the server
  inside the call. The notice that the peer's roots changed counts for it too,
  since it can send one as often as it likes. The vault is the one the gateway's
  vault route names (`bundleIdName`), so a peer has one budget by either way.
- **The backend**, by its name: the listing of the server's tools, each page of
  it, with the session it may need. Every client shares a listing, and one that
  succeeds is kept for a minute, so no client can have it asked for more often.
  One that fails is asked for again at each client's `tools/list`, so from then
  until one succeeds it counts for the peer that lists, where a lease names one.

What one peer has spent then refuses no other:

- A session serves every peer's calls, whoever it was opened for. The one held
  stays in use until another is open (ADR-0015, amended 2026-12-31), so a peer
  that can have none opened takes none from the others.
- Requests that need a session, or a listing, at the same time share one
  (ADR-0006, amended 2026-12-31). Where the vault refuses it for the budget of
  the peer it was begun for, each of the others begins its own.

Each backend counts by itself. The tool groups of one server are a backend each
and list at once, and one budget between them could leave some without their
tools.

A request made for a peer writes the receipt and the metric that one by the
vault's route writes. One made for the backend has no peer to name in a receipt,
so it writes the metric alone.

### 5. What a client is told

- **The server answered:** its answer is read as any MCP server's is, a refusal
  of the credential among them (`upstream returned HTTP 401`).
- **The vault sent nothing:** the client is told so, and is not told that the
  server refused. A caller that has spent its budget or the service's rate is
  told when to try again. Any other reason is the operator's to mend, a secret
  that is not given for one, and the gateway's log names it. Nothing was asked
  of the server, so the gateway does not ask again, and takes nothing from it of
  the server's session or the revision of MCP it speaks.
- **No answer came:** the client is told what it is of any server that gives
  none.

### 6. An input names one too (amended 2026-12-31)

```toml
[inputs.tickets]
ref = "https://mcp.tickets.example/server.json"
vaultService = "tickets"
```

An input's backends come from its `server.json`
([ADR-0026](0026-tool-composition-model.md)), and the input says how they are
reached: by a service binding, by a URL, or at a unix socket
([ADR-0051](0051-uds-input-transport.md)). None of the three gives its server a
token, so a server outside the cluster that asks for one was declared by hand,
even where it publishes a `server.json`.

`vaultService` stands in place of an input's `serviceBinding` and `urlBinding`,
as it does of a backend's. `cloister cluster resolve` writes it into each
backend the input brings, and each is then the backend `cluster.toml` would
declare by hand. So all of the above holds of it as it stands.

**Which service it is, is the operator's to say, and nobody else's.** A
`server.json` is its tool's author's, and a credential is spent on what its
tools are called for. The resolver reads no service from one, nor the URL it
gives for its server (`remotes`): the credential goes where the service's row
says. A lock whose backends name a service that `cluster.toml` does not name for
their input is refused, as one that names another binding is (ADR-0026, amended
2026-12-27).

Every command that reads a `cluster.toml` refuses one whose input names a vault
service and

- gives a `serviceBinding`, a `urlBinding` or a `uds` connection beside it;
- names one the gateway does not declare, or one with no `credentialBinding`, as
  a backend that does is refused (§1);
- runs in a bundle of the cluster. The gateway reaches a bundle by a connection,
  whose binding is the input's `serviceBinding`, and the vault does not send a
  credential there ("What is still open").

The refusal names the input, which is what the operator wrote, and comes before
anything is fetched.

## What holds it

- `test/manifest/vaulted-upstream.test.ts` runs a backend through the vault's
  Durable Object against a server that asks each request for its token: the
  server is sent what a backend at its URL sends, and the token, and nothing the
  client or the log is given holds it. A request counts for its peer or for its
  backend, as §4 has it, and what one peer has spent refuses no other. A peer
  gets no use of the service by the vault's route, and a refusal of the vault's
  is told apart from the server's.
- `test/manifest/declaration.test.ts` and `test/manifest/runtime.test.ts` hold
  what a declaration is refused for.
- `cli/test/cluster/gateway-config.test.mjs` holds that the render takes such a
  backend, and `cli/test/cluster/vault-credentials.test.mjs` that a command says
  so where its service has no credential.
- `test/routes/vault-proxy-dev-mode.test.ts` calls a tool of such a backend with
  a run's certificate, and `cli/test/harness/backend-credentials.test.mjs` holds
  what a run says of a service it has no credential for.
- `cli/test/cluster/input-connection.test.mjs` holds what an input that names a
  service is refused for, and `cli/test/cluster/resolve-inputs.test.mjs` that
  its backends name the service and that a `server.json` names none.
  `cli/test/cluster/cluster-lock.test.mjs` holds that a lock names no other, and
  `cli/test/cluster/emit-gateway.test.mjs` that the backend rendered for the
  input is the one `cluster.toml` would declare by hand.
- `lint:binding-parity` reads the two ways as two types
  (`src/manifest/types.ts`), so a backend that names no vault service is still
  held to a name on each path that serves it.

## What is still open

- **A server that asks for no credential**, outside the cluster, under workerd.
- **A server inside the cluster that asks for one**, as ley-line-open's daemon
  does unless it is told not to. The vault sends a credential over TLS alone
  (`upstreamBaseRefusal`, `vault/src/inject.ts`), and such a server is reached
  at its connection's address, over plain HTTP.
- **A credential that is renewed**, as a sign-in that ends in a short-lived
  token gives: the vault sends the secret the deployment gave.
- **A credential for each peer** waits on the vault's own store (ADR-0058).

## Alternatives considered

- **The credential's binding and injection on the backend.** The same five facts
  would be declared in two shapes, and what holds a service's row (its base, its
  binding's kind, that no secret of the gateway's own is sent) would be held
  twice.
- **Passing on a token the client sends.** The harness would hold it, and an
  upstream would be sent a credential of its caller's, which only an audit
  passthrough does (threat model W.3).
- **A process that holds the token and relays**, as
  [ADR-0091](0091-a-port-served-on-loopback-alone-is-presented-by-its-placement.md)'s
  relay does a loopback port. It is one more holder of the secret, and it knows
  no peer: what the vault counts and records for each would be lost.
- **The server's URL from its `server.json`** (`remotes`), with an input giving
  the secret's binding alone. Where the credential goes would then be the tool's
  author's to say, and the next version of the document could move it.
- **The credential on an input's connection** (`vaultSlice`, ADR-0051 §1),
  beside a transport and an endpoint. A service's row says all three already,
  with the rate its callers are held to, so an input names the row whole.
- **Counting a session for the backend**, since every peer's calls share it. A
  peer whose calls the server refuses has another opened for each, and would
  spend what the listing, and every other peer's session, is asked for with.
- **Counting each listing for the peer that asks for it.** The declared rate is
  each peer's, and a listing may take several requests, so a peer would be
  refused calls for having listed the tools that every client is then given.
