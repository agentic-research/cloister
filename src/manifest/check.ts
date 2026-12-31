// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The checks a gateway's declaration passes before the gateway serves it
// (ADR-0090 §3). The zod schema generated from manifest/cloister.capnp holds
// its shape (./declaration.ts); this holds what a shape cannot say.
//
// One function, run wherever a declaration is read: by `readGatewayDeclaration`
// (the gateway at start, `cloister cluster generate` before it writes
// gateway/gateway.json), and by `instantiate` (./runtime.ts) on whatever it is
// handed. Before ADR-0090 the build ran a second copy of these
// checks (gen/build-manifest.mjs), kept in step with this one by hand.
//
// It imports nothing that reaches a platform, so the CLI can run it under
// Node: the route modules it uses are read for pure functions only.

import type {
  Actor,
  AttestedTool,
  Backend,
  BackendKind,
  Gateway,
  HttpForwardBackend,
  InterlacePolicy,
  McpToolSpec,
  Route,
} from "./types.ts";
import {
  backendTools,
  canList,
  listableNames,
  ORCHESTRATED_TOOL,
  ProxyToolNames,
  type ListableNames,
} from "./spec.ts";
import { buildServiceRegistry, type ServiceRegistry } from "./vault-proxy-services.ts";
import { pointerProblem } from "../wire/json-pointer.ts";
import { isActorFingerprint } from "../routes/actor-fingerprint.ts";
import { compileDispatchTable } from "../routes/tenant-dispatch.ts";
import {
  claimBeneath,
  FIXED_MOUNTS,
  pathBeneath,
  pathProblem,
  routeAnswerers,
  routeKind,
  unreachable,
  type Answerer,
  type Claim,
  type FixedKind,
} from "./route-claims.ts";

/**
 * Refuse a declaration the gateway cannot serve as declared, with a
 * `TypeError` naming the first problem.
 */
export function checkGateway(g: Gateway): void {
  // The services are read as the gateway reads them, so a list it refuses is
  // refused before anything serves it, and a backend that names a service names
  // one of these.
  const services = buildServiceRegistry(g.vaultProxyServices);

  // What answers a request, in the order the router asks: each route, or each
  // row of a tenantDispatch route (ADR-0002, amended 2026-12-24).
  const answerers: Answerer[] = [];

  for (const [i, r] of g.routes.entries()) {
    const name = `route ${i + 1} (${routeKind(r)} at ${JSON.stringify(r.path)})`;
    const problem = pathProblem(r.path);
    if (problem !== undefined) {
      throw new TypeError(`manifest: ${name} is mounted where no request reaches: ${problem}`);
    }
    checkRouteKind(r);
    for (const { row, claims } of routeAnswerers(r)) {
      const answerer = row === undefined ? name : `row ${JSON.stringify(row.name)} of ${name}`;
      for (const c of claims) {
        if (!claimBeneath(c, r.path)) {
          throw new TypeError(
            `manifest: ${answerer} answers a ${requests(c)}, which is not at or beneath the route's path`,
          );
        }
      }
      answerers.push({ name: answerer, claims });
    }

    if ("mcp" in r.kind) {
      for (const b of r.kind.mcp.backends) checkBackend(b, services);
      checkNamesDisjoint(r.kind.mcp.backends);
      checkAttested(r.kind.mcp.attests, r.kind.mcp.backends);
    }
  }

  // The router gives a request for a tenant's host to its route, and any other
  // to the first route that matches it, so a claim whose every request an
  // earlier route takes answers none of them.
  const shadowed = unreachable(answerers);
  if (shadowed !== undefined) {
    const before = shadowed.before.map((a) => a.name).join(" and ");
    throw new TypeError(
      `manifest: ${shadowed.answerer.name} can answer no ${requests(shadowed.claim)}: ` +
        `${before} ${shadowed.before.length === 1 ? "answers" : "answer"} each one first`,
    );
  }

  checkActor(g.actor);
  checkPolicy(g.policy);
}

/**
 * The actor the gateway publishes (`declaredActor`,
 * src/routes/published-actor.ts), as far as its declaration says who it is: a
 * fingerprint is one, and the algorithm is the key's. That the bound key is
 * the one the fingerprint names, only the binding's value shows, so the pages
 * that publish it hold that (ADR-0007, amended 2026-12-24).
 */
