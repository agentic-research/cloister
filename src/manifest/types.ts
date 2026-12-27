/**
 * TS mirror of the Cap'n Proto schema in `manifest/cloister.capnp`.
 *
 * The gateway reads its declaration, `gateway/gateway.json`, as a `Gateway`
 * (`readGatewayDeclaration`, ./declaration.ts, ADR-0090): the zod schema
 * generated from `manifest/cloister.capnp` (src/generated/cloister.zod.ts)
 * parses it, and this file types the result. Schema and TS types are kept in
 * sync by hand — `manifest/cloister.capnp` is the source of truth; this file
 * is a faithful mirror so the code that reads a declaration gets end-to-end
 * type safety.
 *
 * Schema-evolution rules: see comments in `manifest/cloister.capnp`. The TS
 * union types use object-with-single-key (matching capnp's JSON encoding of
 * unions) — exactly one variant key is present on each value.
 */

import type { BindingName } from "../core-env.ts";
import type { ProtocolMode } from "../generated/cloister.zod.ts";

/**
 * The revisions of MCP the gateway speaks to an mcpProxy upstream: the
 * `ProtocolMode` enum of `manifest/cloister.capnp`, as its generated zod
 * reads it, so the modes are stated once (ADR-0015 Phase 2, amended
 * 2026-12-23).
 */
export type { ProtocolMode };

// ── Top-level ─────────────────────────────────────────────────────────────

export interface Gateway {
  metadata: Metadata;
  routes:   readonly Route[];
  /**
   * Interlace identity (ADR-0007). Empty `actor.fingerprint` opts out of
   * the `/.well-known/interlace/` discovery doc.
   */
  actor:    Actor;
  /** Interlace policy advertised in the `.well-known/interlace/` doc. */
  policy:   InterlacePolicy;
  /**
   * MCP protocol versions this gateway advertises (ADR-0015 Phase 2 /
   * cloister-a35fdb / SEP-2575). Empty ⇒ runtime default of just the
   * current-spec version. Declare both the legacy ("2025-11-25") and
   * sessionless ("2026-07-28") version strings here for dual-stack
   * deployments.
   */
  supportedProtocolVersions?: readonly string[];
  /**
   * `cloister/credential-isolation/v1` service registry (cloister-8f57f0,
   * ADR-0024). Each entry declares (service-name → upstream-base-URL,
   * injection strategy, allow-list, rate limit). Consumed by the
   * `vaultProxy` Route at instantiate time — the route's URL parser
   * (`/vault/proxy/<service>/<path>`) keys the lookup. Empty / omitted
   * ⇒ no services declared; every `/vault/proxy/*` request returns 404
   * (safe-closed default).
   */
  vaultProxyServices?: readonly VaultProxyServiceConfig[];
}

/**
 * Manifest-side declaration of a `cloister/credential-isolation/v1`
 * upstream service. Mirrors the capnp `VaultProxyService` struct.
 *
 * Runtime conversion to the route's `VaultProxyService` shape (which
 * uses a TS-discriminated-union injection) lives in
 * `./vault-proxy-services.ts`. Same pure module is invoked by
 * `checkGateway` (./check.ts), wherever a declaration is read — the
 * gateway at start and `cloister cluster generate` before it writes one —
 * and by `src/manifest/runtime.ts`.
 *
 * **`defaultAllowedSubs` is optional**: capnp's JSON encoding and the
 * declaration's minimal form both leave out a default-empty list. The zod
 * parse fills it with `[]`, but a value handed to `instantiate` without
 * that parse can lack it, so `buildServiceRegistry` treats `undefined` as
 * `[]` (the safe-closed default — deny-all).
 */
export interface VaultProxyServiceConfig {
  name:                string;
  upstreamBaseUrl:     string;
  defaultAllowedSubs?: readonly string[];
  rateLimitPerMinute:  number;
  injection:           VaultProxyInjection;
}

/**
 * Discriminated union of injection strategies. Object-with-single-key
 * shape matches capnp's JSON encoding of unions.
 */
