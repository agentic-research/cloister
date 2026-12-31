// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one function a gateway's declaration goes through before the gateway
// serves it (ADR-0090 §3).
//
// The declaration is the `Cloister.Gateway` value of manifest/cloister.capnp
// in capnp's JSON form, which `cloister cluster generate` writes to a cluster
// directory's gateway/gateway.json. It is read here:
//   - by the gateway, while its module is evaluated (`gatewayHandler`,
//     src/gateway.ts): on workerd from the binding the cluster directory's
//     gateway/config.capnp embeds it in (src/index.ts), and on Cloudflare
//     from the file built into the Worker (src/cloudflare.ts). A missing or
//     bad declaration stops the Worker before it serves;
//   - by `cloister cluster generate`, before it writes the file
//     (cli/lib/cluster/emit-gateway.mjs).
//
// It imports nothing that reaches a platform, so the CLI can run it under
// Node.

import {
  GatewaySchema,
  type Backend as DeclaredBackend,
  type HttpForwardBackend as DeclaredHttpForwardBackend,
  type Route as DeclaredRoute,
  type ServiceBindingProxySpec as DeclaredServiceBindingProxySpec,
} from "../generated/cloister.zod.ts";
import { checkGateway } from "./check.ts";
import { capnpIssues } from "./schema-issues.ts";
import type {
  Backend,
  BackendKind,
  Gateway,
  HttpForwardBackend,
  McpToolSpec,
  Route,
  ServiceBindingProxySpec,
} from "./types.ts";
import { isRecord } from "../wire/json-object.ts";

/**
 * Read a gateway's declaration: check it against the schema's generated zod,
 * give each of the gateway's own tools the input schema its code registers,
 * and run the checks every declaration passes (`checkGateway`). Throws a
 * `TypeError` naming the first problem.
 *
 * `toolSchemas` maps a tool's name to the JSON Schema its handler registers
 * (src/generated/tool-schemas.ts). A tool's schema is the code's, not the
 * cluster's: a tool whose `inputSchemaJson` is empty gets the code's, and one
 * that declares a different schema is refused (cloister-7ca96c). A tool the
 * code registers no schema for keeps the one it declares.
 */
export function readGatewayDeclaration(
  json: unknown,
  toolSchemas: Readonly<Record<string, unknown>>,
): Gateway {
  const parsed = parseGatewayDeclaration(json);
  const gateway: Gateway = {
    ...parsed,
    routes: parsed.routes.map((route) => withToolSchemas(route, toolSchemas)),
  };
  checkGateway(gateway);
  return gateway;
}

/**
 * The declaration's shape only: checked against the schema's generated zod,
 * with every field the JSON leaves out at the schema's default. A field or a
 * kind the schema does not define is refused, and so is a value of a field it
 * keeps only to hold its ordinal. `readGatewayDeclaration` starts here;
 * `cloister cluster generate` uses it alone for the form it writes, since a
 * tool's schema is the code's, not the cluster's.
 */
export function parseGatewayDeclaration(json: unknown): Gateway {
  const parsed = GatewaySchema.safeParse(json);
  if (!parsed.success) {
    // The first problem, read into the member of each union the declaration
    // names, so a mistake inside a route's or a backend's kind is named where
    // it is, not as the union's "Invalid input" (`capnpIssues`).
    const [first] = capnpIssues(parsed.error.issues);
    const at = first !== undefined && first.path.length > 0 ? ` at ${first.path.map(String).join(".")}` : "";
    throw new TypeError(
      `manifest: the gateway's declaration is not a Cloister.Gateway (manifest/cloister.capnp)${at}: ` +
        `${first?.message ?? parsed.error.message}`,
    );
  }
  return { ...parsed.data, routes: parsed.data.routes.map(routeOf) };
}

function routeOf(route: DeclaredRoute): Route {
  const k = route.kind;
  if ("serviceBindingProxy" in k) return { ...route, kind: { serviceBindingProxy: proxyOf(route.path, k.serviceBindingProxy) } };
  if (!("mcp" in k)) return { ...route, kind: k };
  return { ...route, kind: { mcp: { ...k.mcp, backends: k.mcp.backends.map(backendOf) } } };
}

/**
 * `upstreamHost @1` is in the schema only to hold its ordinal: it named the
 * host of the upstream URL, which the route wrote as a literal, and a request
 * through the binding now names the authority the gateway's host dials
 * (ADR-0075 §18). The gateway's types leave it out.
 */
function proxyOf(path: string, spec: DeclaredServiceBindingProxySpec): ServiceBindingProxySpec {
  const { upstreamHost, ...kept } = spec;
  if (upstreamHost !== "") {
    throw new TypeError(
      `manifest: route "${path}" sets upstreamHost, which is retired: nothing read it. A request through ` +
        `the binding names the authority the gateway's host dials. Remove upstreamHost (ADR-0075 §18)`,
    );
  }
  return kept;
}

