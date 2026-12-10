// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The checks a gateway's declaration passes before the gateway serves it
// (ADR-0090 §3). The zod schema generated from manifest/cloister.capnp holds
// its shape (./declaration.ts); this holds what a shape cannot say.
//
// One function, run wherever a declaration is read: by `readGatewayDeclaration`
// (the gateway at start, `cloister cluster generate` before it writes
// gateway/gateway.json, lint:recipes), and by `instantiate` (./runtime.ts) on
// whatever it is handed. Before ADR-0090 the build ran a second copy of these
// checks (gen/build-manifest.mjs), kept in step with this one by hand.
//
// It imports nothing that reaches a platform, so the CLI can run it under
// Node: the route modules it uses are read for pure functions only.

import type { Backend, Gateway, McpToolSpec, Route } from "./types.js";
import { buildServiceRegistry } from "./vault-proxy-services.js";
import { compileDispatchTable } from "../routes/tenant-dispatch.js";

/**
 * Refuse a declaration the gateway cannot serve as declared, with a
 * `TypeError` naming the first problem.
 */
export function checkGateway(g: Gateway): void {
  const seenPaths = new Set<string>();
  const seenPrefixes = new Set<string>();
  const seenClaimsPrefixes = new Set<string>();
  const seenToolNames = new Set<string>();

  for (const r of g.routes) {
    if (seenPaths.has(r.path)) {
      throw new TypeError(`manifest: duplicate route path "${r.path}"`);
    }
    seenPaths.add(r.path);
    checkRouteKind(r);

    if ("mcp" in r.kind) {
      for (const b of r.kind.mcp.backends) {
        checkBackend(b, seenPrefixes, seenClaimsPrefixes, seenToolNames);
      }
    }
  }

  // The vault proxy's service registry is built here as the route builds it,
  // so a list it refuses is refused before anything serves it.
  buildServiceRegistry(g.vaultProxyServices ?? []);
}

/** What a route of each kind requires of its path and payload. */
function checkRouteKind(route: Route): void {
  const k = route.kind;
  if ("health" in k && route.path !== "/health") {
    throw new TypeError(`manifest: health route must have path "/health"; got "${route.path}"`);
  }
  if ("mcp" in k && route.path !== "/mcp") {
    throw new TypeError(`manifest: mcp route must have path "/mcp"; got "${route.path}"`);
  }
  if ("serviceBindingProxy" in k) {
    // NotmeIdentityRoute serves "/identity/*" through the NOTME binding, and
    // nothing else yet. `upstreamHost` names no host the route writes: the
    // request is addressed to the authority the host dials notme at
    // (ADR-0075 §18). It is still held to its one value until it is retired.
    const spec = k.serviceBindingProxy;
    if (route.path !== "/identity") {
      throw new TypeError(
        `manifest: serviceBindingProxy currently only supports path "/identity"; got "${route.path}"`,
      );
    }
    if (spec.binding !== "NOTME") {
      throw new TypeError(
        `manifest: serviceBindingProxy currently only supports binding "NOTME"; got "${spec.binding}"`,
      );
    }
    if (spec.upstreamHost !== "notme-bot") {
      throw new TypeError(
        `manifest: serviceBindingProxy upstreamHost must be "notme-bot"; got "${spec.upstreamHost}"`,
      );
    }
  }
  // The table TenantDispatchRoute compiles: empty fields, an unknown mode, a
  // duplicate name and a duplicate SNI value are refused.
  if ("tenantDispatch" in k) compileDispatchTable(k.tenantDispatch);
}