export type VaultProxyInjection =
  | { authorizationBearer: null }
  | { authorizationBasic:  null }
  | { headerNamed:         { name: string } }
  | { queryParam:          { name: string } }
  | { bodyField:           { path: string } }
  | { passthrough:         null };

export interface Metadata {
  name:    string;
  version: string;
  /**
   * `_meta` extension namespace this deployment publishes under, e.g.
   * `"art.cloister/v1"`. Projected from cluster.toml. Empty ⇒ runtime default.
   */
  metaNamespace?: string;
}

// ── Interlace identity + policy (ADR-0007) ────────────────────────────────

export interface Actor {
  /**
   * "sha256:" and the 64 lowercase hex digits of the SHA-256 of the master
   * public key, which `checkGateway` holds it to. Empty, `INTERLACE_ACTOR_FP`
   * gives it, and with neither the gateway publishes no actor.
   */
  fingerprint:     string;
  /** The master key's algorithm: ed25519 unless declared, the one `checkGateway` admits. */
  algorithm:       string;
  /**
   * The binding that holds the master public key, its 32 bytes in base64 or
   * base64url, which the identity routes publish only as the key `fingerprint`
   * names (`declaredActor`, src/routes/published-actor.ts). Left out, they
   * publish no key, as they do when the binding's value is empty; a cluster
   * that declares none of them gives none.
   */
  pubkeyBinding:   BindingName<"text"> | "";
  /** URL to attestation chain repo, or empty for in-DO storage. */
  attestationRepo: string;
  /** Off-platform endpoint (CF Tunnel hostname, etc.), or empty. */
  tunnelEndpoint:  string;
}

export interface InterlacePolicy {
  /**
   * Max ephemeral-cert lifetime (seconds): 300 unless declared, the schema's
   * default. The lease check refuses a certificate whose window spans more.
   */
  maxCertLifetimeSeconds: number;
  /** Peer interactions must carry interlock peer-refs (§6.2). `checkGateway` refuses true: the lease envelope carries none. */
  requireInterlock:       boolean;
  /** Minimum cert algorithm accepted from peers: ed25519 unless declared, the one `checkGateway` admits. */
  minAlgorithm:           string;
}

// ── Routes ────────────────────────────────────────────────────────────────

export interface Route {
  /**
   * Where the route is mounted: it answers only requests at this path or
   * beneath it, segment by segment (ADR-0002, amended 2026-12-24). What it
   * answers there is its kind's claims (`./route-claims.ts`).
   */
  path: string;
  kind: RouteKind;
}

/**
 * Capnp unions encode in JSON as a single sibling field whose name is
 * the active variant's name and whose value is the variant's payload —
 * which TypeScript matches with the object-with-single-key shape below.
 *
 * This is the default `capnp eval -o json` behavior when the schema does
 * NOT use the `$jsonDiscriminator` / `$jsonFlatten` annotations from
 * `capnp/compat/json.capnp`. cloister's manifest schema uses neither,
 * so we can rely on the single-key form. capnproto.org doesn't document
 * the default in prose; the json.capnp annotation file is the
 * authoritative source for opt-in alternatives, and the absence of
 * those annotations on this schema implies the single-key default.
 */