function backendOf(b: DeclaredBackend): Backend {
  const k = b.kind;
  if ("mcpProxy" in k) return { ...b, kind: { mcpProxy: mcpProxyOf(b.name, k.mcpProxy) } };
  return { ...b, kind: k };
}

/**
 * An `mcpProxy` backend, as the way it says its upstream is reached: by the
 * names of its bindings, or by the vault service that makes its requests
 * (ADR-0092). One that gives both is refused, since the vault asks at the URL
 * the service declares, and nothing would read the other.
 *
 * `protocolModeRetired @5` is in the schema only to hold its ordinal: it held
 * the protocol mode as text, which the proxy read as `current` whatever it
 * said but `next` and `auto`. The mode is `protocolMode @8`, a `ProtocolMode`,
 * which the schema's zod holds to the modes the proxy implements (ADR-0015,
 * amended 2026-12-23). The gateway's types leave it out.
 */
function mcpProxyOf(name: string, spec: DeclaredHttpForwardBackend): HttpForwardBackend {
  const { protocolModeRetired, vaultService, ...bound } = spec;
  if (protocolModeRetired !== "") {
    throw new TypeError(
      `manifest: backend "${name}" sets protocolModeRetired, which is retired: the backend's mode is ` +
        `protocolMode, one of "current", "next" and "auto" (ADR-0015, amended 2026-12-23). Remove protocolModeRetired`,
    );
  }
  if (vaultService === "") return bound;
  const { serviceBinding, urlBinding, ...kept } = bound;
  const bindings = [...(serviceBinding === "" ? [] : ["serviceBinding"]), ...(urlBinding === "" ? [] : ["urlBinding"])];
  if (bindings.length > 0) {
    throw new TypeError(
      `manifest: backend "${name}" gives vaultService and ${bindings.join(" and ")}: the vault makes its requests, at the ` +
        `URL the service "${vaultService}" declares, so nothing would read ${bindings.length === 1 ? "the binding" : "the bindings"}. ` +
        `Give vaultService alone, or leave it out (ADR-0092)`,
    );
  }
  return { ...kept, vaultService };
}

function withToolSchemas(route: Route, toolSchemas: Readonly<Record<string, unknown>>): Route {
  if (!("mcp" in route.kind)) return route;
  const backends = route.kind.mcp.backends.map((b) => ({ ...b, kind: kindWithToolSchemas(b, toolSchemas) }));
  return { ...route, kind: { mcp: { ...route.kind.mcp, backends } } };
}

function kindWithToolSchemas(b: Backend, toolSchemas: Readonly<Record<string, unknown>>): BackendKind {
  const k = b.kind;
  const each = (tools: readonly McpToolSpec[]) => tools.map((t) => withToolSchema(t, toolSchemas));
  if ("durableObject" in k)  return { durableObject:  { ...k.durableObject,  tools: each(k.durableObject.tools) } };
  if ("mcpProxy" in k)       return { mcpProxy:       { ...k.mcpProxy,       tools: each(k.mcpProxy.tools) } };
  if ("serviceBinding" in k) return { serviceBinding: { ...k.serviceBinding, tools: each(k.serviceBinding.tools) } };
  if ("udsForward" in k)     return { udsForward:     { ...k.udsForward,     tools: each(k.udsForward.tools) } };
  if ("leylineNet" in k)     return { leylineNet:     { ...k.leylineNet,     tools: each(k.leylineNet.tools) } };
  const _exhaustive: never = k;
  void _exhaustive;
  throw new TypeError(`manifest: backend "${b.name}" has no kind`);
}

function withToolSchema(t: McpToolSpec, toolSchemas: Readonly<Record<string, unknown>>): McpToolSpec {
  if (!Object.hasOwn(toolSchemas, t.name)) return t;
  if (t.inputSchemaJson === "") return { ...t, inputSchemaJson: JSON.stringify(toolSchemas[t.name]) };
  let declared: unknown;
  try {
    declared = JSON.parse(t.inputSchemaJson);
  } catch {
    throw new TypeError(`manifest: tool "${t.name}" has an inputSchemaJson that is not JSON`);
  }
  // What a JSON Schema means does not depend on the order of an object's
  // keys, so the two are compared with each object's keys sorted.
  const declaredText = sortedJson(declared);
  const registeredText = sortedJson(toolSchemas[t.name]);
  if (declaredText !== registeredText) {
    throw new TypeError(
      `manifest: tool "${t.name}" declares an input schema that differs from the one its code ` +
      `registers in src/tool-schemas/ (cloister-7ca96c): declared ${declaredText}, registered ` +
      `${registeredText}. Declare its inputSchemaJson empty, and the code's is used; or change ` +
      `src/tool-schemas/ if the declared one is right.`,
    );
  }
  return t;
}

/** JSON text with each object's keys in sorted order, at every depth. Arrays keep their order. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    return isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v;
  });
}
