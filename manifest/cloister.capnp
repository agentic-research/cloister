# cloister.capnp — the gateway's declaration (ADR-0004).
#
# `cloister cluster generate` writes a `Gateway` value from a cluster's
# cluster.toml, as JSON, in gateway/gateway.json (ADR-0090). One function
# reads it, `readGatewayDeclaration` (src/manifest/declaration.ts): the
# command before it writes the file, and the gateway when it starts. So what
# this schema does not admit is refused where the cluster is generated, before
# a gateway is given it.
#
# This is the *registration format*, beside workerd.capnp's *runtime config*,
# which config.capnp is written in. The two share a schema language.
#
# ── Schema-evolution rules ────────────────────────────────────────────────
# Capnp's wire-compat rules apply. Quoted from
# capnproto.org/language.html § "Evolving Your Protocol":
#
#   - "New fields, enumerants, and methods may be added to structs, enums,
#     and interfaces, respectively, as long as each new member's number is
#     larger than all previous members." — adding fields and union variants
#     at higher ordinals is safe.
#   - "You cannot change a field, method, or enumerant's number." —
#     renumbering @N tags is NEVER safe. Reassigning a retired ordinal to
#     a new field is equivalent to renumbering and equally forbidden. To
#     retire a field, leave its ordinal in place and stop populating it
#     (the docs don't have a literal "removing is unsafe" sentence; the
#     ordinal-stability rule is what makes deprecate-don't-remove the
#     correct discipline).
#   - "Any symbolic name can be changed, as long as the type ID / ordinal
#     numbers stay the same." — renaming a field is safe; names live in
#     codegen, never on the wire.
#
# When in doubt: add new fields, never reassign ordinals. Treat this file
# as forwards/backwards compatible — consumer manifests built against an
# older cloister must still parse here.

@0xb1d4f67c8c6e3b5a;

# ── Top-level: a complete gateway configuration ───────────────────────────

# One Gateway per workerd instance. A "constellation" deployment imports
# multiple per-repo gateways and concatenates their `routes` lists.
struct Gateway {
  metadata @0 :Metadata;
  routes   @1 :List(Route);

  # Interlace identity + policy (ADR-0007). Optional — leave fields empty
  # (`actor.fingerprint = ""`) to opt out of the .well-known/interlace/
  # discovery doc. The master public key is referenced by env-binding name
  # only; key bytes never appear in the manifest.
  actor    @2 :Actor;
  policy   @3 :InterlacePolicy;

  # Set of MCP protocol versions this gateway advertises support for.
  # Empty list ⇒ runtime default (current-spec "2025-11-25" only). Used by
  # the server-side `/mcp` route both in `initialize` responses (current
  # protocol) and in `server/discover` responses (sessionless / SEP-2575).
  # When sessionless is enabled, declare both the legacy and new version
  # strings here so dual-stack clients can pick.
  # ADR-0015 Phase 2 (cloister-a35fdb).
  supportedProtocolVersions @4 :List(Text);

  # `cloister/credential-isolation/v1` service registry (cloister-8f57f0,
  # ADR-0024). Each entry is a declared (service-name → upstream-base-URL,
  # injection strategy, allow-list, rate limit) tuple consumed by the
  # `vaultProxy` Route at instantiate time. The route's URL parser
  # (`/vault/proxy/<service>/<path>`) keys the lookup; an unknown service
  # collapses to the constant-shape 404 (preserves §9.4.b oracle closure).
  #
  # Empty list ⇒ no services declared; every `/vault/proxy/*` request
  # returns 404 (safe-closed default — same as the in-memory empty-store
  # behavior). Operators populate this in their `cloister.capnp` per the
  # spec at `leyline-schema-spec/credential-isolation/v1/`.
  vaultProxyServices @5 :List(VaultProxyService);
}

# ── cloister/credential-isolation/v1 service config (cloister-8f57f0) ────

struct VaultProxyService {
  # Logical service name — matches the URL path segment in
  # `/vault/proxy/<name>/<rest>`. Must be unique within the gateway's
  # vaultProxyServices list (the runtime asserts this at instantiate
  # time; duplicates are a TypeError).
  #
  # The reader holds it to the rule the route reads that segment by
  # (`serviceNameRefusal`, vault/src/vault.ts): 1 to 63 of a-z, 0-9, ".",
  # "_" and "-", the first a letter or a digit (ADR-0082, amended
  # 2026-12-28).
  name @0 :Text;

  # Upstream base URL — credential is injected into requests against
  # this URL. The `<rest>` path segment from the inbound URL is
  # appended verbatim.
  #
  # The reader holds it to one rule (`upstreamBaseRefusal`,
  # vault/src/inject.ts): https, no username or password, no query or
  # fragment, written as a URL parser writes it (ADR-0082, amended
  # 2026-12-20).
  upstreamBaseUrl @1 :Text;

