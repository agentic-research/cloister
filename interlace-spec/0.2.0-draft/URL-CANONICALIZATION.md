# interlace-spec 0.2.0 amendment: URL canonicalization (closes §3.2 reverse-proxy gap)

> **Status**: Draft, design proposal 2026-05-11, amended 2026-12-27 (§4.1).
> **Target version**: interlace-spec 0.2.0 (breaking change from 0.1.0).
> **Tracking bead**: `cloister-aecd26`.
> **Pairs with**: [`RECEIPTS.md`](RECEIPTS.md) — receipts inherit the
> canonical-bytes definition this document ratifies. The two land in 0.2.0
> together. RECEIPTS.md §5 ("Interaction with URL canonicalization")
> references this amendment for the authoritative `request_hash` byte
> source.

## 1. Background

[interlace-spec/0.1.0 §3.2](../0.1.0/wire/lease-envelope.md) defines the
canonical signing input for an authenticated request as:

```
<method>\n<url>\n<ts>\n<nonce-b64url-no-pad>\n<body>
```

where `<url>` is "the full request URL as the caller signed it." The
spec then acknowledges:

> The recipient uses the URL it observes; if a reverse proxy rewrote
> the URL between the caller and the recipient, the signature will
> fail. Implementations SHOULD agree on whether to sign the public URL
> or the back-end URL per deployment; cloister signs whatever appears
> in the worker's `request.url`.

The "SHOULD agree" framing is operationally inadequate. Every
production deployment Interlace targets sits behind a reverse proxy
that rewrites URLs by default:

| Proxy / gateway          | Default rewrite behavior                                          |
|---|---|
| **Cloudflare Workers**   | Sees the public URL; mostly stable, but `cf.tunnel` rewrites host. |
| **AWS API Gateway**      | Strips the stage name (`/prod/foo` → `/foo` at the integration target). |
| **AWS ALB**              | Rewrites host header; path passes through. |
| **Kong**                 | Strips the route's `paths` prefix by default (`strip_path: true`). |
| **Envoy / Istio**        | `prefix_rewrite` is a stock route filter; widely used in service-mesh deployments. |
| **NGINX ingress**        | `nginx.ingress.kubernetes.io/rewrite-target` is the canonical way to expose backends. |
| **HAProxy**              | `http-request set-path` / `regsub` paths are first-class config. |
| **Caddy**                | `handle_path` strips a matched prefix before forwarding. |
| **Traefik**              | `StripPrefix` and `ReplacePathRegex` are standard middlewares. |

Empirical assertion: there is no plausible production deployment in
which the URL the **caller** signed and the URL the **verifier** sees
are byte-identical without explicit operator configuration to ensure
preservation. The 0.1.0 framing punts this configuration to "you'll
figure it out," and in practice every operator who deploys behind
even one layer of proxy will hit a 100% signature-fail rate on the
first real request.

This is a **production-blocking** issue for v0.1.0 deployments behind
any standard ingress. v0.2.0 must replace the punt with a normative
canonicalization rule that survives common rewrites.

The canonicalization rule additionally constrains
[`RECEIPTS.md`](RECEIPTS.md) §2.1's `request_hash` — A's receipt
commits to `SHA-256(request_canon)`, and `request_canon` is the bytes
this document defines. If the two specifications disagreed on what
URL bytes are signed, the 0.2.0 spec would be internally inconsistent
and receipts would be unverifiable in exactly the deployments they
target. See §6 for the cross-spec invariant.

## 2. Problem statement

Concretely, the request lifecycle is:

```
   P (caller)              Reverse proxy              A (verifier)
   ───────────             ─────────────             ──────────────
   signs over              receives                   sees
   url = U_P               url = U_P                  url = U_A
                           rewrites U_P → U_A
                           forwards
```

P signs over `canonical(method, U_P, ts, nonce, body)`. A verifies
`Ed25519.verify(epk, sig, canonical(method, U_A, ts, nonce, body))`.

When `U_P ≠ U_A` the signature check fails. Standard rewrite cases:

### 2.1 Prefix stripping (most common)

Operator routes `https://api.example.com/v1/cluster/mcp` to a backend
at `https://internal/mcp` by stripping `/v1/cluster`.

- `U_P = "https://api.example.com/v1/cluster/mcp"`
- `U_A = "https://internal/mcp"`

Both host AND path differ. Affects Cloudflare with CF Tunnel,
AWS API Gateway, Kong, Envoy, NGINX ingress, HAProxy, Caddy,
Traefik — i.e., everything in §1's table.

### 2.2 Host rewriting (ALB-style)

Public hostname differs from the backend hostname:

- `U_P = "https://api.example.com/mcp"`
- `U_A = "https://internal-svc.svc.cluster.local/mcp"`