export type RouteKind =
  | { health:                  null }
  | { mcp:                     McpRouteSpec }
  | { serviceBindingProxy:     ServiceBindingProxySpec }
  | { httpProxy:               HttpProxySpec }
  | { wellKnownInterlace:      null }
  | { disclosure:              null }
  /**
   * Multi-format identity discovery bridge (cloister-c9922f). First non-MCP
   * tenant. Handler internally serves five concrete paths derived from
   * the same identity surface:
   *
   *   - `/.well-known/openid-configuration`  (OIDC discovery, RFC 8414)
   *   - `/.well-known/jwks.json`             (RFC 7517 + RFC 8037 EdDSA)
   *   - `/.well-known/webfinger`             (JRD, RFC 7033)
   *   - `/.well-known/nostr.json`            (NIP-05)
   *   - `/oauth/token`                       (client_credentials grant)
   *
   * Mounted at `/`, which holds each of the paths above. See
   * `src/routes/well-known-identity.ts`.
   */
  | { wellKnownIdentityBridge: null }
  /**
   * OCI Distribution Spec (v1.1) registry (cloister-cabd57). Handler
   * serves all `v2/*` endpoints under one route declaration, mounted at
   * `/v2`. It answers a read, by `GET` or its `HEAD`, to anyone:
   *
   *   - `GET    /v2/`                              (version handshake)
   *   - `GET    /v2/_catalog`                      (repo listing)
   *   - `GET    /v2/<name>/tags/list`              (tag listing)
   *   - `GET    /v2/<name>/manifests/<reference>`  (manifest bytes)
   *   - `GET    /v2/<name>/blobs/<digest>`         (blob bytes, or a range of them)
   *
   * and each request of a push to a lease that covers `oci:write:<name>`:
   *
   *   - `POST   /v2/<name>/blobs/uploads/`         (a blob, begun or whole)
   *   - `PATCH  /v2/<name>/blobs/uploads/<uuid>`   (a chunk of it)
   *   - `GET    /v2/<name>/blobs/uploads/<uuid>`   (how much has arrived)
   *   - `PUT    /v2/<name>/blobs/uploads/<uuid>`   (its end)
   *   - `DELETE /v2/<name>/blobs/uploads/<uuid>`   (its end, given up)
   *   - `PUT    /v2/<name>/manifests/<reference>`  (a manifest)
   *
   * Blob bytes flow from `BlobStore`; the tag → manifest mapping lives
   * in `TrustStore.registry_tags`. See `src/routes/oci-registry.ts`.
   */
  | { ociRegistry:             null }
  /**
   * MCP Registry OpenAPI surface — cloister as a private MCP Registry
   * (ADR-0016, cloister-a30e40). One Route declaration covers all the
   * v0.1 server-discovery sub-paths because the handler's URLPatterns
   * match them internally:
   *
   *   - `GET /.well-known/mcp-registry/v0.1/servers`         (list)
   *   - `GET /.well-known/mcp-registry/v0.1/servers/{name}`  (detail)
   *
   * Mounted at `/.well-known/mcp-registry`. The server catalog is
   * synthesized from the manifest's mcp routes (one server.json per
   * externally-shaped backend; mcpProxy + leylineNet today). Read-only in
   * this phase.
   *
   * See `src/routes/well-known-mcp-registry.ts`.
   */
  | { wellKnownMcpRegistry:    null }
  /**
   * Interlace 0.2.0 archival CA bundle endpoint (RECEIPTS.md §2.3, §2.7).
   * Mounted at `/interlace/ca-bundle`; it answers `GET /interlace/ca-bundle`
   * and `GET /interlace/ca-bundle/<epoch>`.
   * Backed by TrustStore.actor_ca_bundle table. Per cloister-ae713f.
   *
   * See `src/routes/ca-bundle.ts`.
   */
  | { caBundle:                null }
  /**
   * `cloister/credential-isolation/v1` route (ADR-0024, cloister-8f57f0).
   * Mounted at `/vault/proxy`; it answers `/vault/proxy/<service>/<rest>`.
   * The five injection strategies + identity
   * gates + streaming pass-through + audit receipts + per-(peerFp, service)
   * rate limit + no-plaintext-leak invariants are all wired through
   * `src/routes/vault-proxy.ts` (29 baseline tests green per PRs #29-#32).
   *
   * Composition root supplies the credential store; the service-config
   * resolver is manifest-driven from `Gateway.vaultProxyServices`.
   * A fresh deploy returns a constant-shape denial until the operator
   * declares a service, stores a credential, and opts in allowed peers.
   *
   * See `src/routes/vault-proxy-route.ts`.
   */
  | { vaultProxy:              VaultProxySpec }
  /**
   * Per-tenant dispatch — routes inbound requests to the matching
   * per-tenant workerd via a service-binding Fetcher. Two match modes
   * (SNI / path-prefix) — operator picks per tenant in the table.
   *
   * Lease verification still happens BEFORE dispatch (the per-tenant
   * scope is part of lease verification per ADR-0007). Unknown tenant
   * collapses into a constant-time 404 per threat-model §13.7.1.
   *
   * See `src/routes/tenant-dispatch.ts`. ADR-0030 §A2 / cloister-0f144c.
   */
  | { tenantDispatch:          TenantDispatchSpec };

