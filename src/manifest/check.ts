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

import type { Backend, Gateway, HttpForwardBackend, InterlacePolicy, McpToolSpec, Route } from "./types.ts";
import { backendTools, listableNames, ProxyToolNames, type ListableNames } from "./spec.ts";
import { buildServiceRegistry } from "./vault-proxy-services.ts";
import { compileDispatchTable } from "../routes/tenant-dispatch.ts";
import { MCP_PATH } from "./route-paths.ts";

/**
 * Refuse a declaration the gateway cannot serve as declared, with a
 * `TypeError` naming the first problem.
 */
export function checkGateway(g: Gateway): void {
  const seenPaths = new Set<string>();

  for (const r of g.routes) {
    if (seenPaths.has(r.path)) {
      throw new TypeError(`manifest: duplicate route path "${r.path}"`);
    }
    seenPaths.add(r.path);
    checkRouteKind(r);

    if ("mcp" in r.kind) {
      for (const b of r.kind.mcp.backends) checkBackend(b);
      checkNamesDisjoint(r.kind.mcp.backends);
    }
  }

  checkPolicy(g.policy);

  // The vault proxy's service registry is built here as the route builds it,
  // so a list it refuses is refused before anything serves it.
  buildServiceRegistry(g.vaultProxyServices ?? []);
}

/**
 * The interlace policy the gateway publishes at
 * `/.well-known/interlace/index.json` is the one its lease check applies
 * (ADR-0007, amended 2026-12-23), so a value it cannot apply is refused, not
 * published. The check applies the lifetime to every certificate it accepts
 * (`LeasePolicy`, src/routes/lease-middleware.ts).
 */
function checkPolicy(policy: InterlacePolicy): void {
  // The chain verifier verifies Ed25519 certificates alone
  // (src/wire/signet-verify.ts), so the one minimum it holds is Ed25519.
  if (policy.minAlgorithm !== "ed25519") {
    throw new TypeError(
      `manifest: policy.minAlgorithm is "${policy.minAlgorithm}", but the lease check verifies Ed25519 certificates alone, so the minimum it applies is "ed25519"`,
    );
  }
  // A peer-ref would come with the peer's request (ADR-0007), and the lease
  // envelope has no header that carries one (interlace-spec 0.1.0 §3.1), so
  // no request could meet a requirement for one.
  if (policy.requireInterlock) {
    throw new TypeError(
      "manifest: policy.requireInterlock is true, but the lease envelope carries no interlock peer-ref (interlace-spec 0.1.0 §3.1), so the lease check cannot require one",
    );
  }
}

/** What a route of each kind requires of its path and payload. */
function checkRouteKind(route: Route): void {
  const k = route.kind;
  if ("health" in k && route.path !== "/health") {
    throw new TypeError(`manifest: health route must have path "/health"; got "${route.path}"`);
  }
  if ("mcp" in k && route.path !== MCP_PATH) {
    throw new TypeError(`manifest: mcp route must have path "${MCP_PATH}"; got "${route.path}"`);
  }
  if ("serviceBindingProxy" in k) {
    // NotmeIdentityRoute serves "/identity/*" through the NOTME binding, and
    // nothing else yet.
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
  }
  // The table TenantDispatchRoute compiles: empty fields, an unknown mode, a
  // duplicate name and a duplicate SNI value are refused.
  if ("tenantDispatch" in k) compileDispatchTable(k.tenantDispatch);
}

function checkBackend(b: Backend): void {
  if ("mcpProxy" in b.kind) checkProxyNames(b.name, b.handlesPrefix, b.kind.mcpProxy);

  const declared = new Set<string>();
  for (const t of backendTools(b)) {
    if (b.handlesPrefix !== "" && !t.name.startsWith(b.handlesPrefix)) {
      throw new TypeError(
        `manifest: tool "${t.name}" does not start with backend prefix "${b.handlesPrefix}"`,
      );
    }
    if (declared.has(t.name)) {
      throw new TypeError(`manifest: backend "${b.name}" declares the tool "${t.name}" twice`);
    }
    declared.add(t.name);
    checkToolSchema(t);
  }

  // A backend lists and serves the tools it declares, and a dynamic mcpProxy
  // its upstream's as well (ADR-0002, amended 2026-12-22 and 2026-12-23).
  // One that can list none is a route no call reaches.
  const listable = listableNames(b);
  if (listable.names.size === 0 && listable.under === undefined) {
    throw new TypeError(
      `manifest: backend "${b.name}" can list no tool: it declares none, and serves only the tools it declares`,
    );
  }
}