Path is preserved; host is rewritten. AWS ALB, GCP load balancers, and
internal service meshes all do this.

### 2.3 Trailing-slash normalization

Some proxies emit `/mcp` for `/mcp/` or vice versa:

- `U_P = "https://api.example.com/mcp/"`
- `U_A = "https://api.example.com/mcp"`

NGINX with `merge_slashes on` (the default) does this. CDN edge nodes
sometimes do this for cache-key normalization.

### 2.4 Query-parameter reordering

A proxy or HTTP client library may reorder query parameters for cache
normalization:

- `U_P = "https://api.example.com/mcp?b=2&a=1"`
- `U_A = "https://api.example.com/mcp?a=1&b=2"`

Cloudflare's argo cache can do this; some Go `net/url` re-serializers
sort keys; OpenAPI client generators sometimes alphabetize.

### 2.5 Percent-encoding case folding

`%2F` vs `%2f` are equivalent per RFC 3986 §6.2.2.1 but byte-distinct:

- `U_P = "https://api.example.com/mcp?path=%2Fhome"`
- `U_A = "https://api.example.com/mcp?path=%2fhome"`

HTTP/2 clients on some platforms canonicalize to lowercase hex; HTTP/1
servers usually preserve as-emitted. The byte forms differ even when
the proxy "preserves" the URL.

### 2.6 Scheme rewriting

TLS-terminating proxies rewrite `https://` to `http://` on the
internal hop:

- `U_P = "https://api.example.com/mcp"`
- `U_A = "http://internal/mcp"`

Common with AWS ALB, GCP load balancers, and Kubernetes ingress
controllers in front of plaintext-pod backends.

### 2.7 Summary

Every rewrite class above is *expected behavior* of widely-deployed
reverse proxies operated by competent SREs. None of them is
misconfiguration. The 0.1.0 spec's signed-URL definition is
incompatible with all of them.

## 3. Design options

Five options surfaced during design review (the tracking bead lists
them; this section evaluates each). Two additional options are
included for completeness.

### 3.1 Option 1 — Signed canonical URL only

P signs the **canonical absolute URL** (scheme + authority + path +
query, normalized per RFC 3986 §6.2). A verifies against the same
canonical form derived from `request.url`.

- (a) Survives proxies: **No.** Canonicalization doesn't address
  prefix stripping, host rewriting, scheme rewriting, or trailing-
  slash normalization — those change the URL semantically, not just
  byte-form.
- (b) Cross-implementation byte-equality: **Yes**, if RFC 3986
  normalization is followed exactly. But implementations
  (Go `net/url`, Python `urllib.parse`, JS `URL`, Rust `url`) disagree
  on edge cases (empty path, port-with-default, percent-encoding
  reserved-char handling), so "exactly" is harder than it looks.
- (c) Complexity: medium. A canonicalization library or hand-rolled
  rules with extensive test vectors.
- (d) Receipts compatibility: trivially yes — `request_hash` is over
  the canonical URL.

**Verdict:** Doesn't solve the actual problem. Strawman option;
addresses only §2.5 (case folding) and partially §2.3 (trailing
slash). Reject.

### 3.2 Option 2 — Per-route-template signing

P signs the **JSON-RPC method name** (or route template) rather than
the URL, e.g., `"tools/call:bead_create"` instead of any URL.

- (a) Survives proxies: **Yes** — the URL doesn't appear in the
  canonical bytes at all.
- (b) Byte-equality: trivial — route templates are short ASCII strings.
- (c) Complexity: low at the verifier; medium at the spec level
  (defining the route-template grammar for every route kind).
- (d) Receipts compatibility: yes, but RECEIPTS.md's claim that the
  receipt commits to the request being verified weakens — the
  receipt would commit to "P called `tools/call:bead_create`," but
  not to *which* call (URL identifies endpoint instance + path
  params).

**Verdict:** Reduces the binding strength. Loses the URL's role as
a *target identity* (which deployment, which path) in the signature.
Acceptable for some closed-grammar protocols (JSON-RPC over a single
endpoint) but breaks down for any RESTful or REST-adjacent route.
Cloister already routes `GET /interlace/peers/{fp}` with `{fp}` as a
path parameter that materially identifies the resource being read —
this option would either need to inline path params into the
template (re-introducing the canonicalization problem) or drop them
from the signature (losing binding). Reject for general use.

### 3.3 Option 3 — `X-Interlace-Original-URL` header

P emits `X-Interlace-Original-URL: <url-P-signed>` alongside the
existing signature headers. A's verifier uses the header value as
the URL field in canonical bytes instead of `request.url`.