/**
 * Per-route config for the `vaultProxy` Route.kind. Mirror of
 * `manifest/cloister.capnp:VaultProxySpec`.
 *
 * `bundleIdName` is the logical bundle name the route passes to
 * `env.VAULT_STORE.idFromName(...)`. Per ADR-0021 each distinct value
 * yields an independent vault DO instance with independent SQLite +
 * rate buckets + inflight cap. Empty string defaults to `"router"`
 * (back-compat with single-bundle deploys that shipped before X-3 /
 * cloister-6f06cc).
 */
export interface VaultProxySpec {
  bundleIdName: string;
}

/**
 * Per-tenant dispatch table for the multi-tenant router (ADR-0030 §A2
 * / cloister-0f144c). Mirrors `manifest/cloister.capnp:TenantDispatchSpec`.
 *
 * The router does O(1) SNI hash-table lookup + first-match path-prefix
 * scan; mixed mode is permitted (different tenants may use different
 * modes within the same table). An SNI row answers every request for its
 * host, whichever routes come before this one, and a path-prefix row
 * beneath the route's path (`tenantRowClaims`, `./route-claims.ts`).
 */
export interface TenantDispatchSpec {
  readonly tenants: readonly TenantDispatchRow[];
}

/**
 * One row in the per-tenant dispatch table.
 *
 * `name` — tenant identifier; must satisfy `vault/src/kek-scope.ts`
 *          tenantName validator (a-z / 0-9 / hyphen / dot).
 * `mode` — either `"sni"` (exact host-header match) or
 *          `"path-prefix"` (prefix match, prefix stripped before forward).
 * `matchValue` — interpretation depends on `mode`.
 * `binding` — service binding name (Fetcher) declared in config.capnp.
 */
export interface TenantDispatchRow {
  readonly name: string;
  readonly mode: string;
  readonly matchValue: string;
  readonly binding: BindingName<"service">;
}

export interface McpRouteSpec {
  backends: readonly Backend[];
  /**
   * The tools whose calls the gateway attests, what each call asked for and
   * what its tool answered (ADR-0012, amended 2026-12-27). A declaration read
   * by its schema always has the list.
   */
  attests?: readonly AttestedTool[];
}

/** A tool the gateway attests each call of (`src/routes/attested-call.ts`). */
export interface AttestedTool {
  /** The tool's name, as the route lists it. */
  tool:   string;
  /**
   * Where the tool's answer names the bead it wrote: a JSON Pointer
   * (RFC 6901) into the tool's value (`toolValue`, src/backends.ts), or the
   * empty text where it names none.
   */
  beadId: string;
}

export interface Backend {
  name:          string;
  handlesPrefix: string;
  kind:          BackendKind;
}

export type BackendKind =
  | { durableObject:  DoBackend }
  /**
   * MCP Proxy Server upstream (ADR-0015 Phase 1). Implemented by
   * `McpProxyToolBackend` at `src/manifest/backends/mcp-proxy.ts`.
   * Surfaces the MCP-spec obligations the implementor must satisfy
   * (Lifecycle §3.1, Security Best Practices — token passthrough,
   * redirect_uri validation).
   *
   * Note: the capnp schema retains the `httpForward @3` ordinal as
   * permanently reserved (capnp evolution rule — ordinals never reused).
   * The TS BackendKind leaves that variant out, and a declaration that
   * uses it is refused when it is read (`parseGatewayDeclaration`,
   * src/manifest/declaration.ts).
   */
  | { mcpProxy:       HttpForwardBackend }
  | { serviceBinding: ServiceBindingBackend }
  | { udsForward:     UdsForwardBackend }
  | { leylineNet:     LeylineNetBackend };

// ── Backend kinds ─────────────────────────────────────────────────────────