function checkActor(actor: Actor): void {
  if (actor.fingerprint !== "" && !isActorFingerprint(actor.fingerprint)) {
    throw new TypeError(
      `manifest: actor.fingerprint is ${JSON.stringify(actor.fingerprint)}, which is no fingerprint: write "sha256:" and 64 lowercase hex digits, or leave it out`,
    );
  }
  if (actor.algorithm !== "ed25519") {
    throw new TypeError(
      `manifest: actor.algorithm is "${actor.algorithm}", but the gateway publishes the actor's key as an Ed25519 key, so the one it takes is "ed25519"`,
    );
  }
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

/** The requests a claim names, as a refusal writes them. */
function requests(c: Claim): string {
  const methods = c.methods === "any" ? "" : `${c.methods.join(" or ")} `;
  const host = c.host === undefined ? "" : ` at ${c.host}`;
  return `${methods}request to ${c.pathname}${host}`;
}

/** What a route of each kind requires of its path and payload. */
function checkRouteKind(route: Route): void {
  const k = route.kind;
  const kind = routeKind(route);
  // A fixed kind serves where its kind is mounted, so it declares that path.
  if (kind !== "httpProxy" && kind !== "tenantDispatch") {
    const mount = FIXED_MOUNTS[kind as FixedKind];
    if (route.path !== mount.path) {
      throw new TypeError(`manifest: ${kind} route must have path "${mount.path}"; got "${route.path}"`);
    }
  }
  if ("serviceBindingProxy" in k && k.serviceBindingProxy.binding !== "NOTME") {
    // NotmeIdentityRoute serves "/identity/*" through the NOTME binding, and
    // nothing else yet.
    throw new TypeError(
      `manifest: serviceBindingProxy currently only supports binding "NOTME"; got "${k.serviceBindingProxy.binding}"`,
    );
  }
  if ("serviceBindingProxy" in k) checkStripPrefix(route, k.serviceBindingProxy.stripPrefix);
  if ("httpProxy" in k) checkStripPrefix(route, k.httpProxy.stripPrefix);
  // The table TenantDispatchRoute compiles: empty fields, an unknown mode, a
  // duplicate name, a duplicate SNI value and a value no request names are
  // refused.
  if ("tenantDispatch" in k) compileDispatchTable(k.tenantDispatch);
}

/**
 * What a proxy takes off a path before it hands the request on is whole
 * segments every path the route answers begins with (`pathBeneath`): the
 * route's path, or one above it.
 */
function checkStripPrefix(route: Route, stripPrefix: string): void {
  if (pathBeneath(route.path, stripPrefix) === undefined) {
    throw new TypeError(
      `manifest: ${routeKind(route)} route at "${route.path}" has the stripPrefix ${JSON.stringify(stripPrefix)}, ` +
        "which is neither that path nor a path above it",
    );
  }
}

function checkBackend(b: Backend, services: ServiceRegistry): void {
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

  const peer = peerNames(b.kind);
  if (peer !== undefined && peer.names.every(([, name]) => name === "")) {
    const [[onWorkerd], [onCloudflare]] = peer.names;
    throw new TypeError(
      `manifest: backend "${b.name}" does not say how its ${peer.what} is reached: it gives neither ${onWorkerd}, ` +
      `the service binding workerd reaches it through, nor ${onCloudflare}, the variable that holds its URL on Cloudflare${peer.nor}`,
    );
  }
  if ("mcpProxy" in b.kind && "vaultService" in b.kind.mcpProxy) checkVaultService(b.name, b.kind.mcpProxy.vaultService, services);
}

/**
 * The vault service a backend names (ADR-0092) is one the gateway declares, and
 * one whose credential the deployment gives. With no `credentialBinding` the
 * vault would look for a credential it stored for the caller, and a backend's
 * calls are every caller's.
 */
function checkVaultService(name: string, service: string, services: ServiceRegistry): void {
  const declared = services.get(service);
  if (declared === undefined) {
    const names = [...services.keys()].map((known) => JSON.stringify(known));
    throw new TypeError(
      `manifest: backend "${name}" names the vault service "${service}", which the gateway does not declare: its vaultProxyServices ` +
        `${names.length === 0 ? "are none" : `are ${names.join(", ")}`} (ADR-0092)`,
    );
  }
  if (declared.credentialBinding === "") {
    throw new TypeError(
      `manifest: backend "${name}" names the vault service "${service}", which names no credentialBinding, so the vault has no ` +
        `credential to make its requests with: name the binding of the secret its server asks for (ADR-0092)`,
    );
  }
}

/**
 * The two names a backend finds its peer by (`boundUpstream`,
 * ./backends/upstream.ts), workerd's and then Cloudflare's, each by the field
 * that gives it, or undefined for a backend that reaches its peer another way:
 * one of another kind, or an `mcpProxy` one whose requests the vault makes
 * (ADR-0092). A backend gives at least one, since with neither each call of its
 * tools would be refused as it is made (ADR-0005, amended 2026-12-27). Which of
 * the two a deployment needs is its path's to say: lint:binding-parity holds
 * each where it is bound. `nor` is the other way a backend of the kind may give.
 */
function peerNames(k: BackendKind): { what: string; names: readonly [PeerName, PeerName]; nor: string } | undefined {
  if ("mcpProxy" in k) {
    if ("vaultService" in k.mcpProxy) return undefined;
    const { serviceBinding, urlBinding } = k.mcpProxy;
    return {
      what: "upstream",
      names: [["serviceBinding", serviceBinding], ["urlBinding", urlBinding]],
      nor: ", nor vaultService, the vault service that makes its requests (ADR-0092)",
    };
  }
  const through = "udsForward" in k ? k.udsForward : "leylineNet" in k ? k.leylineNet : undefined;
  if (through === undefined) return undefined;
  const { companionBinding, companionUrlBinding } = through;
  return { what: "companion", names: [["companionBinding", companionBinding], ["companionUrlBinding", companionUrlBinding]], nor: "" };
}

type PeerName = readonly [field: string, name: string];

/**
 * What an `mcpProxy` backend's naming needs (`ProxyToolNames`, ./spec.ts;
 * ADR-0006, amended 2026-12-23). A backend lists an upstream tool under its
 * `stripPrefix` then the upstream's name, and lists only names under its
 * prefix, so each tool it claims is listed there, and one with no claims has
 * a name that can be under both. A static backend lists and serves the tools
 * it declares, so it claims none.
 */
function checkProxyNames(name: string, prefix: string, spec: HttpForwardBackend): void {
  const claims = spec.claims;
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
  const strip = spec.stripPrefix;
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

/**
 * The tools a route attests the calls of (ADR-0012, amended 2026-12-27) are
 * ones a call of the route can reach, so a name that is misspelt, or that a
 * backend no longer lists, is refused where it would have attested nothing.
 * Each is named once, with one place its answer names a bead, and that place
 * is a JSON Pointer.
 */
function checkAttested(attests: readonly AttestedTool[], backends: readonly Backend[]): void {
  const listable = backends.map(listableNames);
  const named = new Set<string>();
  for (const { tool, beadId } of attests) {
    if (tool === ORCHESTRATED_TOOL) {
      throw new TypeError(
        `manifest: the /mcp route's attests names "${tool}", which the gateway attests with the bead it writes ` +
        "(ADR-0012): leave it out",
      );
    }
    if (!listable.some((names) => canList(names, tool))) {
      throw new TypeError(
        `manifest: the /mcp route's attests names the tool ${JSON.stringify(tool)}, which no backend of the route can list`,
      );
    }
    if (named.has(tool)) {
      throw new TypeError(`manifest: the /mcp route's attests names the tool "${tool}" twice`);
    }
    named.add(tool);
    const problem = pointerProblem(beadId);
    if (problem !== undefined) {
      throw new TypeError(
        `manifest: the /mcp route's attests gives "${tool}" the beadId ${JSON.stringify(beadId)}, ` +
        `which is no JSON Pointer (RFC 6901): ${problem}`,
      );
    }
  }
}

/** A name both can list, described, or `undefined` when they share none. */
function sharedName(a: ListableNames, b: ListableNames): string | undefined {
  for (const n of a.names) if (canList(b, n)) return `the tool "${n}"`;
  for (const n of b.names) if (canList(a, n)) return `the tool "${n}"`;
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