  # Glob list of `peerFp` values authorized to use this service. Empty
  # list = deny-all (preserves the safe-closed default; operators
  # declare allowedSubs to opt callers in). Glob semantics match
  # `vault/src/vault.ts:checkAccess` — same matcher the vault DO uses.
  defaultAllowedSubs @2 :List(Text);

  # Per-(peerFp, service) bucket capacity in calls/minute, applied by the
  # vault (`declaredRate`, vault/src/rate-bucket.ts). 0 = unlimited (NOT recommended).
  rateLimitPerMinute @3 :UInt32;

  # The name of the binding that holds the service's credential, a secret the
  # deployment gives the gateway, which the vault reads at each call (ADR-0058,
  # amended 2026-12-29). The reader refuses the name of a secret the gateway
  # reads for itself (SECRET_BINDINGS, src/core-env.ts), and one beside
  # `passthrough`, which carries the caller's own credential. Empty: the vault
  # looks for one it stored for the caller.
  credentialBinding @10 :Text;

  # Where + how the credential is injected into the upstream request.
  # Discriminated union — the route handler dispatches on `kind`.
  # Closed-by-design in v1; adding a strategy requires a spec extension.
  injection :union {
    # `Authorization: Bearer <credential>` (OpenAI, Anthropic, ...)
    authorizationBearer @4 :Void;

    # `Authorization: Basic base64(<username>:<credential>)` —
    # `username` defaults to the service `name` when not supplied via
    # the credential-store seam.
    authorizationBasic  @5 :Void;

    # Arbitrary named header carrying the raw credential value (e.g.
    # `x-api-key: <credential>`).
    headerNamed         @6 :HeaderNamedSpec;

    # Query parameter carrying the URL-encoded credential.
    queryParam          @7 :QueryParamSpec;

    # JSON body field at a dotted path (e.g. `auth.client_secret`).
    # Buffers the request body to merge the credential at the named
    # path; incompatible with streaming bodies (handler-side tradeoff).
    bodyField           @8 :BodyFieldSpec;

    # Audit passthrough (ADR-0040 amendment): inject NOTHING. Forward the
    # caller's own request + auth headers to the upstream and emit the
    # receipt. For OAuth-subscription harnesses (Claude Code Max) where
    # there is no key to vault — cloister provides audit (receipts), not
    # custody. The credential-required 404 is skipped for this kind.
    passthrough         @9 :Void;
  }
}

struct HeaderNamedSpec { name @0 :Text; }
struct QueryParamSpec  { name @0 :Text; }
struct BodyFieldSpec   { path @0 :Text; }

# Interlace actor identity (ADR-0007): the master public key the binding
# `pubkeyBinding` names holds, and its fingerprint, which the discovery index
# and the identity bridge publish. Pinned in the gateway's declaration
# (gateway/gateway.json, ADR-0090).
struct Actor {
  # "sha256:" and the 64 lowercase hex digits of the SHA-256 of the actor's
  # master public key; the gateway refuses any other text (ADR-0007, amended
  # 2026-12-24). Empty, the gateway takes the fingerprint INTERLACE_ACTOR_FP
  # gives, and with neither it publishes no actor.
  fingerprint     @0 :Text;

  # The master key's signature algorithm: ed25519 unless declared, and the
  # gateway refuses any other, since each page that publishes the key writes an
  # Ed25519 key (ADR-0007, amended 2026-12-24).
  algorithm       @1 :Text = "ed25519";

  # Name of the binding that holds the master public key (e.g.
  # "INTERLACE_MASTER_PUBKEY"): its 32 bytes, in base64 or base64url. The key
  # never appears in the declaration. The gateway publishes it only as the key
  # `fingerprint` names: with another key bound, the discovery index and the
  # identity bridge answer 503 (ADR-0007, amended 2026-12-24).
  #
  # The identity bridge publishes this key in `nostr.json`. Its JWKS
  # publishes it only when no delegated signer is bound: with `NOTME_JWT`
  # bound, JWKS asks notme for the key `/oauth/token` is signed with
  # (`JwtSigner.issuerPublicKey`) and publishes that instead.
  #
  # ⚠ A DELEGATED JWT SIGNER MUST NOT SHARE THE MASTER KEY. If the master is
  # ever a key some other party can be asked to sign arbitrary bytes
  # with, that is an authentication bypass rather than a forgery oracle:
  # notme's own access tokens (typ "at+jwt", iss "https://auth.notme.bot")
  # are signed with the master, and `verifyAccessToken`'s issuer check is
  # optional and unchecked by default — deliberately, so the SDK works
  # against self-hosted deployments — so most verifiers never notice an
  # impersonated issuer. Per notme PR #62 / cloister-5f7e5c.
  #
  # Key separation is the load-bearing control, not the claim checks: the
  # delegated signature must not verify under the master public key, and
  # that holds even if every claim check were deleted.
  #
  # ADR-014's receipts fix does NOT transfer here. Receipts were safe on a
  # shared key because the Interlace spec pins eight fields, so a signer can
  # validate → re-encode → compare and the signable set is closed. A JWT
  # payload has no schema; arbitrary claims ARE the useful surface, so there
  # is nothing to canonicalize and nothing left worth having.
  #
  # So this binding never holds the delegated signer's key. The JWKS asks the
  # signer for that one, and names either key by the actor's fingerprint, its
  # `kid`.
  pubkeyBinding   @2 :Text;