function checkBackend(
  b: Backend,
  seenPrefixes: Set<string>,
  seenClaimsPrefixes: Set<string>,
  seenToolNames: Set<string>,
): void {
  const hasClaims = "mcpProxy" in b.kind && (b.kind.mcpProxy.claims?.length ?? 0) > 0;

  // Empty prefix = exact-match-against-tool-list mode. Multiple empty-prefix
  // backends can coexist; tool-name uniqueness (below) is the invariant. The
  // duplicate-prefix check applies only to non-empty prefixes, where two
  // backends both claiming "x_" would silently first-wins shadow each other,
  // UNLESS every backend sharing the prefix has a non-empty `claims` set.
  // McpProxyToolBackend.handles() checks `claims` BEFORE falling back to
  // prefix matching, so two claims-backed backends sharing a prefix dispatch
  // by exact upstream tool name. This is the shape the resolver produces for
  // a multi-group server.json whose groups share one `advertisedPrefix`
  // (cloister-cb7263: mache's groups all advertise under "mache_" but claim
  // disjoint tool sets). A claims-less backend sharing that prefix is still
  // the hazard, since it falls back to prefix matching in `handles()`.
  if (b.handlesPrefix !== "") {
    const prefixSeenBefore = seenPrefixes.has(b.handlesPrefix);
    const bothClaimsBacked = hasClaims && seenClaimsPrefixes.has(b.handlesPrefix);
    if (prefixSeenBefore && !bothClaimsBacked) {
      throw new TypeError(
        hasClaims || seenClaimsPrefixes.has(b.handlesPrefix)
          ? `manifest: backend "${b.name}" shares prefix "${b.handlesPrefix}" with a ` +
            `claims-less backend — the claims-less backend falls back to prefix matching ` +
            `in handles() and would collide`
          : `manifest: duplicate backend prefix "${b.handlesPrefix}" (backend "${b.name}")`,
      );
    }
    if (hasClaims) seenClaimsPrefixes.add(b.handlesPrefix);
    seenPrefixes.add(b.handlesPrefix);
  }

  const inner =
    ("durableObject"  in b.kind) ? b.kind.durableObject  :
    ("mcpProxy"       in b.kind) ? b.kind.mcpProxy       :
    ("serviceBinding" in b.kind) ? b.kind.serviceBinding :
    ("udsForward"     in b.kind) ? b.kind.udsForward     :
    ("leylineNet"     in b.kind) ? b.kind.leylineNet     : null;
  if (!inner) {
    throw new TypeError(`manifest: backend "${b.name}" has no kind`);
  }

  // ADR-0006: dynamicTools requires a non-empty prefix so handles() can
  // dispatch upstream tools before the cache populates. An empty prefix
  // would leave handles() returning false until refreshTools() runs, which
  // races with the first tools/call from the client. Exception
  // (cloister-8ede3f): a non-empty `claims` set dispatches by exact name,
  // the shape a lock's generated backend takes for a group with no
  // `advertisedPrefix` (LLO's `lifecycle` group: status / enrich / reparse).
  // The resolver's single-backend fallback (a server.json with no
  // _meta.art.cloister/v1.groups[]) emits exactly the refused shape.
  if (
    "mcpProxy" in b.kind &&
    b.kind.mcpProxy.dynamicTools &&
    b.handlesPrefix === "" &&
    (b.kind.mcpProxy.claims?.length ?? 0) === 0
  ) {
    throw new TypeError(
      `manifest: backend "${b.name}" has dynamicTools=true but empty handlesPrefix AND empty claims; dynamic tools require either a non-empty prefix (ADR-0006) or a non-empty claims set (cloister-8ede3f)`,
    );
  }

  for (const t of inner.tools) {
    if (b.handlesPrefix !== "" && !t.name.startsWith(b.handlesPrefix)) {
      throw new TypeError(
        `manifest: tool "${t.name}" does not start with backend prefix "${b.handlesPrefix}"`,
      );
    }
    if (seenToolNames.has(t.name)) {
      throw new TypeError(`manifest: duplicate tool name "${t.name}" across backends`);
    }
    seenToolNames.add(t.name);
    checkToolSchema(t);
  }
}

/**
 * A tool a backend asserts is listed with its input schema, so it must have
 * one, and it must be JSON. The gateway's own tools get theirs from its code
 * (`readGatewayDeclaration`); any other tool declares it.
 */
function checkToolSchema(t: McpToolSpec): void {
  if (t.inputSchemaJson === "") {
    throw new TypeError(
      `manifest: tool "${t.name}" has no input schema: register it in src/tool-schemas/, ` +
      `or declare its inputSchemaJson in cluster.toml`,
    );
  }
  try {
    JSON.parse(t.inputSchemaJson);
  } catch {
    throw new TypeError(`manifest: tool "${t.name}" has an inputSchemaJson that is not JSON`);
  }
}