- (a) Survives proxies: **Sort-of.** Headers are MORE likely to be
  preserved than path/host, but proxies strip headers too — AWS API
  Gateway strips unknown headers by default; CloudFront strips all
  headers not in the cache-key allowlist; some WAFs strip `X-` prefix
  headers entirely as a "security" default.
- (b) Byte-equality: yes, the header value is opaque to canonical
  bytes — it's whatever P emits.
- (c) Complexity: low. New header parse + canonical-bytes input
  substitution.
- (d) Receipts compatibility: yes, with consistent definition —
  `request_hash` is over canonical bytes that include the header
  value as the URL field.

**Issues:**

1. **Self-referential signing.** P signs a URL field that P controls
   and that the proxy may not see. An attacker who compromises P's
   signing key (which is the leak-resistance assumption Interlace
   already makes) can decouple "the URL I signed" from "the URL I
   actually requested" — but that's no different from compromising
   P generally, so no new attack surface.

2. **Header preservation in the wild.** Even with the
   `Interlace-Original-URL` naming (no `X-` per RFC 6648), proxies
   may strip unknown headers. Operators must configure preservation
   explicitly. This is the same problem the spec is trying to solve,
   just relocated to a different header.

3. **Trailing-newline ambiguity in canonical bytes.** The canonical
   format is `method\nurl\nts\nnonce\nbody`. The `url` field is
   bounded by LFs; an attacker who can inject an LF into the header
   value (RFC 9112 §5 forbids it, but parsers vary) could shift the
   field boundary.

**Verdict:** Workable, but pushes the configuration burden from
"preserve URL" to "preserve a specific header" — a lateral move that
doesn't simplify operator config. Keep as a secondary option for
deployments where Option 5 doesn't fit; not the recommendation.

### 3.4 Option 4 — TLS exporter channel binding

P binds the signature to the TLS session via RFC 9266 exporter
material. A verifies that the same exporter binds the back-end TLS
session.

- (a) Survives proxies: **No, by design.** TLS-terminating proxies
  break exporter binding because the inner and outer TLS sessions are
  distinct. Only works for end-to-end TLS deployments.
- (b) Byte-equality: trivial — exporters are 32-byte fixed values.
- (c) Complexity: HIGH. Requires runtime access to TLS exporter
  material from the worker, which **workerd does not expose**.
  workerd's `Request` API gives no hook into the underlying TLS
  session. Cloudflare Workers production has no exporter access.
- (d) Receipts compatibility: orthogonal; receipts would commit to
  the exporter, but P and A would need to agree on which TLS session
  the exporter came from.

**Verdict:** Architecturally incompatible with cloister's substrate
(workerd has no TLS exporter API). Also misses the whole class of
TLS-terminating proxies, which is most of them. Reject for v0.2.0;
revisit if a non-workerd implementation lands and the deployment
guarantees end-to-end TLS.

### 3.5 Option 5 — Sign path-suffix after configurable prefix

The canonical URL field is replaced by the **path-suffix relative to
an operator-declared prefix.** A's deployment publishes its prefix in
`.well-known/interlace/index.json`; P fetches the declaration during
trust setup and signs over the path-suffix only.

Concretely:

```
canonical = "<method>\n<path-suffix>\n<ts>\n<nonce-b64>\n<body>"
```

where `<path-suffix>` is the path component of P's request URL after
stripping the published prefix, with a normalization rule (see §4).

A's verifier:

1. Reads the prefix its own requests carry from its deployment config
   (§4.1).
2. Reconstructs the path-suffix from `request.url`'s path.
3. Recomputes canonical bytes with the path-suffix.

The host, scheme, and prefix are NOT signed. Only:

- Method
- Path-suffix (with normalization)
- Timestamp, nonce, body

Survives §2.1 (prefix stripping by definition), §2.2 (host rewriting,
host isn't signed), §2.6 (scheme rewriting, scheme isn't signed).

Doesn't survive §2.3 / §2.4 / §2.5 by itself — those need additional
normalization rules (§4) that both ends apply.

- (a) Survives proxies: **Yes** for the §2.1/§2.2/§2.6 cases (the
  common ones). The §2.3/§2.4/§2.5 cases (trailing slash, query
  reorder, percent-encoding) need normalization rules but are tractable.
- (b) Byte-equality: yes — `path-suffix` is well-defined per §4 with
  test vectors.
- (c) Complexity: medium. Need:
  - Prefix declaration in `.well-known/interlace/index.json`.
  - Normalization spec for path-suffix (§4).
  - P-side prefix fetch + cache.
- (d) Receipts compatibility: yes — `request_hash` is over canonical
  bytes that include the path-suffix.