  # Where this actor publishes its bilateral attestation chains. Empty
  # string ⇒ in-DO storage (the BeadStore `peer_attestations` table per
  # ADR-0007). A URL points at an external git repo, IPFS pin, etc.
  attestationRepo @3 :Text;

  # Optional CF Tunnel hostname or other off-platform endpoint. Empty
  # string ⇒ the actor is reachable only via the standard public face
  # (its workerd Worker hostname).
  tunnelEndpoint  @4 :Text;
}

# Interlace policy declared in the .well-known/interlace/index.json
# doc — peers learn the actor's requirements before initiating.
struct InterlacePolicy {
  # Maximum lifetime (seconds) for ephemeral certs the actor will accept:
  # 300 (5 min) unless declared. No Interlace spec states a default, so this
  # schema does, once, as cluster.capnp does: the gateway's reader fills a
  # field its declaration leaves out from it (ADR-0031, amended 2026-12-23).
  # Lower values tighten the blast radius of cert compromise. The lease
  # check refuses a certificate whose window, not_after - not_before, spans
  # more (ADR-0007, amended 2026-12-23).
  maxCertLifetimeSeconds @0 :UInt32 = 300;

  # Whether peer interactions must carry interlock peer-refs (Interlace §6.2).
  # True ⇒ first-class bilateral chain; false ⇒ leases-only relationship.
  # The gateway refuses true: the lease envelope (interlace-spec 0.1.0 §3.1)
  # carries no peer-ref for its lease check to require (ADR-0007, amended
  # 2026-12-23).
  requireInterlock       @1 :Bool;

  # Minimum signature algorithm the actor will accept on incoming certs:
  # ed25519 unless declared. One stricter than the actor's own `algorithm`
  # (an actor that signs with ed25519 and accepts only ml-dsa-44 from peers)
  # waits for a lease check that verifies it: the check verifies Ed25519
  # certificates alone, so the gateway refuses any other value (ADR-0007,
  # amended 2026-12-23).
  minAlgorithm           @2 :Text = "ed25519";
}

struct Metadata {
  # Logical name — "cloister-art", "cloister-mache", "cloister-constellation".
  # Distinct from cloister itself's version; this is the manifest's.
  name    @0 :Text;

  # Semver of this manifest. Bumped by the consumer when their slice changes.
  version @1 :Text;

  # The `_meta` extension namespace this deployment publishes under, e.g.
  # "art.cloister/v1". Projected from cluster.toml's [gateway.metadata].
  # Consumed by the MCP Registry route so the key is read rather than
  # hardcoded. Empty ⇒ runtime default.
  #
  # Append-only ordinal per ADR-0004.
  metaNamespace @2 :Text;
}

# ── Routes: the outer HTTP/SSE multiplexing layer (ADR-0002 §"EdgeRoute") ─

struct Route {
  # Where the route is mounted: it answers only requests at this path or
  # beneath it, segment by segment (ADR-0002, amended 2026-12-24). What it
  # answers there is its kind's claims (`src/manifest/route-claims.ts`), and
  # the router gives a request to the first route in the list whose claims
  # answer it. A kind that serves where a specification or a client looks for
  # it is mounted there, and the gateway refuses that kind at any other path.
  # It refuses a route the routes before it answer in full, too.
  path @0 :Text;

