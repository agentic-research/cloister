---
title: "ADR-0082: One credential injection, applied by the vault as declared"
status: Accepted (2026-11-21)
date: 2026-11-21
tags: [vault, credentials, credential-isolation, injection, trust-boundary, conformance, egress]
tracking-bead: cloister-7c9312
threat_model: docs/security/threat-model.md
relates_to:
  - 0013-slice-grant-enforcement.md
  - 0021-per-bundle-vault-instances.md
  - 0024-credential-isolation-capability.md
  - 0040-harness-in-cloister.md
  - 0058-vault-credential-source.md
  - 0081-cloister-is-a-core-drivers-and-features.md
external_refs:
  - ley-line-open:docs/adr/0046-connection-broker.md
  - ley-line-open:rs/ll-core/schema-spec/credential-isolation/v1/wire/injection-strategies.md
---

# ADR-0082: One credential injection, applied by the vault as declared

## Status

Accepted (2026-11-21). The owner made two decisions: a credential is injected
in exactly one place, and that is solved properly now, with an egress boundary
(the north star, below) as where it goes next. The design in Decision is the
implementer's.

Amended 2026-12-20, below: what an upstream base is, and one function that
writes an upstream's URL. Amended 2026-12-21, below: a request to an
upstream follows no redirect, and one function says which headers it
carries. Amended again 2026-12-21, below: the upstream's answer returns as
it was written, and what the vault refused is told apart from what the
upstream answered. Amended 2026-12-23, below: the vault's Durable Object is
the one path a call that needs a credential takes, and it applies each
service's declared rate. Amended again 2026-12-23, below: a caller that goes
away stops the vault's request to the upstream. Amended 2026-12-28, below:
what a service may be named is one rule, and the vault's library holds what
the gateway calls.

## Amendment 2026-12-20 — what an upstream base is, is one rule, and one function writes an upstream's URL

**A function said which upstreams a credential may be sent to, two test
files ran it, and nothing called it.** §2 below holds a credential to the
upstream it was stored for. It does not say what an upstream may be. Reading
the code for that, once [ADR-0013](0013-slice-grant-enforcement.md)'s
amendment of this date had given the gateway TLS under workerd, found three
things:

- **The check was dead.** `validateUpstreamUrl` (`vault/src/vault.ts`)
  refused an upstream that was not `https://`, one that held a username or a
  password, and one whose host was an address, `localhost`, a name ending
  `.internal`, or a name with no dot. `vault-security.test.ts` and
  `vault-adversarial.test.ts` ran it over lists of URLs. No code that
  declares, stores or requests an upstream called it. It came with the vault
  library (`vault/NOTICE`), and §4 below deleted the handler that came with
  it.
- **The declaration admitted `http://`.** The declaration's reader
  (`src/manifest/vault-proxy-services.ts`) took `http:` or `https:`, with any
  host, and a username and a password. Before ADR-0013's amendment the
  gateway could ask for no `https://` URL under workerd, so `http://` was the
  one scheme that worked there. Every declaration this repository ships
  writes `https://`.
- **A second function wrote an upstream's URL, and left the query out.** The
  audit passthrough ([ADR-0040](0040-harness-in-cloister.md)) built its own
  from the base and the path. A call for `/v1/messages?beta=true` reached the
  upstream as `/v1/messages`. The same call with a vaulted key kept its query
  (§1).

### Decision

**What an upstream base is, is one rule: `upstreamBaseRefusal`
(`vault/src/inject.ts`).** An upstream base is an `https://` URL with no
username or password, no query and no fragment, written as a URL parser
writes it.

- *`https://`.* A credential is sent there, so it goes over TLS or not at
  all. Under workerd the server is then held to a certificate the place
  trusts (ADR-0013, amended this date).
- *No username or password.* That is a credential written where nothing
  seals it, and a second way for one to reach an upstream beside the
  injection.
- *No query and no fragment.* The URL of a call is the base with the call's
  path and query appended. After a `?` the path would be read as part of a
  query, and after a `#` it would be dropped. The reader refused both
  already, except a `?` or a `#` with nothing after it.
- *As a parser writes it.* The URL is built from the base as written, and
  two bases are compared as written (§2, `sameUpstream`). A base in another
  spelling, such as a host in capitals, a default port or a `..` segment,
  would be requested at one URL and compared as another. The refusal says
  how to write it.

**The rule is applied where a base is declared and where one is stored.**
The declaration's reader holds `upstreamBaseUrl` to it, so `cloister cluster
generate` refuses the declaration, and the gateway refuses to start on one
written by hand. The vault holds the upstream a credential is stored for to
it (`validateCredentialPayload`, which `putCredential` runs), so no
credential is stored for an upstream no declaration can name. A refusal
repeats nothing of a base until the base is known to be an `https://` URL
with no username and no password: one written with a password, or with no
scheme before one, would put it in a log. So a refusal names no scheme, and
only the last part's says how to write the base.

**The rule does not read which addresses a host names, and the function
that read hosts is deleted.** What `validateUpstreamUrl` refused beyond the
rule was hosts, by their spelling. A spelling does not say what a name
resolves to, and the function's own comment left names to the platform:
"DNS rebinding is mitigated by CF Workers' fetch() which blocks private IPs
at the network level". Which addresses a request may reach is decided where
the request is made, on the address it is made to, after any lookup:

- *Under workerd*, what the gateway requests with no binding goes to
  `internet`, which allows public addresses and no other, and Inv 22 holds
  every rendered config to that (ADR-0013, amended this date).
  `lint/test/workerd-outbound-addresses.test.mjs` asks the pinned workerd,
  through that service as the config writes it, for each address the deleted
  tests listed and for a name that resolves to a local one. Every way of
  asking fails, and workerd dials nothing.
- *On Cloudflare* the request is made on Cloudflare's network, by its rules.
  Nothing in this repository runs there, and this ADR says nothing of it.

So the rule admits an upstream at a private address, and under workerd no
request reaches one.

**One function writes an upstream's URL: `upstreamUrl`
(`vault/src/inject.ts`).** It is §1's first bullet: the base with trailing
slashes trimmed, the parsed path, and the caller's query byte for byte. The
injection calls it and so does the audit passthrough, which now sends the
query the caller sent. It refuses a path that is neither empty nor begins
with `/`, a query that is neither empty nor begins with `?`, and a URL that
is not at the base or beneath it. The last is asked of a URL parser, since a
parser is what reads the URL when the request is made: it resolves a `..`
segment however the segment is spelled (`%2e%2e`, a backslash before it, a
tab inside it), so no spelling of one is listed. A caller therefore chooses
the path and the query of a request, beneath the declared base, and never
its host. Before, the host held by each caller's care, and the base's own
path by the route's parse of the request, which resolves `..` before a path
reaches either caller.

### Each case the deleted tests listed