/**
 * What an `mcpProxy` backend's naming needs (`ProxyToolNames`, ./spec.ts;
 * ADR-0006, amended 2026-12-23). A backend lists an upstream tool under its
 * `stripPrefix` then the upstream's name, and lists only names under its
 * prefix, so each tool it claims is listed there, and one with no claims has
 * a name that can be under both. A static backend lists and serves the tools
 * it declares, so it claims none.
 */
function checkProxyNames(name: string, prefix: string, spec: HttpForwardBackend): void {
  const claims = spec.claims ?? [];
  if (spec.dynamicTools !== true) {
    if (claims.length > 0) {
      throw new TypeError(
        `manifest: backend "${name}" claims upstream tools, but does not list its upstream's ` +
        `tools (dynamicTools is false): it lists and serves the tools it declares`,
      );
    }
    return;
  }
  // ADR-0006: dynamicTools requires a non-empty prefix so handles() can
  // dispatch upstream tools before the cache populates. Exception
  // (cloister-8ede3f): a non-empty `claims` set names the tools exactly, the
  // shape a lock's generated backend takes for a group with no
  // `advertisedPrefix` (LLO's `lifecycle` group: status / enrich / reparse).
  // The resolver's single-backend fallback (a server.json with no
  // _meta.art.cloister/v1.groups[]) emits exactly the refused shape.
  if (prefix === "" && claims.length === 0) {
    throw new TypeError(
      `manifest: backend "${name}" has dynamicTools=true but empty handlesPrefix AND empty claims; dynamic tools require either a non-empty prefix (ADR-0006) or a non-empty claims set (cloister-8ede3f)`,
    );
  }
  const names = new ProxyToolNames(prefix, spec);
  for (const claim of claims) {
    if (claim === "") {
      throw new TypeError(`manifest: backend "${name}" claims a tool with an empty name, which no upstream lists`);
    }
    const listed = names.listed(claim);
    if (!listed.startsWith(prefix)) {
      throw new TypeError(
        `manifest: backend "${name}" claims "${claim}", which it would list as "${listed}", ` +
        `outside its prefix "${prefix}"`,
      );
    }
  }
  const strip = spec.stripPrefix ?? "";
  if (claims.length === 0 && !strip.startsWith(prefix) && !prefix.startsWith(strip)) {
    throw new TypeError(
      `manifest: backend "${name}" can list none of its upstream's tools: it lists each under its stripPrefix ` +
      `"${strip}", and no such name starts with its prefix "${prefix}"`,
    );
  }
}

/**
 * Refuse two backends of one route that can list one name (ADR-0006, amended
 * 2026-12-23): `tools/list` would list two tools under it, and a call of it
 * would reach whichever the manifest names first. What each can list is read
 * from its declaration (`listableNames`, ./spec.ts), whatever its upstream
 * lists, so a name the check passes is one backend's, and the one that serves
 * a call of it. A gateway has one MCP route, `/mcp` (`checkRouteKind`), so
 * its backends are every backend a call reaches, and the name a lease's scope
 * gives a tool (`tool:<name>:<repository>`, SCOPES.md §4) names one tool.
 */
function checkNamesDisjoint(backends: readonly Backend[]): void {
  const listable = backends.map(b => ({ backend: b.name, names: listableNames(b) }));
  listable.forEach((a, i) => {
    for (const b of listable.slice(i + 1)) {
      const shared = sharedName(a.names, b.names);
      if (shared !== undefined) {
        throw new TypeError(`manifest: backends "${a.backend}" and "${b.backend}" can both list ${shared}`);
      }
    }
  });
}

/** A name both can list, described, or `undefined` when they share none. */
function sharedName(a: ListableNames, b: ListableNames): string | undefined {
  const within = (n: string, names: ListableNames): boolean =>
    names.names.has(n) || (names.under !== undefined && n.startsWith(names.under));
  for (const n of a.names) if (within(n, b)) return `the tool "${n}"`;
  for (const n of b.names) if (within(n, a)) return `the tool "${n}"`;
  if (a.under !== undefined && b.under !== undefined) {
    const longer = a.under.length >= b.under.length ? a.under : b.under;
    const shorter = longer === a.under ? b.under : a.under;
    if (longer.startsWith(shorter)) return `a tool whose name starts with "${longer}"`;
  }
  return undefined;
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