  kind :union {
    # GET <path> → liveness: that the gateway is up, and nothing of its
    # peers (cf. src/routes/health.ts).
    health              @1 :Void;

    # GET|POST <path> → MCP edge (JSON-RPC + SSE), aggregating ToolBackends.
    mcp                 @2 :McpRouteSpec;

    # <path>/* → service binding (Fetcher), with optional prefix strip.
    # Mounted at `/identity`, for the NOTME binding.
    serviceBindingProxy @3 :ServiceBindingProxySpec;

    # <path> and <path>/* → HTTP forward to a URL (read from env var
    # binding). Cloudflare's alone: a workerd config holds no URL, so
    # `cloister cluster generate` refuses one where it renders a config
    # (ADR-0090 §8).
    httpProxy           @4 :HttpProxySpec;

    # GET <path> → Interlace `.well-known` discovery doc, body synthesized
    # at request time from the Gateway's actor + policy fields and the
    # capabilities aggregated across the manifest's mcp routes. Mounted at
    # `/.well-known/interlace/index.json`. See ADR-0007.
    wellKnownInterlace  @5 :Void;

    # GET <path>/:fp → Selective disclosure of peer_attestations rows
    # (cloister-bdef0c). Mounted at `/interlace/peers`. Lease-gated whenever
    # the gate enforces (ADR-0053). See ADR-0007 §11 + threat model §9.
    disclosure          @6 :Void;

    # Multi-format identity discovery bridge — surfaces the cluster's
    # native Interlace identity (actor.pubkey + capabilities) under the
    # OIDC, WebFinger, and Nostr NIP-05 well-known paths, plus a minimal
    # `client_credentials` token endpoint. First non-MCP tenant of the
    # router (per ADR-0002). One route entry covers five concrete paths
    # because they all derive from the same identity surface — adding a
    # path-per-format would multiply manifest entries with no semantic
    # gain. Mounted at `/`, which holds each of its paths:
    # `/.well-known/openid-configuration`, `/.well-known/jwks.json`,
    # `/.well-known/webfinger`, `/.well-known/nostr.json` and
    # `/oauth/token`. cloister-c9922f.
    wellKnownIdentityBridge @7 :Void;

    # OCI Distribution Spec (v1.1) registry (cloister-cabd57). The
    # handler serves all v2/* endpoints under one route declaration,
    # mounted at `/v2`. It answers `/v2/`, `/v2/_catalog`,
    # `/v2/<name>/tags/list`, `/v2/<name>/manifests/<ref>`,
    # `/v2/<name>/blobs/<digest>`, and the uploads beneath
    # `/v2/<name>/blobs/uploads/`. Blob bytes flow from BlobStore;
    # the tag → manifest mapping lives in `TrustStore.registry_tags`.
    # Second non-MCP tenant after `wellKnownIdentityBridge` — together
    # they form the load-bearing demonstration that ADR-0002's
    # protocol-agnostic seam holds. Pulls are anonymous, and a push
    # needs a lease whose scope covers `oci:write:<name>`.
    ociRegistry             @8 :Void;

    # MCP Registry OpenAPI surface — cloister as a private MCP Registry
    # (ADR-0016, cloister-a30e40). The handler serves all v0.1 server
    # discovery endpoints under one route declaration, mounted at
    # `/.well-known/mcp-registry`. It answers:
    #
    #   - `GET /.well-known/mcp-registry/v0.1/servers`        (list)
    #   - `GET /.well-known/mcp-registry/v0.1/servers/{name}` (detail)
    #
    # The server catalog is synthesized from the manifest's mcp routes —
    # one server.json per externally-shaped backend (mcpProxy and
    # leylineNet today; DO-backed BeadStore is intra-cluster, omitted).
    # Read-only in this phase; write endpoints (`/publish`) are deferred.
    # See ADR-0016 + docs/integration/mcp-client.md §"Registry discovery".
    wellKnownMcpRegistry    @9 :Void;

    # Interlace 0.2.0 archival CA bundle endpoint (RECEIPTS.md §2.3, §2.7).
    # Mounted at `/interlace/ca-bundle`, it serves GET /interlace/ca-bundle
    # (list) and GET /interlace/ca-bundle/<epoch> (per-epoch bundle).
    # V-archival verifiers fetch retired-epoch pubkeys + compromise notices
    # via this surface to replay receipts after key rotation.
    # Backed by TrustStore.actor_ca_bundle table (cloister-ae713f).
    caBundle                @10 :Void;

    # `cloister/credential-isolation/v1` route — ADR-0024, cloister-8f57f0.
    # Mounted at `/vault/proxy`, it answers `/vault/proxy/<service>/<rest...>`.
    # Lease-gated whenever the gate enforces (ADR-0053; deployment-binding
    # granularity, same contract as the MCP edge route).
    #
    # The five injection strategies (Bearer / Basic / named header /
    # queryParam / bodyField) + per-(peerFp, service) rate limit + audit
    # receipts + no-plaintext-leak invariants are all wired through the
    # handler in `src/routes/vault-proxy.ts` (29 baseline tests green per
    # PRs #29-#32). Credential-store seam in `src/routes/vault-proxy-
    # credential-store.ts` (PR #33).
    #
    # Carries a `VaultProxySpec` rather than Void so the operator can name
    # the `bundleIdName` the route uses to address its vault DO
    # (`env.VAULT_STORE.idFromName(bundleIdName)`). Per ADR-0021, each
    # bundle in the cluster gets its own DO instance via a distinct
    # `idFromName(...)` namespace. Pre-X-3 the literal `"router"` was
    # hardcoded in the route handler, so any second `vaultProxy` route
    # would collapse to the same DO + inherit the same MAX_INFLIGHT cap
    # (Bundle F4 + DoS F2 from the 2026-05-18 adversarial cycle).
    # Post-X-3 the manifest names the binding seam. Empty string
    # defaults to `"router"` for back-compat with single-bundle deploys.
    # Per cloister-6f06cc / X-3 cluster.
    vaultProxy              @11 :VaultProxySpec;

    # Per-tenant dispatch route (ADR-0030 §A2 / cloister-0f144c).
    # Routes inbound requests to the matching per-tenant workerd via a
    # service-binding Fetcher declared in config.capnp. Two match
    # modes (SNI + path-prefix) — operator picks per tenant in the
    # routing table. Each row answers beneath the route's path: an SNI row
    # every path at its host, so its route is mounted at `/`, and a
    # path-prefix row its prefix and every path beneath it.
    #
    # The route is the entry-point for multi-tenant deployments; lease
    # verification still happens BEFORE dispatch (the per-tenant scope
    # is part of lease verification per ADR-0007). Unknown tenant
    # collapses into a constant-time 404 per threat-model §13.7.1 (no
    # peer-existence oracle across tenants).
    tenantDispatch          @12 :TenantDispatchSpec;
  }
}