**Verdict:** Strongest option. Survives the dominant rewrite class
(prefix stripping) by removing the prefix from the signature
altogether, rather than fighting the proxy to preserve it. Host and
scheme drop out for the same reason. The remaining edge cases (query
order, percent-encoding) are tractable with a small set of
normalization rules.

### 3.6 Option 6 — `Forwarded` header reconstruction (additional)

P signs over the URL it sent; A reconstructs the original URL from
[RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header
values that the proxy adds.

- Most proxies emit `X-Forwarded-Host`, `X-Forwarded-Proto`,
  `X-Forwarded-Prefix` (Traefik/NGINX/Caddy/HAProxy variants).
- Less commonly the RFC 7239 standard `Forwarded` header.

**Verdict:** Inverts Option 3: instead of P telling A what URL P
signed, A asks the proxy what URL P saw. Same configuration burden
(operator must enable the forwarded-header on every hop), but more
fragile because A trusts the proxy's reconstruction rather than P's
declaration. Reject — Option 5 strictly dominates.

### 3.7 Option 7 — Hybrid prefix + optional URL claim (additional)

Combine Option 5 (path-suffix base) with an optional
`Interlace-Original-URL` header (Option 3 form) that P emits when its
deployment wants stronger host/scheme binding.

A's verifier:

- If the header is present and the deployment policy enables it: use
  the full URL form (Option 3 semantics).
- Otherwise: use path-suffix form (Option 5 semantics).

- (a) Survives proxies: depends on which mode is active.
- (b) Byte-equality: yes, with explicit mode selection in
  `.well-known/interlace/index.json`.
- (c) Complexity: highest of all options — two canonical-bytes
  formats, mode negotiation, header preservation when in URL mode.
- (d) Receipts compatibility: depends on mode, but consistent within
  a deployment.

**Verdict:** Worth considering as a v0.3.0 extension if Option 5 turns
out to be insufficient. Not for v0.2.0 — premature complexity for a
problem Option 5 solves on its own for the cases we have evidence of.

## 4. Recommendation: Option 5 (path-suffix with normalization)

**Recommended canonical signing input for v0.2.0:**

```
<method>\n<path-suffix>\n<ts>\n<nonce-b64url-no-pad>\n<body>
```

where `<path-suffix>` is derived from P's request URL by the rules of
§3.3 (§5 below).

Rationale:

1. **Addresses the dominant rewrite class (prefix stripping) by
   construction.** Removing the prefix from the signature means no
   proxy preservation is required.
2. **Drops host and scheme from the signature**, eliminating §2.2
   (host rewriting) and §2.6 (scheme rewriting) as failure modes.
3. **Tractable normalization for query and percent-encoding** (§4.2).
4. **Receipts inherit cleanly** — `request_hash = SHA-256(canonical
   bytes including path-suffix)` (§6).
5. **Operator configuration is two paths** — the prefix A publishes in
   `.well-known/interlace/index.json`, and the one its own requests carry
   (§4.1). Compare Option 3 (configure header preservation on every proxy
   hop) or status quo (configure every proxy to not rewrite URLs, which
   is fighting the proxy's purpose).

### 4.1 A prefix for each side

A proxy that takes a prefix off a request's path leaves A's copy of the
request without it. So P's URL and A's requests carry different prefixes,
and each side takes off its own:

| What stands in front of A | P's URL carries | A's requests carry |
|---|---|---|
| nothing, or a proxy that passes the path on | `/v1/cluster` | `/v1/cluster` |
| a proxy that strips the prefix (§2.1) | `/v1/cluster` | nothing |
| a proxy that writes another in its place | `/v1/cluster` | `/apps/7` |

P learns its prefix from A's `.well-known/interlace/index.json`:

```jsonc
{
  // ... existing fields (CA bundle, receipt modes, etc.) ...
  "url_canonicalization": {
    "version": "v1",
    "prefix": "/v1/cluster"
  }
}
```

The prefix A's own requests carry is A's **mount**. It is part of A's
configuration, as the paths A serves are, and it is not published: P has no
use for it. Both are empty by default, for a deployment whose public paths
are its own (workerd local, raw Cloudflare Workers).

**Amended 2026-12-27.** Both sides took off the published prefix. Behind a
proxy that strips it, the case §2.1 calls the most common, A's requests no
longer carry it, so the rule had A refuse each of them. Two of the vectors
of §7 are of that case and say that A accepts, and nothing ran them. A test
does now (§8).

### 4.2 One normal form

The rewrites of §2.3, §2.4 and §2.5 change how a path or a query is written.
§3.3.3 and §3.3.5 (§5 below) give each one normal form, which both sides
derive from either writing. Four things in it matter:

- **Triplets go before dot segments.** `%2E%2E` is `..`, and WHATWG's URL
  parser resolves it as one.
- **Dot segments go before runs of slashes.** RFC 3986 §5.2.4 and WHATWG's
  parser make `/a//../b` into `/a/b`. Collapsing the run first makes it `/b`.
- **The normal form comes before the prefix.** `/v1/cluster/../admin` is
  `/v1/admin`, which is not beneath `/v1/cluster`.
- **A `'` in a query is written `%27`.** It is the one character RFC 3986
  admits in a path or a query that WHATWG's parser writes otherwise.

So one side may read the request target as it was sent, and the other as a
URL parser wrote it.

### 4.3 What A acts on

Many request targets have one path-suffix: `/mcp`, `/mcp/` and `/x/../mcp`
do. The signature covers the path-suffix, and says nothing of which of them
was sent. So A acts on the path-suffix it verified: it routes by it, and its
application is given that path and that query.

### 4.4 A request with no path-suffix

A request target that is not RFC 3986's path and query, or whose path is not
beneath the side's prefix, has no path-suffix. P does not sign one. A refuses
one with `bad_request_sig` before it checks a signature, and owes no receipt
for it (RECEIPTS.md §5): it would commit to bytes P cannot reproduce.

## 5. Normative spec text (drop-in to 0.2.0)

The following text replaces interlace-spec/0.1.0 §3.2 in
[`wire/lease-envelope.md`](../0.1.0/wire/lease-envelope.md) when 0.2.0
is published. It is also the authoritative reference for
RECEIPTS.md §5.

> ### 3.2 Canonical request bytes
>
> The signature is computed over UTF-8 bytes of a fixed-format string:
>
> ```
> <method>\n<path-suffix>\n<ts>\n<nonce-b64url-no-pad>\n<body>
> ```
>
> with **exactly one LF (`0x0A`) byte** between each field. No CRLF.
> No trailing newline.
>
> | Field         | Source |
> |---|---|
> | `method`      | HTTP method literal (`POST`, `GET`, etc.) |
> | `path-suffix` | Path + query of the request URL after prefix-strip and normalization per §3.3 |
> | `ts`          | Decimal Unix-ms, same value as `X-Signet-Ts` |
> | `nonce-b64url-no-pad` | base64url no-padding of the raw nonce bytes |
> | `body`        | Raw request body bytes, or empty string for GET |
>
> The host, scheme, and prefix are NOT part of the canonical signing
> input. This is a deliberate change from 0.1.0 where the full URL
> was signed; see [URL-CANONICALIZATION.md] for the rationale.
>
> ### 3.3 Path-suffix derivation (new in 0.2.0)
>
> A `path-suffix` is the path and query of a request target, beneath the
> prefix the target carries, in one normal form. P derives it from the
> request target it sends and A from the one it receives, each by the steps
> of §3.3.2 to §3.3.6 in their order. The output MUST be byte-equal across
> conforming implementations.
>
> #### 3.3.1 The two prefixes
>
> Each side has a prefix of its own:
>
> - P's is the one A publishes in its `.well-known/interlace/index.json`,
>   as `url_canonicalization.prefix`: what the path of A's public URL starts
>   with.
> - A's is its *mount*: what the path of a request that reaches A starts
>   with. It is empty behind a proxy that strips the published prefix, and
>   it is the published prefix where the path arrives as P sent it. It is
>   part of A's configuration, and A does not publish it.
>
> A prefix is the empty string, or a path other than `/` that §3.3.3 leaves
> as it is.
>
> A's `.well-known/interlace/index.json` MUST include:
>
> ```jsonc
> {
>   "url_canonicalization": {
>     "version": "v1",
>     "prefix": "<prefix>"
>   }
> }
> ```
>
> When `url_canonicalization` is absent from `index.json`, conforming
> implementations MUST treat `prefix == ""` as the default. This
> preserves backward compatibility for deployments behind no proxy.
>
> #### 3.3.2 The request target
>
> `path` and `query` are the request target's, as RFC 9112 §3.2.1's
> `origin-form` and HTTP/2's `:path` write them: `path`, and `query` after
> the first `?`. The scheme, the authority and the fragment of the request's
> URL are no part of either.
>
> A target has no path-suffix when `path` does not start with `/`, when
> either holds a character that RFC 3986 does not admit there, or when two
> hexadecimal digits do not follow a `%`.
>
> An implementation MAY read `path` and `query` from the request's URL as a
> parser of RFC 3986's or WHATWG's URLs wrote it. For a target that RFC 3986
> admits, the steps below derive the same `path-suffix` from either.
>
> #### 3.3.3 Path normalization
>
> Apply in order to `path`:
>
> 1. Where the byte a percent-encoded triplet names is an RFC 3986 §2.3
>    unreserved character (`ALPHA / DIGIT / - . _ ~`), replace the triplet
>    with that character. Uppercase the digits of any other triplet
>    (RFC 3986 §6.2.2.1), and leave its byte encoded.
> 2. Resolve `.` and `..` segments per RFC 3986 §5.2.4.
> 3. Collapse consecutive `/` runs to a single `/`.
> 4. Strip a single trailing `/` unless the path is exactly `/`.
>
> The result is `normal_path`.
>
> #### 3.3.4 Prefix-strip
>
> With the side's own `prefix` (§3.3.1):
>
> - If `prefix` is empty, `canonical_path := normal_path`.
> - If `normal_path == prefix`, `canonical_path := "/"`.
> - If `normal_path` starts with `prefix + "/"`, `canonical_path :=
>   normal_path[len(prefix):]`, which starts with that `/`.
> - Otherwise the target has no path-suffix.
>
> #### 3.3.5 Query normalization
>
> If the query is missing, `canonical_query := ""`. Otherwise:
>
> 1. Apply §3.3.3 step 1 to the query, and write each `'` as `%27`.
> 2. Split the query on `&`, and drop each empty piece.
> 3. Split each piece on its first `=` into `(name, value)`. A piece with no
>    `=` is `(name, "")`.
> 4. Sort the pairs by the byte sequence of `name` in ascending
>    lexicographic order. Pairs with equal names MUST preserve their
>    original relative order.
> 5. Write the pairs as `name1=value1&name2=value2&...`.
>
> The result is `canonical_query`.
>
> #### 3.3.6 Path-suffix assembly
>
> ```
> path-suffix := canonical_path                                    if canonical_query == ""
>             := canonical_path + "?" + canonical_query            otherwise
> ```
>
> #### 3.3.7 Signer and verifier
>
> P, before sending a request:
>
> 1. Fetch (or use cached) `prefix` from A's `index.json`.
> 2. Compute the `path-suffix` of the request target P is about to send, with
>    that prefix. If it has none, P MUST NOT sign the request.
> 3. Sign canonical bytes per §3.2 with it.
> 4. Emit the request. Proxies between P and A MAY rewrite host, scheme and
>    port freely, and MAY strip `prefix` or write another in its place. The
>    signature holds where what they leave there is A's mount, and the
>    path-suffix beneath it is P's.
>
> A, on receiving a request:
>
> 1. Compute the `path-suffix` of the request target A received, with its
>    mount. If it has none, A MUST reject the request with
>    `bad_request_sig` before it verifies a signature.
> 2. Recompute canonical bytes per §3.2 with it.
> 3. Verify the signature per the existing §3.4 pipeline.
> 4. Act on the `path-suffix` verified: A MUST choose what serves the
>    request by it, and MUST give that the path and the query it holds.
>
> #### 3.3.8 Prefix rotation
>
> When A changes its published `prefix`, P goes on signing under the one it
> has read, and sending to the URL that carries it. So that URL MUST go on
> reaching A for at least 5 minutes (the maximum cert TTL window) after
> `index.json` publishes the new value.
>
> Where A's mount changes with it, A MUST admit a request under either for as
> long. Concretely: A's verifier tries its mount first; if the target has no
> path-suffix under it, or one the signature does not hold for, A tries the
> immediately-previous mount. This is analogous to the bundle's active-key /
> previous-key rotation in §1.2. Behind a proxy that strips the prefix, A's
> mount stays empty, and A has nothing to try again.
>
> Implementations MUST limit this fallback to ONE previous mount.
> Deeper rotation history is operator-discretionary and not part of
> the spec.

## 6. Compatibility with receipts (`cloister-ae713f`)

[`RECEIPTS.md`](RECEIPTS.md) §5 takes `request_canon` from here:

```
request_canon       := canonical bytes per §3.2 (this spec)
                     = UTF-8(method LF path-suffix LF ts LF nonce_b64 LF body)
request_hash        := SHA-256(request_canon)
```

Both P and A compute `request_hash` over `path-suffix`, NOT over the
full URL P emitted or the full URL A received. Because path-suffix is
deterministic per §3.3 and is the SAME on P's and A's sides for
canonicalizable requests, `request_hash` is byte-equal at both ends.

**Cross-spec invariant.** If a future amendment changes either §3.2
(canonical bytes) here or RECEIPTS.md §2.1 (`request_hash` definition),
the other MUST be updated in the same SEP. Diverging definitions
would render the 0.2.0 spec internally inconsistent — a receipt's
`request_hash` is meant to be independently recomputable by V
(RECEIPTS.md §2.2.2 step 5) from the same canonical bytes that
verified P's signature. Receipts and the lease envelope share one
canonical-bytes definition; this document is the source of truth.

## 7. Test vectors

The following vectors are required in
[`test-vectors/url-canonicalization/`](test-vectors/url-canonicalization/).
Each implementation MUST reproduce them byte-equal.

1. `prefix-strip.json` — primary canonicalizable case. `prefix =
   "/v1/cluster"` and A's mount is empty; P signs `/v1/cluster/mcp`; A
   receives `/mcp`; both compute path-suffix `/mcp` and the signature
   verifies.
2. `host-rewrite.json` — host differs end-to-end but path is
   preserved. Verifies that host is not in the canonical bytes.
3. `trailing-slash.json` — P signs `/mcp/`, A receives `/mcp`; both
   normalize to `/mcp` and the signature verifies.
4. `query-reorder.json` — P signs `?b=2&a=1`, A receives `?a=1&b=2`;
   both sort to `a=1&b=2` and the signature verifies.
5. `percent-encoding-case.json` — P signs `%2F` in a query value, A
   receives `%2f`; both uppercase to `%2F` and verify.
6. `unreserved-decoded.json` — P signs `%41` in a path segment, A
   receives `A`; both normalize to `A` and verify.
7. `uncanonicalizable-reject.json` — A's mount is `/v1/cluster`, and A
   receives a request whose path starts with `/v2/cluster`. Verifier
   rejects as `bad_request_sig` (the target has no path-suffix).
8. `empty-prefix.json` — `prefix = ""` (the default); path-suffix is
   the full path. Backward-compat path for direct deployments.
9. `root-of-route.json` — `prefix = "/api"`, the proxy passes the path on,
   so A's mount is `/api` too, and the request path is exactly `/api`;
   path-suffix is `/`.
10. `dot-segments.json` — path contains `./` and `../` segments;
    both ends apply RFC 3986 §5.2.4 and reach the same normalized
    path.
11. `prefix-rotation.json` — A published the prefix `/v2/cluster` in place
    of `/v1/cluster`, and its mount changed with it; a request signed and
    sent under `/v1/cluster` verifies under the previous mount.
12. `prefix-replace.json` — the proxy writes `/apps/7` in the prefix's
    place, which is A's mount.
13. `path-suffix.json` — what one side derives, a request target a row:
    each rule of §3.3.1 to §3.3.6, and the targets that have no
    path-suffix.

The vectors hold the bytes a lease signs, and no key or signature: how the
bytes are signed is 0.1.0's, and
[`lease-envelope.json`](../0.1.0/test-vectors/lease-envelope.json) holds it.

## 8. Cloister-side reference implementation (informational)

cloister signs and verifies 0.1.0's bytes, over the full URL, and its gateway
holds no code for this rule. The rule runs in a test helper,
[`test/helpers/path-suffix.ts`](../../test/helpers/path-suffix.ts), and
[`test/spec/interlace-url-canonicalization.test.ts`](../../test/spec/interlace-url-canonicalization.test.ts)
holds it to every vector of §7, from both sides.

The migration plan, when 0.2.0 ratifies:

1. New bead "wire 0.2.0 URL canonicalization into the live verifier."
2. The gateway's declaration says its two prefixes: the one its `index.json`
   publishes, and its mount.
3. The verifier derives the path-suffix and gives it to
   `canonicalRequestBytes` in the URL's place. The router routes by it.
4. The full URL is still taken for the rotation window (one cert
   TTL = 5 minutes after the cluster bumps its spec-version
   declaration in `index.json`).
5. After the rotation window expires, the 0.1.0 verifier path is
   deleted.

Receipts (RECEIPTS.md) inherit the canonical bytes via
`request_hash = SHA-256(request_canon)`. The receipts
implementation lands in the same 0.2.0 cutover.

Cloister's own tenant dispatch is one of the proxies of §2. Its router
sends a tenant the caller's path and query addressed to the authority it
dials the tenant at, so the host and the scheme are rewritten (§2.2,
§2.6), and in path-prefix mode it strips the row's `matchValue` first
(§2.1). A tenant that verifies leases therefore publishes as its `prefix`
whatever a proxy in front of the router strips, followed by that
`matchValue`, and its mount is empty. See
[cloister's threat model](../../docs/security/threat-model.md), §13.7.9.

## 9. Open questions

1. **`prefix` discovery race during P's first contact.** P needs A's
   `index.json` before P can sign its first request. If P caches
   `index.json` and A rotates the prefix, P may sign under the old
   prefix until P's cache expires. The §3.3.8 rotation window
   addresses this but assumes a bounded P-side cache. Operators
   running long-cached P clients should publish a shorter `Max-Age`
   on `index.json` than their prefix-rotation cadence. Worth a
   normative MUST?

2. **Multi-prefix deployments.** Some operators front a single
   cluster with multiple public hostnames at different prefixes
   (e.g., a public API at `/v1` and a partner API at `/partner/v1`).
   v0.2.0 allows one prefix per cluster. A deployment with multiple
   prefixes would need to declare ONE in `index.json` and either
   accept that the other prefix won't canonicalize, or run two
   logical Interlace deployments. Worth extending to an array of
   prefixes in v0.3.0? Math-friend review may push on this.

3. **Backslash and Unicode path segments.** Closed 2026-12-27. RFC 3986
   admits neither in a path, so a request target that holds one has no
   path-suffix (§3.3.2). A client signs the target it sends, as its URL
   library wrote it.

4. **Query value normalization for `+` ↔ `%20`.** HTML form encoding
   sends spaces as `+`, RFC 3986 sends them as `%20`. v0.2.0 treats
   them as distinct bytes in the signing input (because they are
   distinct on the wire). Implementations that emit one form and
   verify the other will fail signature checks. Operators using
   form-encoded clients (rare for Interlace, which is JSON-RPC over
   POST) should be aware. Worth a normative rule, or punt to round-2?

5. **Method-override headers (`X-HTTP-Method-Override`).** Some
   proxies translate `POST` with this header into `PUT`/`DELETE`/etc.
   §3.2's `<method>` is "the HTTP method as sent" — which side? P's
   POST or A's translated method? Recommend P signs over the
   logical method (matching what A's application sees), and proxies
   that translate methods MUST also rewrite `X-HTTP-Method-Override`
   semantics consistently. Worth normative text or out-of-scope?

6. **Capability negotiation with `RECEIPTS.md`'s `receipt_modes`.**
   `.well-known/interlace/index.json` will carry both
   `receipt_modes` (RECEIPTS.md §6.3) and `url_canonicalization`
   (this spec §4.1). Both are needed for a 0.2.0 P-side
   bootstrap. Test-vector #?? for `index.json` should pin a single
   canonical schema that both features share. Filed as a follow-up
   to the 0.2.0 freeze.

7. **WebSocket / `Upgrade: websocket` paths.** Interlace v0.1.0 is
   POST-over-HTTP only. If v0.3.0 adds a WebSocket binding, the URL
   the client connects to is significant for routing and `Origin`
   binding. Defer.

8. **What names the recipient.** With the host out of the signed
   bytes, nothing in them names A. Two recipients that trust one
   master and serve the same path-suffix verify the same envelope
   until the cert expires, each against its own `seen_nonces` ledger,
   so one that receives an envelope can send it on to the other. Under
   0.1.0 the signed URL's host told them apart wherever it reached A
   unrewritten. Two tenants behind one cloister router are such a pair
   ([cloister's threat model](../../docs/security/threat-model.md),
   §13.7.9). Candidates: the recipient named in the cert's scope, which
   cloister plans per tenant
   ([ADR-0034](../../docs/adr/0034-multi-tenant-access-spec.md)), or a
   recipient field in the canonical bytes, taken from the `index.json`
   P already fetches for the prefix. Needs an answer before the freeze.

## 10. References

- [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986) — URI Generic Syntax.
- [RFC 3986 §5.2.4](https://www.rfc-editor.org/rfc/rfc3986#section-5.2.4) — Dot-segment removal.
- [RFC 3986 §6.2.2.1](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.2.1) — Percent-encoding case normalization.
- [WHATWG URL](https://url.spec.whatwg.org/) — the parser browsers, Node and workerd read a URL by.
- [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) — `Forwarded` header.
- [RFC 9110 §7.7](https://www.rfc-editor.org/rfc/rfc9110#section-7.7) — `:authority` and host rewriting semantics in proxies.
- [RFC 9112 §5](https://www.rfc-editor.org/rfc/rfc9112#section-5) — Header field parsing in HTTP/1.1.
- [RFC 9266](https://www.rfc-editor.org/rfc/rfc9266) — TLS exporter channel binding (Option 4 reference).
- [interlace-spec/0.1.0/wire/lease-envelope.md](../0.1.0/wire/lease-envelope.md) — Current §3.2 being replaced.
- [interlace-spec/0.2.0-draft/RECEIPTS.md §5](RECEIPTS.md) — Receipts compatibility reference.
- Kong path-stripping: [`strip_path`](https://docs.konghq.com/gateway/latest/key-concepts/routes/expressions/).
- Envoy `prefix_rewrite`: [route filters](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/route/v3/route_components.proto).
- AWS API Gateway stage stripping: [stage variables](https://docs.aws.amazon.com/apigateway/latest/developerguide/stage-variables.html).