export interface DoBackend {
  binding: BindingName<"namespace">;
  keyArg:  string;
  tools:   readonly McpToolSpec[];
}

export interface HttpForwardBackend {
  /**
   * Name of the text-var binding holding the upstream URL (e.g.
   * `"MACHE_MCP_URL"`). Precedence: when `serviceBinding` (below) is
   * non-empty AND the corresponding env binding is a workerd `Fetcher`,
   * the runtime uses `env[serviceBinding].fetch(...)` instead and
   * `urlBinding` is unused for this request. Both fields are typically
   * populated so the same manifest works locally (Service binding →
   * `external` server in config.capnp) and on CF prod (URL var → public
   * internet fetch).
   *
   * Cloudflare binds it, and workerd does not: Cloudflare has no external
   * services, and a text binding in a workerd config holds no http(s) URL
   * (Inv 16 (e), ADR-0075 §14), so workerd reaches the peer through
   * `serviceBinding` alone.
   */
  urlBinding:    BindingName<"text", "cloudflare">;
  tools:         readonly McpToolSpec[];
  /**
   * When true, `tools/list` is fetched from `urlBinding` at request time and
   * cached with a TTL. See ADR-0006. The `tools` field becomes an override
   * set: names present pin to the Asserted schema even when upstream emits
   * the same name; an empty list means "fully Derived from upstream."
   */
  dynamicTools?: boolean;
  /**
   * Prefix removed from tool names before forwarding `tools/call`, and so the
   * prefix each upstream tool is listed with (`ProxyToolNames`,
   * `./spec.ts`; ADR-0006, amended 2026-12-23). Empty or absent ⇒ neither,
   * for an upstream whose names already carry the prefix, e.g. `lsp_*`.
   */
  stripPrefix?:  string;
  /**
   * When true, cloister performs the MCP Streamable HTTP `initialize`
   * handshake on first contact and sends the captured `Mcp-Session-Id` on
   * every subsequent request. Required for mark3labs/mcp-go upstreams.
   * Leave false for LLO-style genuinely-stateless servers.
   */
  requiresSession?: boolean;
  /**
   * Per-upstream protocol mode (ADR-0015 Phase 2 / cloister-a35fdb /
   * SEP-2575 + SEP-2567, amended 2026-12-23):
   *
   *   - `"current"`: MCP 2025-11-25. `initialize` + optional sessions.
   *   - `"next"`: sessionless. Each outbound request carries an
   *     `MCP-Protocol-Version` HTTP header and a `_meta` block with
   *     `clientInfo` / `clientCapabilities` / `protocolVersion`.
   *     Catalog introspection uses `server/discover`. No
   *     `Mcp-Session-Id`. No `notifications/initialized`.
   *   - `"auto"`: `"next"` first, and `"current"` for the lifetime of the
   *     binding once the upstream refuses `server/discover` or a call,
   *     unless only a sessionless server gives the refusal (amended
   *     2026-12-26).
   *
   * Required, though the schema gives a declaration that leaves it out the
   * default, `current`: the declaration reader gives every backend its mode,
   * so the proxy restates no default, and a mode the enum does not hold is
   * refused where it is read.
   */
  protocolMode:  ProtocolMode;
  /**
   * Name of a workerd `Fetcher` Service binding that resolves to this
   * upstream (e.g. `"MACHE_MCP"`). When non-empty and bound, the runtime
   * calls `env[serviceBinding].fetch(...)` instead of routing through
   * `fetch(env[urlBinding] + path)`. This is the workerd-native shape:
   * the upstream lives behind an `external = (address = "...", http = ())`
   * service entry in `config.capnp`, and outbound traffic skips the
   * catch-all `internet` egress (so the ACL stays `["public"]` without
   * needing loopback / private allow-listing).
   *
   * Precedence: `serviceBinding` wins when set AND its env binding is a
   * `Fetcher`; otherwise the runtime falls back to `urlBinding`.
   * Introduced by cloister-b65a20 — append-only schema field at
   * ordinal `@6` in `HttpForwardBackend`.
   *
   * workerd binds it, from the connection or the input of its name (ADR-0075
   * §14, §17), and a backend workerd serves declares it, though the schema
   * leaves it optional: `urlBinding` is not bound there.
   */
  serviceBinding?: BindingName<"service", "workerd">;
  /**
   * Explicit list of the upstream tools this backend lists, by the names the
   * upstream lists them under. When non-empty, the backend lists just these,
   * each with its `stripPrefix` added, which the declaration's check holds
   * under `handlesPrefix`. When empty / absent (default), it lists each
   * upstream tool whose listed name starts with `handlesPrefix`. Only a
   * backend with `dynamicTools` claims (ADR-0006, amended 2026-12-23).
   *
   * Foundation for multi-backend-per-upstream: a single MCP server
   * (e.g. LLO) is split across N backend declarations, each owning a
   * subset of the upstream's tool catalog. The resolver (P3) populates
   * this from `_meta.art.cloister/v1.groups[].upstreamNames`. Per
   * cloister-8ede3f. Append-only schema field at ordinal `@7`.
   */
  claims?: readonly string[];
}