# ── TenantDispatchSpec (ADR-0030 §A2 / cloister-0f144c) ──────────────────
#
# Per-tenant dispatch table for the multi-tenant router. Each entry
# names a tenant + match mode + match value + service binding to
# forward to. The router does O(1) SNI hash-table lookup + first-match
# path-prefix scan; mixed mode is permitted (different tenants may use
# different modes within the same table).
#
# Operator declares the table in cluster.toml / cluster.capnp; the
# corresponding service bindings are declared in config.capnp /
# wrangler.toml (the standard cloister convention for Fetcher bindings
# to sibling Workers).

struct TenantDispatchSpec {
  # Table rows. A request for an SNI row's host goes to that row, whichever
  # routes come before this one (ADR-0002, amended 2026-12-26). Any other this
  # route is given goes to the first path-prefix row, in order, that holds its
  # path. SNI uniqueness is asserted at instantiation, and the gateway refuses
  # a row the rows before it answer in full (ADR-0002, amended 2026-12-24).
  tenants @0 :List(TenantDispatchRow);
}

struct TenantDispatchRow {
  # Tenant identifier — must satisfy the kek-scope.ts tenantName
  # validator (a-z / 0-9 / hyphen / dot) so it can serve as the HKDF
  # info segment in cluster-tier KEK derivation (ADR-0030 §A3).
  name @0 :Text;

  # Match mode. Empty / unknown rejected at instantiation.
  #   "sni"         — exact host-header match against `matchValue`
  #   "path-prefix" — pathname starts-with match against `matchValue`;
  #                   the prefix is STRIPPED before forwarding so the
  #                   tenant sees the inner path
  mode @1 :Text;

  # Match value — interpretation depends on `mode`.
  #   For "sni":         the hostname (e.g. "alice.cluster.example.com")
  #   For "path-prefix": the path prefix (e.g. "/t/alice")
  matchValue @2 :Text;

  # Service binding name (Fetcher) to forward the request to. Must be
  # declared in config.capnp / wrangler.toml. The runtime calls
  # `env[binding].fetch(request)` after stripping the prefix (path-prefix
  # mode) or as-is (sni mode).
  binding @3 :Text;
}

# ── VaultProxySpec: per-route config for `vaultProxy` Route.kind ──────────
#
# Carries the per-bundle isolation seam (ADR-0021): the `bundleIdName`
# the route passes to `env.VAULT_STORE.idFromName(...)`. Each distinct
# `bundleIdName` yields a distinct vault DO instance with independent
# SQLite storage + independent rate buckets + independent inflight cap.
#
# Empty `bundleIdName` defaults to `"router"` (back-compat with
# single-bundle deploys that shipped before X-3 / cloister-6f06cc).
# A gateway has one `vaultProxy` route, and so one name: each claims
# `/vault/proxy`, and a declaration with a second is refused
# (`checkGateway`, src/manifest/check.ts).

struct VaultProxySpec {
  # Logical bundle name passed to `env.VAULT_STORE.idFromName(...)`.
  # Empty → defaults to "router". Each distinct value yields an
  # independent vault DO instance per ADR-0021.
  bundleIdName @0 :Text;
}

# ── McpRoute: the inner ToolBackend dispatch layer ────────────────────────

struct McpRouteSpec {
  backends @0 :List(Backend);

  # The tools whose calls the gateway attests (ADR-0012, amended 2026-12-27).
  # Before it asks a tool's backend, the gateway writes a row in its peer's
  # chain that names the request, and before it answers the client, one that
  # names the answer. It keeps the bytes of both.
  attests  @1 :List(AttestedTool);
}