| What `validateUpstreamUrl` refused | What holds it now |
|---|---|
| a scheme other than `https://` | the rule, where a base is declared and where one is stored |
| a username or a password | the rule |
| an address that is not public, however written: loopback and its shorthands, the private ranges, link-local (a cloud's metadata address), each as an IPv4 address written in IPv6 | workerd, at the dial (Inv 22, `lint/test/workerd-outbound-addresses.test.mjs`). A host written as a shorthand is refused by the rule too, which says how a parser writes it |
| `localhost`, a name ending `.internal`, a name with no dot | workerd, on the addresses the name resolves to. The test asks for `localhost`, the one name every machine resolves to a local address |
| a public address written as a literal | nothing: the rule admits it. The operator declares it, and TLS holds the server to a certificate for that address |

### What holds it

- `vault/src/__tests__/vault-security.test.ts` ("an upstream base") holds
  each part of the rule, that a refusal repeats neither a username nor a
  password, written with a scheme or without one, and that the rule says
  nothing of addresses.
- `test/manifest/vault-proxy-services.test.ts` holds the reader to the rule's
  words, and `cli/test/cluster/emit-gateway.test.mjs` has `cloister cluster
  generate` refuse a declaration for each part.
- `test/vault-store.test.ts` has the vault's Durable Object refuse to store a
  credential for an upstream the rule does not admit, and store nothing. It
  also has it answer a path that climbs out of the base with a 400 that says
  why.
- `vault/src/__tests__/vault-adversarial.test.ts` runs hostile paths and
  queries through `upstreamUrl` and through the injection: the request is
  made at the base or beneath it, a path that climbs out of the base is
  refused however its `..` is spelled, and a path or query without its first
  character is refused.
- `test/routes/vault-proxy-dev-mode.test.ts` holds the passthrough: the
  upstream is sent the path and the query the caller sent, at the declared
  origin whatever the path, and a path that climbs out of the base is
  refused with nothing requested.
- `lint/test/workerd-outbound-addresses.test.mjs` holds the addresses. Two of
  its three tests watch workerd's system calls, which CI requires.

### What is still open

- **Cloudflare.** Which addresses a Worker's request may reach there is
  Cloudflare's to say, and no test here asks it.
- **An upstream of a deployment's own.** One at a private address has no
  declared way to be reached under workerd, as one signed by a private
  authority has none to be trusted (ADR-0013, "What is still open"). Inv 22
  refuses a wider allow list. Either is a field of the declaration, and a
  decision of its own.
- **The rest of the vault library.** `vault/src/vault.ts` still exports
  functions that only its own tests call (`storeCredential`,
  `getCredential`, `deleteCredential`, `listServices`,
  `validateServiceName`): the Durable Object and the route do each
  themselves. Whether they stay is the divergence plan's
  (`cloister-9ad9eb`). *Decided 2026-12-28, below.*

## Amendment 2026-12-21 — a request to an upstream follows no redirect, and one function says which headers it carries

**§2 holds a credential to the upstream it was stored for, and holds the URL
a request is made at. Two things the request carries were not held.**

- **Where a redirect leads.** A fetch follows a redirect unless its request
  says otherwise, and no request to an upstream said otherwise: the vault's
  Durable Object, the audit passthrough and the route's in-memory path each
  left the default. Following one makes the request again at the address the
  response names, with the request's headers, and after a 307 or a 308 with
  its body. That address is the upstream's to choose, not the declaration's.
- **Which headers.** The injection dropped the caller's hop to the gateway
  (`STRIPPED_HEADERS`). The audit passthrough
  ([ADR-0040](0040-harness-in-cloister.md)) kept its own list, of the lease
  and `Host`, so what the platform says of the hop (`CF-Connecting-IP`,
  `X-Forwarded-For`, `X-Real-IP`, `X-Client-Cert`) and the hop-by-hop fields
  reached the upstream. Neither list had `Proxy-Authorization` or
  `Proxy-Connection`, nor a field the caller's `Connection` names.

### Decision

**A request to an upstream follows no redirect.** `outboundRequest`
(`vault/src/inject.ts`) makes the `Request` for every request to an upstream,
the passthrough's included, and sets `redirect: "manual"`. A 3xx is the
upstream's response, and the caller receives it, as a reverse proxy relays
one. A caller that follows it makes a request of its own, which carries the
vault's credential only if it is a call through the gateway, to the declared
base.

**One function says which of the caller's headers a request carries:
`forwardedHeaders` (`vault/src/inject.ts`).**

- *The caller's hop to the gateway, never.* That is the lease
  (`Authorization: Signet …`, `X-Signet-*`, `X-Interlace-*`); credentials for
  a proxy, which apply to the next inbound proxy alone, the gateway (RFC 9110
  §11.7.2); what the platform or a TLS terminator says of the hop; the
  hop-by-hop fields, with each field `Connection` names, which a proxy
  removes (RFC 9110 §7.6.1); and `Host` and `Content-Length`, which the URL
  and the body sent decide (`HOP_HEADERS`, `STRIPPED_PREFIXES`). Since
  2026-12-26 one function names a connection's own fields for every relay
  (`connectionFields`, `vault/src/relayed-fields.ts`), `Trailer`, `Expect` and
  `Proxy-Authenticate` among them (ADR-0040 and ADR-0002, amended that day).
- *The caller's own credentials, only in an audit passthrough.* `Cookie`,
  `DPoP`, and `X-Harness-Authorization`, carried as the `Authorization` it is
  (`CALLER_CREDENTIAL_HEADERS`). A request with the vault's credential
  carries none of them, so the upstream sees the identity the vault holds for
  the service and no other.

The passthrough's request is computed beside the injection's
(`passthroughRequest`): the URL by `upstreamUrl`, the headers by
`forwardedHeaders`. So every request the gateway makes to an upstream is one
that file computes, and the two strategies cannot differ on what a hop's
field is.

### What holds it

- `test/routes/vault-upstream-hop.test.ts` calls through the route. The test
  network answers a request to `redirect.test` with a 307 to a host it
  echoes (`vitest.config.ts`), so a path that followed it would answer 200.
  The vault's Durable Object, with each strategy and each method that
  strategy carries a credential on, the passthrough, and the in-memory path
  each return the 307. The same file holds what the upstream receives
  through the Durable Object and through the passthrough.
- `vault/src/__tests__/vault.test.ts` holds `forwardedHeaders` for each hop
  field, a `Connection` option among them, and for the caller's own
  credentials, `passthroughRequest`, and `redirect: "manual"` on the request
  each strategy makes.

### What is still open

- **The redirect's `Location`, from the Durable Object.** The vault's Durable
  Object returns an upstream's response through an allow list of eleven
  headers (`sanitizeResponse`, `vault/src/vault.ts`), which has no
  `Location`. So a redirect reaches the caller from that path without the
  address it names. credential-isolation/v1 has the proxy return every
  header of the upstream's but its two reserved ones unchanged
  (`proxy-envelope.md`, "Response"), and that is the next change. Closed by the
  amendment below.
- **The spec.** credential-isolation/v1 says nothing of redirects. A second
  implementation that follows them is conformant by the vectors, so the spec
  should say that a proxy follows none.

## Amendment 2026-12-21 — the upstream's answer returns as it was written, and what the vault refused is told apart from what the upstream answered

**credential-isolation/v1 has the proxy return the upstream's answer, and
write its own failures in two constant shapes (`error-responses.md`): Shape
R, `{"error":"unauthorized",…}`, when a gate refuses the caller, and Shape U,
`{"error":"upstream_unavailable"}`, when no upstream could answer. The vault
did neither as the spec says.**

- **The answer.** The vault's Durable Object returned an upstream's response
  through a list of eleven headers (`sanitizeResponse`). Every other header
  was dropped: a redirect's `Location`, which the amendment above returns the
  3xx for; `WWW-Authenticate`; `Link`; a request id; each rate-limit header
  the list did not name. The spec returns every header of the upstream's but
  the two it reserves for the proxy (`proxy-envelope.md`, "Response").
- **Whose failure.** The route wrote every 401, 403, 404, 429, 502 and 503
  the vault returned in the constant shape of its class, whoever wrote it, so
  an upstream's own 401 reached the caller as the vault's refusal. The spec
  collapses only what the proxy itself emits, and passes an upstream's other
  errors through (`error-responses.md`). The route also recorded a receipt
  for the vault's own 404 and 429, which the spec records none for
  (`receipt-commitment.md`, "Emission ordering").
- **The vault's own failures.** A secret the vault decrypted and could not
  use reached the injection, whose refusal was the caller's 400, with a
  reason that described the secret. A `bodyField` path the injection refuses
  was refused only when a call came.

### Decision

**One type says what happened to a call: `VaultOutcome`
(`src/routes/vault-proxy.ts`).** The vault's Durable Object, the store that
calls it and the audit passthrough each return one, and `wireResponse` writes
it for the wire:

| Outcome | What happened | The caller receives | Receipt |
|---|---|---|---|
| `refused` | The vault sent nothing: a gate refused, or the request could not be made | 401, 403, 404 and 429 in Shape R, a 429 keeping its `Retry-After`; 502 and 503 in Shape U; any other status (the 400 a caller's request earns) as the vault wrote it | none |
| `answered` | The upstream answered | its status, headers (`returnedResponse`) and body, but a 502 or 503, which take Shape U | the upstream's status |
| `unreached` | The request failed before an answer, or, since 2026-12-26, the upstream's first response was an interim one | 502 in Shape U | 502 |
| `unknown` | The vault failed, so whether a request was sent is not known | 502 in Shape U | 0 |

Every response carries the proxy's `Server`. Shape U keeps the status alone,
with no header the upstream wrote, its `Retry-After` among them: only a
caller the gates admitted reaches the upstream, so such a header would vary
with the caller's authorization, which no header on an error path may do
(`error-responses.md`, "Header invariants on error paths"). A refusal records
no receipt and no metric; its gate logs the denial. The route's own gates refuse through `wireResponse` too, so they
carry `Server`, and the lease verifier's 503 is Shape U, the body the spec
writes for it.

**What of an answer returns: `returnedResponse` (`vault/src/inject.ts`).**
Every header, but the session an upstream opens for the vault's credential:
with that credential, `Set-Cookie` and `Set-Cookie2` are withheld. The
session is the vault's, and a caller holding its cookie would act as the
vault's identity outside the vault's gates and its audit. With the caller's
own credential, in an audit passthrough, every header returns: the session
is the caller's. The spec lists `Set-Cookie` among the headers that pass
unchanged, and does not say whose session a cookie opens. Since 2026-12-26 the
fields of the upstream's own connection stay on it, whoever's the credential
([ADR-0002](0002-edge-router-protocol-agnostic-backends.md), amended that day).
The spec lists one of those too, `Transfer-Encoding`. It frames a message on
one connection, and workerd writes it for each message it sends. Since
2026-12-28 neither header the spec reserves for the proxy, `Server` and
`Interlace-Receipt`, returns as an upstream wrote it (`stampReservedHeaders`,
`src/routes/vault-proxy.ts`). The proxy writes a `Server` of its own, and no
receipt yet ([ADR-0007](0007-interlace-substrate.md), amended 2026-12-23).

**The vault's own failures are never the caller's 400.** `InjectionRefused`
means a request the injection cannot serve as the caller wrote it, such as a
`bodyField` call whose body is not a JSON object, and its reason is the
caller's to read.

- *A secret.* One rule says what secret the vault holds (`secretRefusal`,
  `vault/src/vault.ts`): a non-empty credential and a username within their
  bounds, neither holding CR, LF or NUL. A secret is stored by it
  (`validateCredentialPayload`), and the Durable Object holds each secret it
  decrypts to it. One it would not store is the vault's failure: a 502 in
  Shape U, with no receipt, and a log that names the rule it broke
  (`stored_secret_refused`), never the secret.
- *A path.* One rule says what `bodyField` path the injection writes
  (`bodyFieldPathRefusal`, `vault/src/inject.ts`): no empty segment, and no
  `__proto__`, `constructor` or `prototype`, which reach an object's
  prototype rather than a field. The declaration's reader refuses a path by
  it when the gateway starts.
- *What is left.* Where the injection still meets either, or a strategy it
  does not know, it throws an `Error`: the vault's broken invariant, which
  the store reads as `unknown`.

### What holds it

- `test/routes/vault-upstream-answer.test.ts` calls through the route and the
  vault's Durable Object, against a test upstream that answers with the
  status a path names and a set of headers, two cookies among them
  (`answer.test`, `vitest.config.ts`). Each status's headers return but the
  cookies, which the passthrough returns; an upstream's 401, 403, 404, 429,
  500 and 504 pass with their body; its 502 and 503 are Shape U with none of
  its headers; a receipt records what answered, and a refusal records none.
- `test/routes/vault-proxy.test.ts` holds `wireResponse` for each outcome and
  status, and `proxiedResponse`'s receipts and metrics;
  `test/routes/vault-proxy-route.test.ts` holds the route's own refusals.
- `test/vault-store.test.ts` seals each secret the vault would refuse into
  its store, then calls: a 502 in Shape U, the rule logged, the secret in no
  log. `vault/src/__tests__/vault-adversarial.test.ts` holds `secretRefusal`
  to the reason `validateCredentialPayload` gives, and
  `test/manifest/vault-proxy-services.test.ts` holds the declared path.

### What is still open

- **The spec.** It does not say what a proxy that holds the credential does
  with cookies. Its error page says that a status the proxy does not list came
  from the upstream, while its injection page has the route answer a
  `bodyField` call it cannot serve with a 400. And it does not say whether
  Shape U carries a `Retry-After`. Each is asked of LLO.
- **The route's in-memory path** (`vaultProxyHandler`), which only a test
  that hands the route its own store reaches, still makes its own request and
  writes its own response. It goes next, so that the vault's Durable Object
  is the one path. Closed by the amendment below.

## Amendment 2026-12-23 — the vault's Durable Object is the one path, and it applies each service's declared rate

**The route kept a second path, which only tests reached, and a service's
declared rate was applied on that path alone.**

- **The second path.** When the route was handed a credential store whose
  `resolve` returned the secret (`InMemoryCredentialStore`, which only tests
  made), it ran `vaultProxyHandler`, which made its own request and wrote its
  own response. The store the gateway runs, the vault's Durable Object,
  returned nothing from `resolve` and took every call through `forward`. So
  the tests of the second path held code no deployment runs, and the port
  kept a method that returns a credential.
- **The declared rate.** A service's `rateLimitPerMinute` was applied by the
  second path alone (`consumeRateBudget`), counted in a map inside the
  isolate, in a fixed window of a minute. A call through the vault's Durable
  Object was held to the caller's own budget, the same for every service,
  and to no service's rate. credential-isolation/v1 answers a 429 when the
  budget for a peer and a service is spent (`error-responses.md`).
- **A path that names no service.** The route answered it with the second
  path's 404 and wrote no denial entry, where every other refusal writes one.

### Decision

- **One method.** `CredentialStore`
  (`src/routes/vault-proxy-credential-store.ts`) has one method, `forward`,
  which hands the vault the call and what the declaration says of its
  service. No method returns a credential. `vaultProxyHandler`,
  `InMemoryCredentialStore`, `consumeRateBudget` and what only they used are
  deleted, and §4's in-memory path with them. A call that needs a credential
  goes to the vault's Durable Object, and with none bound it is refused 503
  in Shape U, as before. *Amended 2026-12-31:* an `mcpProxy` backend that names
  a vault service asks by the same method, so its credential takes the same path
  ([ADR-0092](0092-a-backends-credential-is-the-vaults.md)).
- **The declared rate, in the vault.** The route hands the vault the
  service's `rateLimitPerMinute` with the rest of the declaration
  (`DeclaredService`, `vault/src/inject.ts`; since 2026-12-29
  `src/routes/vault-proxy-credential-store.ts`). The Durable Object holds each
  caller of each service to it as a token bucket (`declaredRate`,
  `vault/src/rate-bucket.ts`): a burst of the rate, refilled at the rate a
  minute, kept in its storage (`service_rate_buckets`, keyed by the caller's
  fingerprint and the service), so neither another isolate nor an eviction
  resets it. It is spent after the caller's own budget and before the
  credential is looked up, so a call for which the vault holds no credential
  spends it too, and a 429 says nothing of what is stored. A rate of 0 keeps
  no bucket.
- **Its refusal.** A call over the rate is the vault's 429. The route writes
  it in Shape R with its `Retry-After`, the seconds until a call is admitted
  again, and records no receipt for it (`receipt-commitment.md`, "Emission
  ordering"). The vault logs it as `service_rate_limited`.
- **The route's 404.** A path that names no service is refused as a service
  that is not declared is, and its denial entry, `service_undeclared`, says
  the path names none.

### What holds it

- `test/vault-store.test.ts` ("CredentialVault DO — a service's declared
  rate, for each caller") calls the Durable Object: a burst of the rate, then
  a 429 with the seconds until a call comes back; a bucket for each caller
  and for each service; none kept at 0; and the bucket read from its table.
  `vault/src/__tests__/rate-bucket.test.ts` holds `declaredRate`.
- `test/routes/vault-proxy-route.test.ts` ("the service's declared rate,
  applied by the vault") calls through the route and the Durable Object: the
  declared calls, then Shape R with a `Retry-After`, and a receipt for each
  call that was made and for no other.
- What the deleted tests held of the second path is held where a call runs:
  - the lease by `test/routes/vault-proxy-lease-gate.test.ts` and the lease
    middleware's own tests, and each refusal's bytes by
    `test/routes/vault-proxy-rejection-invariant.test.ts`, which asks the
    route and the vault: the five 404s are one response, and the 401, the
    404 and the 429 carry one body;
  - the injection by LLO's vectors through the Durable Object
    (`test/routes/credential-isolation-conformance.test.ts`);
  - what returns by `test/routes/vault-upstream-answer.test.ts`, which holds
    the credential out of the answer, the receipt and the metric, and the
    caller's body and query out of both, and by `test/routes/vault-proxy.test.ts`
    ("proxiedResponse");
  - a streamed answer by the same file: the test upstream sends an event and
    holds the rest until the test asks for it, so the caller reads the first
    event before the upstream has finished;
  - the rate by the two tests above.

### What is still open

- **A caller that goes away.** One deleted test held that a caller who goes
  away stops the request to the upstream. It held the second path, which made
  the request in the route. The request the route hands the vault's Durable
  Object carries no signal, and the compatibility flags that would carry one
  across the call (`enable_abortsignal_rpc`, `enable_request_signal`) are not
  set, so the vault's request runs to its end. That is next. Closed by the
  amendment below.

## Amendment 2026-12-23 — a caller that goes away stops the vault's request to the upstream

**The vault's request to the upstream ran on after its caller went away.**

- When a caller goes away, workerd stops the gateway's request and what that
  request was waiting on. The request to the upstream is not among them: the
  vault's Durable Object makes it, in the object's own context, and the
  object is not told. It waited for the upstream's answer, and once the
  answer was on its way back, it ran until the upstream next sent a byte of
  its body. An upstream that holds its answer open, as an event stream does
  between events, held the request open, with no caller to read it. Until the
  upstream answered, the call also held one of the caller's slots in the
  vault (`MAX_INFLIGHT`, `vault/src/rate-bucket.ts`).
- The request the vault makes carries its caller's signal (`outboundRequest`,
  `vault/src/inject.ts`), but the caller's request reaches the vault as an
  RPC argument, a new request whose signal nothing aborts. The flag that
  carries an `AbortSignal` across an RPC, `enable_abortsignal_rpc`, is
  experimental in the pinned workerd: it starts only under `--experimental`.
  `enable_request_signal` gives the gateway's request a signal, and that is
  not the request the vault's request is made in.

### Decision

- **A lifeline.** With each call, the driver that calls the vault's Durable
  Object (`VaultDoCredentialStore`, `src/routes/vault-do-credential-store.ts`)
  passes a stream it never writes, the call's lifeline, as `proxyRequest`'s
  last argument. workerd breaks a stream passed over RPC when the request
  that passed it ends: when its caller goes away, and when the caller has
  read the answer to its end. The driver closes it for no outcome: an answer
  that leaves nothing to stop is one a break stops nothing of, so one rule
  covers every call, and a call that fails ends the request with its 502.
- **The vault's route keeps nothing under `waitUntil`.** A request ends once
  the work it keeps under `waitUntil` has ended too, and until then a stream
  it passed holds, whenever its caller went. The vault's route is handed no
  `AfterAnswer` (`src/router.ts`), the one way a route keeps work, so its
  requests keep none. A route that kept some would stop the vault's request
  only once that work had ended.
- **The vault stops its request when the lifeline breaks.** The Durable
  Object gives the caller's request a signal it aborts when the lifeline
  breaks (`lifelineSignal`, `src/vault-store.ts`), so the request it makes
  carries it, as a request to an upstream carries its caller's. Before the
  upstream answers, the abort stops the request: the call is `stopped`, the
  vault logs it, and the caller's slot is free at once. While the answer's
  body is read, the abort stops the body, and the upstream's connection with
  it. Once the caller has read the answer to its end, it changes nothing. A
  closed lifeline stops nothing. The object reads the lifeline as a body is
  read (`arrayBuffer`): a stream received over RPC that breaks while a
  reader reads it leaves a rejection of workerd's own unhandled in the
  object's isolate, whatever the reader handles, and read as a body it
  leaves none.
- **The answer returns as the object got it.** To know where the answer's
  body ends, the gateway would read it through a stream of its own, and
  workerd sends such a stream with no length: an answer the upstream sent
  with a `Content-Length` would reach the caller chunked. Holding the
  lifeline for the gateway's request makes the end unneeded.
- **`stopped`.** `VaultOutcome` (`src/routes/vault-proxy.ts`) gains
  `stopped`: the vault stopped its request because the gateway stopped
  waiting for it. `requestUpstream` returns it for a request that fails
  after its signal was aborted, whichever path made it. The gateway is gone
  by then, so no route writes it, and the vault's log is its record. A
  gateway that did see it would write it as Shape U's 502, with a receipt of
  0, the status not known.
- **The passthrough.** The audit passthrough's request is the route's own,
  made in the gateway's request, and workerd stops it when the caller goes
  away. It needs no lifeline.

### What holds it

- `lint/test/workerd-caller-departure.test.mjs` runs the pinned workerd on
  what the lifeline rests on: a Worker with a Durable Object, on the
  gateway's compatibility date and flags, an HTTP caller on a unix socket and
  an upstream on loopback. A stream passed over RPC breaks at the object when
  the caller goes away before the upstream answers, when it goes away while
  the answer is read, and when it has read the answer to its end. The request
  the object aborts then is stopped at the upstream in the first two cases,
  and in the third the caller has the answer whole, with its length. A
  stream passed by a request that keeps work under `waitUntil` holds until
  that work ends, though its caller has gone. A request the Worker makes for
  its caller is stopped when the caller goes away. The object reads its
  lifeline as the vault does, and the Worker's isolate leaves no rejection
  unhandled in any of them.
- `test/vault-caller-departure.test.ts` calls the vault's Durable Object over
  RPC with a lifeline it holds, against a test upstream that holds its answer
  until the test releases it. A lifeline that breaks before the upstream
  answers stops the call (`stopped`, logged) and frees the caller's slot. One
  that breaks while a streamed answer is read stops the body. `lifelineSignal`
  aborts when its lifeline breaks, with the error it broke with, and a closed
  one stops nothing. A call through the gateway's router keeps nothing under
  the request's `waitUntil`.
- `test/routes/vault-do-credential-store.test.ts` holds the driver: the
  lifeline is open after the call, whatever the vault answered and when the
  call failed.
- `test/routes/vault-proxy.test.ts` writes `stopped` as Shape U's 502, with a
  receipt of 0.

### What is still open

- **A receipt for a call whose caller went away.** credential-isolation/v1
  says nothing of one: `receipt-commitment.md` emits a receipt as the
  response is returned to the caller, and a caller that went away is
  returned none. The route that writes receipts goes with its caller, as it
  did before this amendment, so the vault's log is the record of a stopped
  call. Whether such a call has a receipt, and who writes it, is the spec's
  to say.
- **Cloudflare.** The tests run the workerd this repository pins. Workers on
  Cloudflare run the same runtime, so the lifeline is expected to break there
  as it does here, but no test runs there.

## Amendment 2026-12-28 — what a service may be named is one rule, and the vault's library holds what the gateway calls

**Three places said what a service may be named, and they said three things.**

- The route reads the service in a request's path by credential-isolation/v1's
  grammar (`path-parsing.json`): 1 to 63 of a-z, 0-9, ".", "_" and "-", the
  first a letter or a digit. A path that names its service otherwise gets the
  one 404.
- The declaration's reader took any text but the empty one and one that held a
  "/", written or encoded. So `cloister cluster generate` took a service
  declared as `OpenAI`, and so did the gateway when it started, and no request
  reached it.
- `validateServiceName` (`vault/src/vault.ts`) took upper case and refused a
  dot, and nothing but its own tests called it. The vault stored a credential
  under whatever name it was given.

**The library also kept what it came with and nothing here called:** a storage
interface (`VaultStorage`), and four functions over it (`storeCredential`,
`getCredential`, `deleteCredential`, `listServices`). The vault's Durable
Object keeps its rows itself. It built an object of that interface in one
place, to call one of its own methods through it. `buildErrorResponse` was
given the credential and the caller, and left both out of what it wrote.

### Decision

- **One rule.** `serviceNameRefusal` (`vault/src/vault.ts`) says what a service
  may be named, as `upstreamBaseRefusal` says what an upstream base is, and it
  is the spec's grammar. The route reads a request's path by it. The
  declaration's reader holds a declared service to it, so a name no request can
  give is refused by `cloister cluster generate`, and by the gateway when it
  starts, with the rule. The vault refuses to store a credential under one, as
  it refuses an upstream no declaration can name. A row stored under such a
  name before is still listed, and can be deleted.
- **The library holds what the gateway calls.** The interface and the four
  functions are gone. The lift was a copy, so that the two could diverge for a
  time (`cloister-9ad9eb`), and notme has since deleted its own
  (`notme:docs/design/012-vault-retirement.md`, 2026-06-25). This is the
  library's one home, so what it holds is this gateway's to say.
- **A refusal is written from its kind and the service's name.**
  `buildErrorResponse` is given nothing else, so what it writes can hold
  nothing else.

### What holds it

- `vault/src/__tests__/vault-security.test.ts` ("a service's name") holds the
  rule case by case, and `vault-adversarial.test.ts` ("ATTACK: service name
  injection") has it refuse names that carry a path, a separator or a control
  character.
- `test/routes/vault-proxy-path-vectors.test.ts` runs the spec's vectors
  through the route's reading of a path.
- `test/manifest/vault-proxy-services.test.ts` holds the reader to the rule's
  words, and `cli/test/cluster/emit-gateway.test.mjs` has `cloister cluster
  generate` refuse a declaration that breaks it.
- `test/vault-store.test.ts` has the vault refuse a credential for a service no
  request can name, and store nothing. It also stores one twice for one
  service: the second replaces the first whole, and the next call carries the
  new secret to the new upstream.
- `test/security/prompt-injection.test.ts` asks the vault that holds a
  credential for it, as a bundle the credential does not admit, and holds the
  whole of what it is answered.

## Context

ADR-0024 makes cloister an implementation of `cloister/credential-isolation/v1`:
a service declares how its credential is injected (`injection`), the vault holds
the credential, and the caller never sees it. LLO publishes ten files of test
vectors for that contract and says a second implementation is conformant when
it reaches the same bytes.

Mapping core's guarantees to the tests that check them (ADR-0081 §2) found that
the injection did not work the way the declaration said:

- **Production ignored the declared strategy.** A call went from the vault route
  to the vault's Durable Object, whose `buildProxyRequest` copied whatever
  headers were stored with the credential into the caller's request. It never
  read the service's `injection`. A service declared with `queryParam` or
  `bodyField` would have had headers injected instead. The shipped
  configuration declares only header strategies, so this was latent.
- **Production dropped the request's path.** The same function sent every call
  to the stored `upstream` URL with only the caller's query merged in. Every
  call to a service reached the same URL.
- **The five strategies lived where production never ran them.** They were
  implemented in `vaultProxyHandler`, which runs only when a test supplies an
  in-memory credential store. The tests, and the three vector files that did
  run, checked that code.
- **Two more copies.** The harness formatted the dev seed's headers itself
  (`credentialHeaders`, header strategies only). The vault library's own
  handler, which nothing calls, used the same builder as the Durable Object.
- **Seven of the ten vector files never ran.** A lint test said they ran in
  `test/routes/credential-isolation-conformance.test.ts`, which did not exist.

The same route had been here once before: the manifest's `allowedSubs` check
"was dead code in production" until it moved to the route.

LLO's connection broker proposal (`ley-line-open:docs/adr/0046-connection-broker.md`)
plans credential injection again, for microVM and native runs (its D4). So the
system was heading for a fourth place to inject a credential.

## Decision

### 1. One function computes the upstream request

`vault/src/inject.ts` is the only code that injects a credential. Given the
declared service (strategy and upstream base), the stored credential (the
secret, and a username for Basic), and the caller's request (method, the path
the route parsed, the raw query and the headers), it returns the upstream
request:

- **URL:** the declared base with trailing slashes trimmed, the parsed path,
  and the caller's query byte for byte. `queryParam` appends
  `&<name>=<credential>`.
- **Headers:** the caller's, minus one list of what never leaves: its own
  identity material (`authorization`, `cookie`, `dpop`, `x-client-cert`, every
  `x-interlace-*`), network facts the platform adds, and hop-by-hop headers.
  A header strategy then sets its header, overwriting any the caller sent.
- **Body:** untouched and streamed, except for `bodyField`. That strategy reads
  the caller's JSON object, sets the field at the declared path, and
  re-serializes it with sorted keys.

It uses no platform types and does no I/O. A small adapter in the same module
turns its result into a `Request`.

### 2. The vault applies it, on every forwarded call

The route passes the Durable Object what the declaration says: the strategy, the
upstream base and the parsed path. The Durable Object decrypts the credential
and applies §1. It refuses, with the same constant-shape 404 as every other
access failure, when the declared base differs from the upstream the credential
was stored for. A credential is only ever sent to the upstream it was stored
for. If a manifest moves a service to a new base, its credentials are stored
again.

### 3. A credential is stored as the secret

A credential row holds the secret and an optional username, sealed as before,
next to the upstream it is for and its `allowedSubs`. It no longer holds
ready-made headers: the declaration decides how the secret is presented.
`putCredential` takes `{ upstream, credential, username?, allowedSubs }`, and
ADR-0058's credential source resolves to that shape. The table is recreated on
first use, as it was when rows gained `subject_fp`. Nothing in production
writes credentials before ADR-0058 lands, and the dev seed writes its one again.

*Amended 2026-12-29:* a service may name the binding that holds its credential,
a secret of the deployment's, which the vault reads at each call and does not
store ([ADR-0058](0058-vault-credential-source.md), amended the same day). It
is held to the same rule of what a secret may be, and injected by the same
function. The dev seed is gone, and nothing in the gateway writes a row.

### 4. The copies go

`vaultProxyHandler` uses §1 for its in-memory path. `buildProxyRequest`, the
vault library's unused handler, and the harness's `credentialHeaders` are
deleted. The harness seeds the API key itself.

### 5. LLO's vectors are the acceptance test

`test/routes/credential-isolation-conformance.test.ts` runs every injection
vector through the Durable Object. The test upstream echoes back the request it
received, and the test compares that request with the vector's. Where LLO's
vectors and its spec text disagree, cloister follows the vectors, since LLO's
README makes them the bar, and reports the conflict upstream. There are two:

- **`queryParam` collision.** The spec text says the stored value replaces a
  parameter of the same name. The collision vector appends a second one.
- **`bodyField` key order.** The spec text says the rest of the document keeps
  its key order. The vectors' bodies have their keys sorted.

## The north star: one boundary, in both directions

The vault proxy is one instance of a more general boundary. On egress it injects
the credential, holds the bundle to its declared reach, and records the call. On
ingress it authenticates the caller, holds it to its declared scope, and records
the call. A bundle that can only leave through that boundary never needs a
credential. That puts ADR-0081's guarantees 2, 3 and 4 in one place.

The split that boundary suggests:

- **The transform is written once, in Wasm.** That covers the injection in §1,
  and later the per-protocol handshakes LLO's broker plans (its D3). Workerd runs
  Wasm, and the broker can embed it.
- **The hook is per placement.** On Linux hosts (compose, Kubernetes nodes, and
  LLO's native Linux runs), an eBPF program on the run's cgroup can redirect
  every connect to the boundary and refuse the rest. That makes the boundary
  unavoidable, and answers the broker's open question for native Linux (its
  Q2). The microVM and macOS channels are the broker's (its D5). The workerd
  hook is the outbound binding.
- **TLS stays at the boundary.** eBPF sees ciphertext when a workload does its
  own TLS. So the workload speaks plaintext only to the boundary, and the
  boundary opens TLS upstream, which is what the vault and the broker already do.

The boundary is likely its own component, belonging to neither cloister (policy)
nor LLO (substrate). This ADR's function and vectors are written to become its
specification and acceptance test: §1 uses no platform types, so the Wasm
module can be checked against the same vectors. Where the component lives, its
Wasm interface (proxy-wasm, which Envoy and Istio use, is the prior art), and
the protocol handshakes are not decided here.

## Consequences

- A service's declared injection is what production does, and a call reaches
  the path it asked for.
- A credential stored before this change is dropped when the table is
  recreated. The dev seed is ingested again on first use; there is no other
  writer yet.
- The harness's dev seed carries the API key, not headers.
- A manifest that changes a service's upstream base strands that service's
  stored credentials until they are stored again, by design.
- The other vector files run next. They cover the canonical bytes a request's
  signature covers, malformed lease headers, the receipt commitment and the
  error bodies. *Amended 2026-12-30:* the canonical bytes run, in
  `test/wire/lease-envelope.test.ts`. The malformed headers and the error bodies
  wait for the release after v0.32.0, since ley-line-open has corrected both so
  that they agree with its text. The receipt commitment waits for code here that
  computes one.

## Alternatives considered

- **Keep stored headers, and refuse what production cannot do.** A service
  declared with `queryParam` or `bodyField` would fail the build by name, and
  the strategies production cannot apply would be deleted. That is smaller, but
  cloister would implement part of credential-isolation/v1, and injection would
  still live in two places.
- **Move injection into LLO's broker now.** Its D4 is not built, and workerd
  cannot host it. The function here is the step that both can share.
- **Keep the declared base and the stored upstream independent.** The
  declaration would then decide where a stored secret goes. One edit to a
  manifest could send every stored credential for a service to a new host.
