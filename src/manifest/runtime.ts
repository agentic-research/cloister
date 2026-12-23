/**
 * Manifest runtime — turns a typed `Gateway` into a list of EdgeRoute
 * instances ready to plug into the Router.
 *
 * Three phases:
 *
 *   1. The checks every declaration passes (`checkGateway`, ./check.ts):
 *      the function `readGatewayDeclaration` runs when the gateway starts
 *      and `cloister cluster generate` runs before it writes
 *      gateway/gateway.json (ADR-0090 §3). It runs here too, on whatever
 *      `instantiate` is handed; a problem surfaces as a TypeError.
 *
 *   2. Backend instantiation — for each McpRoute, build the list of
 *      ToolBackends from the kind→factory registry below.
 *
 *   3. Route instantiation — wrap McpRoute backends in McpEdgeRoute,
 *      health into HealthRoute, serviceBindingProxy into NotmeIdentityRoute,
 *      httpProxy into a generic HttpProxyRoute (created here, kept tiny).
 */

import type { EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { bindingText, type BindingName } from "../core-env.ts";
import type { ToolBackend } from "../backends.ts";
import {
  type Backend,
  type Gateway,
  type Route,
} from "./types.ts";
import { McpEdgeRoute } from "../routes/mcp.ts";
import { HealthRoute } from "../routes/health.ts";
import { NotmeIdentityRoute } from "../routes/notme-identity.ts";
import { WellKnownInterlaceRoute } from "../routes/well-known.ts";
import { WellKnownIdentityBridgeRoute } from "../routes/well-known-identity.ts";
import { DisclosureRoute } from "../routes/disclosure.ts";
import { OciRegistryRoute } from "../routes/oci-registry.ts";
import { WellKnownMcpRegistryRoute } from "../routes/well-known-mcp-registry.ts";
import { CaBundleRoute } from "../routes/ca-bundle.ts";
import { gatedLeaseVerifier, VaultProxyRoute } from "../routes/vault-proxy-route.ts";
import { TenantDispatchRoute } from "../routes/tenant-dispatch.ts";
import { consoleMetricEmitter, consoleReceiptEmitter } from "../routes/vault-proxy.ts";
import { buildServiceRegistry } from "./vault-proxy-services.ts";
import { checkGateway } from "./check.ts";
import { DurableObjectToolBackend } from "./backends/durable-object.ts";
import { McpProxyToolBackend } from "./backends/mcp-proxy.ts";
import { ServiceBindingToolBackend } from "./backends/service-binding.ts";
import { UdsForwardToolBackend } from "./backends/uds-forward.ts";
import { LeylineNetToolBackend } from "./backends/leyline-net.ts";

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Compile a manifest into the EdgeRoute table. Throws a TypeError on any
 * problem `checkGateway` finds. The `path` field on each route is preserved
 * as the route's match target; HealthRoute and NotmeIdentityRoute know their
 * own paths, and `checkGateway` holds each route's path to its kind.
 */
export function instantiate(manifest: Gateway): EdgeRoute[] {
  checkGateway(manifest);
  return manifest.routes.map((route) => toEdgeRoute(route, manifest));
}

// ── Route instantiation ───────────────────────────────────────────────────

function toEdgeRoute(route: Route, manifest: Gateway): EdgeRoute {
  const k = route.kind;
  if ("health" in k) {
    return new HealthRoute();
  }
  if ("mcp" in k) {
    const backends = k.mcp.backends.map(toToolBackend);
    // ADR-0015 Phase 2 / cloister-a35fdb: the gateway-level
    // `supportedProtocolVersions` controls what cloister advertises in
    // `server/discover` and accepts on the `MCP-Protocol-Version`
    // header. Omitted ⇒ runtime default (legacy + sessionless).
    return new McpEdgeRoute(backends, manifest.policy, manifest.supportedProtocolVersions);
  }
  if ("serviceBindingProxy" in k) {
    // NotmeIdentityRoute serves "/identity/*" through the NOTME binding,
    // addressed to the authority the host dials notme at (ADR-0075 §18);
    // `checkGateway` refuses any other path or binding.
    return new NotmeIdentityRoute();
  }
  if ("httpProxy" in k) {
    return new HttpProxyRoute(route.path, k.httpProxy.urlBinding, k.httpProxy.stripPrefix);
  }
  if ("wellKnownInterlace" in k) {
    // Receives the full manifest — synthesizes capabilities from mcp
    // routes, identity from `manifest.actor`, policy from `manifest.policy`.
    // See ADR-0007.
    return new WellKnownInterlaceRoute(route.path, manifest);
  }
  if ("disclosure" in k) {
    // GET /interlace/peers/:fp — selective disclosure of peer_attestations
    // chains. Lease-gated whenever the gate enforces (ADR-0053). It signs its
    // cursors with INTERLACE_DISCLOSURE_HMAC_KEY, and publishes the root the
    // lease gate pins as the master pubkey. See ADR-0007 §11 / cloister-bdef0c.
    return new DisclosureRoute(manifest.policy);
  }
  if ("wellKnownIdentityBridge" in k) {
    // Multi-format identity discovery (cloister-c9922f). One EdgeRoute
    // handles all five concrete paths (`/.well-known/openid-configuration`,
    // `/.well-known/jwks.json`, `/.well-known/webfinger`,
    // `/.well-known/nostr.json`, `/oauth/token`) because they all project
    // the same identity surface — `manifest.actor` + the master pubkey
    // bound at `env[actor.pubkeyBinding]`. First non-MCP tenant on the
    // router. The route's `path` field is a sentinel marker; the actual
    // path matching happens inside the handler.
    return new WellKnownIdentityBridgeRoute(manifest);
  }
  if ("ociRegistry" in k) {
    // OCI Distribution Spec (v1.1) registry, Phase 1 read-only (cloister-cabd57).
    // One EdgeRoute handles every `/v2/*` endpoint because they all
    // project the same content-addressed substrate: blobs from
    // BlobStore + tag→manifest mapping from TrustStore.registry_tags.
    // The route's `path` field is a sentinel marker; the actual path
    // matching happens inside the handler's URLPatterns. Sibling tenant
    // to the identity bridge — both are non-MCP tenants on the same
    // ADR-0002 seam.
    return new OciRegistryRoute({ policy: manifest.policy });
  }
  if ("wellKnownMcpRegistry" in k) {
    // MCP Registry OpenAPI surface (ADR-0016, cloister-a30e40) — Phase 3
    // of the MCP spec-alignment arc. One EdgeRoute handles the v0.1
    // server discovery sub-paths under `/.well-known/mcp-registry/`. The
    // server catalog is synthesized from the manifest's mcp routes at
    // request time; the route's `path` is a sentinel marker — actual
    // matching happens inside the handler's URLPatterns. Third
    // metadata-surface route, sibling to wellKnownInterlace and
    // wellKnownIdentityBridge.
    return new WellKnownMcpRegistryRoute(manifest);
  }
  if ("caBundle" in k) {
    // Interlace 0.2.0 archival CA bundle endpoint (RECEIPTS.md §2.3, §2.7).
    // Serves GET /interlace/ca-bundle (list of epochs) and
    // GET /interlace/ca-bundle/<epoch> (per-epoch bundle + compromise notice).
    // V-archival verifiers consume this to replay receipts after key
    // rotation. Backed by TrustStore.actor_ca_bundle table.
    // Sibling metadata-surface route to wellKnownInterlace; the route's
    // `path` is a sentinel marker — actual matching is in the handler.
    return new CaBundleRoute();
  }
  if ("vaultProxy" in k) {
    // cloister/credential-isolation/v1 route (ADR-0024, cloister-8f57f0).
    // Service registry comes from the gateway-level vaultProxyServices
    // list (manifest-side declaration). Each entry's injection union
    // is converted from the capnp object-with-single-key shape into
    // the route's TS discriminated-union shape via `buildServiceRegistry`
    // imported from `./vault-proxy-services.ts` (the pure module that
    // `checkGateway` also runs, so a list it refuses never gets here).
    //
    // The credential store is the vault's Durable Object, which the route
    // reaches through env.VAULT_STORE (`selectCredentialStore`): every call
    // that needs a credential goes to it, and with no vault bound it is
    // refused 503 (ADR-0082, amended 2026-12-23).
    //
    // Status-code map (pinned by vault-proxy-rejection-invariant.test.ts,
    // through the route and the vault):
    //   - unauthenticated (lease verifier fails / no INTERLACE_ROOT_PUBKEY)
    //     → 401 with constant-shape body
    //   - service not declared, peerFp ∉ allowedSubs, credential not
    //     stored, or stored for another upstream → 404 with constant-shape body
    //   - the service's declared rate spent → 429 with constant-shape body
    // Every rejection shares the body bytes so a probing client
    // cannot distinguish failure classes — preserves the §9.4.b
    // enumeration-oracle invariant from cloister-aa9376.
    // Production composition wires console-shaped receipts + metrics
    // emitters by default — closes X-1 from the 2026-05-18 adversarial
    // cycle (the route was previously instantiated with both undefined,
    // so master claim #3 audit-by-receipt was FALSE in production).
    // Operators can override via deps at composition time for Logpush
    // / structured-telemetry sinks. Per cloister-6e888b.
    const registry = buildServiceRegistry(manifest.vaultProxyServices ?? []);
    // X-3 / cloister-6f06cc: read `bundleIdName` from the route's
    // VaultProxySpec and thread it to the route. Empty / unset defaults
    // to "router" inside the route constructor (DEFAULT_BUNDLE_ID_NAME).
    // Per ADR-0021 each distinct bundleIdName yields an independent
    // env.VAULT_STORE.idFromName(...) instance.
    return new VaultProxyRoute({
      leaseVerifier: gatedLeaseVerifier(manifest.policy),
      services:     (name) => registry.get(name) ?? null,
      receipts:     consoleReceiptEmitter(),
      metrics:      consoleMetricEmitter(),
      bundleIdName: k.vaultProxy.bundleIdName,
    });
  }
  if ("tenantDispatch" in k) {
    // Per-tenant dispatch route — ADR-0030 §A2 / cloister-0f144c.
    // Compiles the routing table at instantiation; validation throws
    // on operator errors (empty fields, unknown mode, duplicate name,
    // duplicate SNI matchValue). Lease verification happens BEFORE
    // dispatch via the lease middleware on individual routes inside
    // each tenant's workerd. Unknown tenant → constant-time 404 per
    // threat-model §13.7.1.
    return new TenantDispatchRoute(k.tenantDispatch);
  }
  // Exhaustiveness: kind is a discriminated union, so this is unreachable.
  const _exhaustive: never = k;
  void _exhaustive;
  throw new TypeError(`manifest: unknown route kind on path "${route.path}"`);
}

// ── VaultProxyService conversion lives in ./vault-proxy-services.ts ──────
//
// Imported above. Pure module so `checkGateway` (./check.ts) runs the same
// code under Node, in `cloister cluster generate`, without pulling in
// cloudflare:workers. One `buildServiceRegistry` runs when a declaration is
// rendered AND when the gateway starts. Per cloister-8f57f0 + the Copilot
// review on PR #36.

// ── ToolBackend instantiation ─────────────────────────────────────────────

function toToolBackend(b: Backend): ToolBackend {
  const k = b.kind;
  if ("durableObject" in k)  return new DurableObjectToolBackend(k.durableObject);
  if ("mcpProxy" in k)       return new McpProxyToolBackend(k.mcpProxy, b.handlesPrefix);
  if ("serviceBinding" in k) return new ServiceBindingToolBackend(k.serviceBinding);
  if ("udsForward" in k)     return new UdsForwardToolBackend(k.udsForward, b.handlesPrefix);
  if ("leylineNet" in k)     return new LeylineNetToolBackend(k.leylineNet, b.handlesPrefix);
  const _exhaustive: never = k;
  void _exhaustive;
  throw new TypeError(`manifest: unknown backend kind on backend "${b.name}"`);
}

// ── Generic HTTP-proxy EdgeRoute ──────────────────────────────────────────
//
// Tiny — used by the manifest's `httpProxy` route kind. Strips a prefix and
// forwards to a URL named by an env-var binding. No tools, no backends —
// purely an outer-layer proxy.

class HttpProxyRoute implements EdgeRoute {
  private readonly path:           string;
  private readonly urlBinding:     BindingName<"text", "cloudflare">;
  private readonly stripPrefix:    string;
  private readonly exactPattern:   URLPattern;
  private readonly subpathPattern: URLPattern;
  constructor(
    path:        string,
    urlBinding:  BindingName<"text", "cloudflare">,
    stripPrefix: string,
  ) {
    this.path        = path;
    this.urlBinding  = urlBinding;
    this.stripPrefix = stripPrefix;
    // URLPattern matches `<path>` exactly via `exactPattern` and any
    // subpath via `subpathPattern`. Built once at construction so each
    // request is just two `.test()` calls — cheaper than re-parsing
    // the URL or doing startsWith with manual segment-boundary checks.
    this.exactPattern   = new URLPattern({ pathname: path });
    this.subpathPattern = new URLPattern({ pathname: `${path}/*` });
  }

  match(request: Request): boolean {
    return this.exactPattern.test(request.url) ||
           this.subpathPattern.test(request.url);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const upstream = bindingText(env, this.urlBinding);
    if (upstream === undefined) {
      return new Response(`manifest: ${this.urlBinding} not configured`, { status: 503 });
    }
    const reqUrl  = new URL(request.url);
    const stripped = this.stripPrefix
      ? reqUrl.pathname.replace(new RegExp(`^${escapeRegex(this.stripPrefix)}`), "") || "/"
      : reqUrl.pathname;
    const target = new URL(stripped + reqUrl.search, upstream);
    return fetch(new Request(target.toString(), request));
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