# A tool the gateway attests each call of. The gateway writes the record of
# what a call asked for and of what its tool answered, so it holds for a tool
# another server runs, whatever that server keeps. Name the tools that write.
# `bead_create` is not one of them: the gateway writes that bead itself, and
# its attestation with it.
struct AttestedTool {
  # The tool's name, as the route lists it. A declaration that names a tool no
  # backend of the route can list, or names one twice, is refused.
  tool   @0 :Text;

  # Where the tool's answer names the bead it wrote, as a JSON Pointer
  # (RFC 6901) into the tool's value: its `structuredContent`, or else the JSON
  # of its one text. The answer's row carries that id (`bead_id`), which the
  # audit finds a bead's rows by. Empty where the answer names none.
  beadId @1 :Text;
}

struct Backend {
  # Human-friendly id, must be unique within the McpRouteSpec.
  # Surfaced in error messages — keep stable across minor reconfigs.
  name          @0 :Text;

  # Tool-name prefix: every tool the backend declares starts with it, and so
  # does every name an mcpProxy backend lists for its upstream's tools
  # (ADR-0006, amended 2026-12-23). Two backends that can list one name are
  # a build error, whatever their prefixes; a backend whose tools are all
  # declared handles those alone (ADR-0002, amended 2026-12-22).
  handlesPrefix @1 :Text;

  kind :union {
    # bead_*-style: stub.fetch keyed by an arg (typically `repo`).
    durableObject  @2 :DoBackend;

    # OBSOLETE — ordinal @3 permanently reserved.
    #
    # Was the original `httpForward` MCP-Proxy-Server lifecycle binding
    # before ADR-0015 Phase 1 renamed it to `mcpProxy` at ordinal @7.
    # Capnp's wire-evolution rule forbids ordinal reuse, so this slot is
    # permanently held (the symbolic name is allowed to change but the
    # ordinal isn't). The runtime no longer dispatches this variant and
    # the TS BackendKind no longer accepts it — a declaration with an
    # `httpForward` backend is refused when it is read
    # (`parseGatewayDeclaration`, src/manifest/declaration.ts), not
    # served silently.
    #
    # DO NOT REUSE @3 for any other field. DO NOT remove this declaration
    # without leaving an equivalent reserved-marker — capnp clients would
    # treat the slot as available otherwise.
    httpForward    @3 :HttpForwardBackend;

    # workerd Fetcher service binding (notme-bot, future internal Workers).
    serviceBinding @4 :ServiceBindingBackend;

    # Unix-domain-socket forward — placeholder; reserves the kind.
    udsForward     @5 :UdsForwardBackend;

    # leyline-net wire to cloister-companion (ADR-0005). cloister sends
    # capnp ToolCall frames over loopback HTTP; companion decodes, forwards
    # to the upstream by `upstreamId`, and returns a capnp ToolResult.
    # cloister-5183bc / cloister-46fc1a — backend wired.
    leylineNet     @6 :LeylineNetBackend;

    # MCP Proxy Server upstream (ADR-0015 Phase 1, SEP-XXXX).
    #
    # This is the spec-aligned form of the legacy `httpForward` variant.
    # The shape of `HttpForwardBackend` is unchanged; only the name and
    # the doc framing differ. Naming the kind `mcpProxy` makes the
    # implementor's mental model (and code-review attention) align with
    # the MCP Specification's Lifecycle and Security Best Practices
    # documents — see ADR-0015 for the rationale.
    #
    # It is the one variant of this shape a declaration may use: the
    # `httpForward` field at ordinal @3 only holds its ordinal, and a
    # declaration that uses it is refused when it is read (see its comment).
    mcpProxy       @7 :HttpForwardBackend;
  }
}

# ── Backend kinds ─────────────────────────────────────────────────────────

struct DoBackend {
  # Name of the DurableObjectNamespace binding (e.g. "BEAD_STORE").
  binding @0 :Text;

  # Argument key whose value names the DO instance (e.g. "repo").
  # The runtime calls `ns.idFromName(args[keyArg])`.
  keyArg  @1 :Text;

  # Tools this backend advertises in tools/list. Aggregated across all
  # backends in this McpRouteSpec; duplicate names = build error.
  tools   @2 :List(McpTool);
}

struct HttpForwardBackend {
  # Name of the text-var binding holding the URL (e.g. "LLO_MCP_URL").
  #
  # Precedence: when `serviceBinding` (ordinal @6) is non-empty AND the
  # corresponding env binding is a workerd Fetcher (i.e. resolves via the
  # ServiceBinding-as-syscall path declared in config.capnp), the runtime
  # uses `env[serviceBinding].fetch(...)` and ignores `urlBinding`.
  # Otherwise it falls back to `fetch(env[urlBinding] + path)`. Both
  # fields are populated in the standard ART manifest so the same shape
  # works locally (Service binding → external server) and on CF prod
  # (URL var → public-internet fetch).
  urlBinding @0 :Text;