export interface ServiceBindingBackend {
  binding: BindingName<"service">;
  tools:   readonly McpToolSpec[];
}

/**
 * How a backend that goes through a companion reaches it
 * (`companionOf`, `src/manifest/backends/companion.ts`): one name for each
 * deployment path, as an `mcpProxy` backend names its upstream (ADR-0005,
 * amended 2026-12-27).
 */
export interface CompanionBindings {
  /**
   * The service binding workerd reaches it through: the env row the gateway's
   * host binds to its connection to the companion (ADR-0075 §13).
   */
  companionBinding:    BindingName<"service", "workerd">;
  /** The variable that holds its URL on Cloudflare. A text binding in a workerd config holds none (ADR-0075 §14). */
  companionUrlBinding: BindingName<"text", "cloudflare">;
}

/**
 * UDS-forwarding backend: the socket a request names, which the companion
 * opens (ADR-0005, amended 2026-05-10).
 */
export interface UdsForwardBackend extends CompanionBindings {
  socketPath: string;
  tools:      readonly McpToolSpec[];
}

/**
 * leyline-net backend (ADR-0005). cloister sends a capnp `ToolCall` over HTTP
 * to the companion the backend names; the companion routes by `upstreamId` to
 * the actual backend transport (UDS/TCP/capnp-RPC). The wire schema lives at
 * `wire/cloister.capnp`.
 */
export interface LeylineNetBackend extends CompanionBindings {
  upstreamId: string;
  tools:      readonly McpToolSpec[];
}

// ── Non-MCP route kinds ───────────────────────────────────────────────────

/**
 * The schema keeps `upstreamHost @1` for its ordinal (ADR-0004), retired by
 * ADR-0075 §18: a request through the binding names the authority the
 * gateway's host dials. `parseGatewayDeclaration` refuses a value, and the
 * gateway's types leave it out.
 */
export interface ServiceBindingProxySpec {
  binding:      BindingName<"service">;
  /**
   * What comes off a request's path before it is handed on (`pathBeneath`):
   * the route's path, one above it, or nothing (ADR-0002, amended 2026-12-25).
   */
  stripPrefix:  string;
}

export interface HttpProxySpec {
  /**
   * The URL var Cloudflare reaches the upstream through. A workerd config
   * holds no URL (ADR-0090 §5), so `cloister cluster generate` refuses this
   * route where it renders one; `serviceBindingProxy` reaches a peer there.
   * It holds an http or https URL with no username, password, query or
   * fragment, which a request's path and query go beneath.
   */
  urlBinding:  BindingName<"text", "cloudflare">;
  /** As `ServiceBindingProxySpec`'s. */
  stripPrefix: string;
}

// ── MCP tool descriptor ───────────────────────────────────────────────────

/**
 * Wire shape from the manifest: input schema is JSON text. The runtime
 * `JSON.parse`s it once into an `McpTool` (defined in `src/types.ts`).
 */
export interface McpToolSpec {
  name:            string;
  description:     string;
  inputSchemaJson: string;
}