  # Asserted catalog. With `dynamicTools = false` (default) this is the full
  # tools/list cloister advertises for this backend. With `dynamicTools = true`
  # this is an *override* set: any name present here pins to the Asserted
  # schema even when the upstream Derived catalog includes the same name.
  # Empty list + dynamicTools=true means "fully Derived from upstream."
  tools      @1 :List(McpTool);

  # When true, cloister fetches `tools/list` from `urlBinding` at request
  # time and caches the result with a TTL (default 60s). Each upstream tool
  # the backend claims is listed as `${stripPrefix}${upstream_name}`, the
  # name a call of it is sent back by (ADR-0006, amended 2026-12-23).
  dynamicTools @2 :Bool;

  # Prefix to remove from tool names before forwarding `tools/call`, and so
  # the prefix each upstream tool is listed with (ADR-0006, amended
  # 2026-12-23). For an upstream that uses bare names (mache: `get_overview`)
  # and is being namespaced behind cloister (listed as `mache_get_overview`),
  # set this to the namespace prefix (`"mache_"`). For an upstream that
  # already prefixes its tools (LLO: `lsp_hover`), leave empty — no stripping.
  stripPrefix @3 :Text;

  # When true, cloister speaks MCP Streamable HTTP per spec: POST `initialize`
  # first, capture the `Mcp-Session-Id` response header, send it on every
  # subsequent `tools/list` and `tools/call`. Required for mark3labs/mcp-go
  # servers (mache, rsry) which reject requests without a well-formed session
  # ID. Leave false for genuinely stateless upstreams (LLO daemon).
  requiresSession @4 :Bool;

  # Retired (ADR-0015, amended 2026-12-23). It held the protocol mode as
  # text, and the proxy read every text but "next" and "auto" as "current",
  # so a mode it does not implement, a misspelt one among them, ran the
  # 2025-11-25 lifecycle without a word. The mode is `protocolMode @8`
  # below, and the gateway's declaration reader refuses a value here.
  #
  # The ordinal STAYS (ADR-0004): only the NAME changed, which is safe
  # because capnp puts ordinals on the wire and names only in generated
  # code. A declaration written before the rename names the mode
  # `protocolMode`, which is the new field's name, and holds a mode the
  # enum holds, or none: the gateway's minimal form leaves out an empty
  # text. Do not reuse @5 for anything else.
  protocolModeRetired @5 :Text;

  # Name of a workerd Service binding (Fetcher) that resolves to this
  # backend (e.g. "MACHE_MCP"). When non-empty, the runtime calls
  # `env[serviceBinding].fetch(req)` instead of `fetch(env[urlBinding] + path)`.
  # This is the workerd-native shape: config.capnp declares an
  # `external = (address = "...", http = ())` service entry, and a Worker
  # `service` binding that points at it; the upstream traffic flows
  # through that named service rather than through the catch-all
  # `internet` egress (which would otherwise need to allow loopback or
  # private CIDRs to reach in-cluster bundles).
  #
  # When empty or unset, the runtime falls back to the legacy
  # `urlBinding`-based `fetch()`. Both fields are populated by the
  # standard ART manifest — the workerd-local config picks the Service
  # binding path; CF-prod (which can't declare `external` services)
  # picks the URL-var path. Append-only ordinal; introduced by
  # cloister-b65a20 alongside `external` service entries in
  # config.capnp.
  serviceBinding @6 :Text;

  # Explicit list of the upstream tools this backend lists, by the names
  # the upstream lists them under. When non-empty, the backend lists just
  # these, each as `${stripPrefix}${name}`, which must start with
  # `handlesPrefix`. When empty (default), it lists each upstream tool whose
  # listed name starts with `handlesPrefix`, and the build refuses one whose
  # `handlesPrefix` is empty too. Only a backend with `dynamicTools` claims
  # (ADR-0006, amended 2026-12-23).
  #
  # Operators rarely write this by hand; the resolver (P3) populates
  # it from a server.json `_meta.art.cloister/v1.groups[].upstreamNames`
  # block so a single upstream MCP server can be split across N
  # backend declarations in the generated manifest. Per cloister-8ede3f.
  claims @7 :List(Text);

  # Per-upstream protocol mode (ADR-0015 Phase 2 / SEP-2575 / SEP-2567,
  # amended 2026-12-23): which revision of MCP the gateway speaks to the
  # upstream, one of the modes `ProtocolMode` holds. A declaration that
  # leaves it out has the default, `current`, the enum's first enumerant;
  # one that names another mode is refused when it is read.
  protocolMode @8 :ProtocolMode;
}

# The revisions of MCP the gateway speaks to an mcpProxy upstream (ADR-0015
# Phase 2, amended 2026-12-23).
enum ProtocolMode {
  # MCP 2025-11-25: `initialize`, then `notifications/initialized`, and the
  # captured `Mcp-Session-Id` on every later request when the backend
  # requires a session.
  current @0;
  # MCP 2026-07-28, sessionless: every request carries the
  # `MCP-Protocol-Version` header and a `_meta` block with `clientInfo`,
  # `clientCapabilities` and `protocolVersion`; the catalog is read through
  # `server/discover`, not `initialize`. No `Mcp-Session-Id`, and no
  # `notifications/initialized`.
  next @1;
  # `next` first, and `current` once the upstream refuses `server/discover`
  # or a call, for as long as the gateway runs. A refusal that only a server
  # of `next`'s revision gives is no sign of an older one (ADR-0015, amended
  # 2026-12-26).
  auto @2;
}

struct ServiceBindingBackend {
  # Name of the Fetcher binding.
  binding @0 :Text;

  tools   @1 :List(McpTool);
}

struct UdsForwardBackend {
  # Path to the UDS socket the upstream listens on (e.g.
  # "/run/cloister-uds/mache.sock"). workerd can't dial AF_UNIX from JS,
  # so the runtime POSTs a capnp ToolCall to cloister-companion (the one
  # the two bindings below name) with two HTTP headers:
  #   X-Cloister-Transport: uds
  #   X-Cloister-Socket-Path: <socketPath>
  # Companion then dials the socket and proxies the bytes. See
  # ADR-0005 amendment 2026-05-10 (cloister-46fc1a).
  socketPath @0 :Text;

  tools      @1 :List(McpTool);

  # The companion the calls go through, by one name for each deployment path,
  # as an mcpProxy backend names its upstream (ADR-0005, amended 2026-12-27).
  # A backend gives at least one.
  #
  # Name of the Fetcher Service binding workerd reaches it through: the env
  # row the gateway's host binds to its connection to the companion
  # (ADR-0075 §13).
  companionBinding    @2 :Text;

  # Name of the text-var binding holding its HTTP URL on Cloudflare, which has
  # no `external` services.
  companionUrlBinding @3 :Text;
}

# leyline-net backend (ADR-0005). The companion is the one the two bindings
# below name; it routes by `upstreamId` to the actual backend
# (rsry/mache/notme/llo). Wire schema lives at wire/cloister.capnp; runtime is
# Phase 2D-codec / 2D-wire (cloister-5183bc).
struct LeylineNetBackend {
  # Name of the text-var binding holding cloister-companion's HTTP URL on
  # Cloudflare (UdsForwardBackend.companionUrlBinding).
  companionUrlBinding @0 :Text;

  # Logical id the companion uses to route to the actual upstream.
  # Companion-side configuration maps this to a transport (UDS / TCP / capnp-RPC).
  upstreamId          @1 :Text;

  tools               @2 :List(McpTool);

  # Name of the Fetcher Service binding workerd reaches the companion through
  # (UdsForwardBackend.companionBinding).
  companionBinding    @3 :Text;
}

# ── Non-MCP routes ────────────────────────────────────────────────────────

struct ServiceBindingProxySpec {
  # Name of the Fetcher binding (e.g. "NOTME").
  binding      @0 :Text;

  # Retired (ADR-0075 §18). It named the host of the upstream URL, which the
  # route wrote as a literal and never read from here; a request through the
  # binding now names the authority the gateway's host dials. The ordinal
  # stays (ADR-0004), and `parseGatewayDeclaration` refuses a value.
  upstreamHost @1 :Text;

  # What comes off a request's path before it is forwarded, in whole segments:
  # this route's path, one above it, or nothing (empty). Any other is refused
  # (ADR-0002, amended 2026-12-25).
  stripPrefix  @2 :Text;
}

struct HttpProxySpec {
  # Name of the text-var binding holding the upstream URL, which Cloudflare
  # binds; a workerd config holds no URL (ADR-0090 §5).
  # A request's path and query go beneath the URL, so it is http or https with
  # no username, password, query or fragment (ADR-0002, amended 2026-12-25).
  urlBinding  @0 :Text;

  # What comes off a request's path before it is forwarded, in whole segments:
  # this route's path, one above it, or nothing (empty). Any other is refused
  # (ADR-0002, amended 2026-12-25).
  stripPrefix @1 :Text;
}

# ── MCP tool descriptor ───────────────────────────────────────────────────

struct McpTool {
  name            @0 :Text;
  description     @1 :Text;

  # JSON Schema for the tool's input. Stored as raw JSON text to round-trip
  # without losing fidelity — capnp doesn't model JSON Schema natively, and
  # the MCP wire format wants the JSON back verbatim. The runtime
  # `JSON.parse`s this once at startup.
  inputSchemaJson @2 :Text;
}
