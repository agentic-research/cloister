// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's declaration, as its code reads it.
//
// The gateway reads gateway/gateway.json as a `Gateway`
// (`readGatewayDeclaration`, ./declaration.ts, ADR-0090). Its types are the
// ones generated from the schemas in manifest/
// (src/generated/cloister.zod.ts), and what a field means is the schema's to
// say. This file adds the two things a Cap'n Proto schema has no way to say:
//
//   - which fields name a binding, the kind the gateway reads it as, and the
//     deployment paths that bind it (`BindingName`, ../core-env.ts), which
//     lint:binding-parity holds each path to;
//   - which fields the schema keeps for their ordinals alone. The reader
//     refuses a value for one, so the gateway's types leave it out.
//
// So a field written here names a binding, or holds a type that does, and every
// other one is the schema's (lint/test/declared-types.test.mjs). A union is an
// object with one key, its variant's name, which is how capnp writes one in
// JSON. A struct a declaration may write in one of several ways is a union of
// types too, each of which leaves out what the other ways hold.

import type { BindingName } from "../core-env.ts";
import type * as Declared from "../generated/cloister.zod.ts";
import type { VaultProxyServiceConfig } from "../routes/vault-service.ts";

export type { AttestedTool, InterlacePolicy, ProtocolMode } from "../generated/cloister.zod.ts";
/** A tool as a declaration writes it, its input schema as JSON text. What the gateway makes of one is `McpTool` (../types.ts). */
export type { McpTool as McpToolSpec } from "../generated/cloister.zod.ts";
/** A vault service as a declaration writes it. What the vault route makes of one is `VaultProxyService` (../routes/vault-proxy.ts). */
export type { VaultProxyServiceConfig };

export interface Gateway extends Omit<Declared.Gateway, "routes"> {
  routes:             readonly Route[];
  actor:              Actor;
  vaultProxyServices: readonly VaultProxyServiceConfig[];
}

export interface Actor extends Declared.Actor {
  /** Empty, the identity routes publish no key (`declaredActor`, ../routes/published-actor.ts). */
  pubkeyBinding: BindingName<"text"> | "";
}

export interface Route extends Omit<Declared.Route, "kind"> {
  kind: RouteKind;
}

/** Each kind of route whose spec holds a binding's name, and every other kind as the schema has it. */
export type RouteKind =
  | { mcp:                 McpRouteSpec }
  | { serviceBindingProxy: ServiceBindingProxySpec }
  | { httpProxy:           HttpProxySpec }
  | { tenantDispatch:      TenantDispatchSpec }
  | Exclude<
    Declared.Route["kind"],
    { mcp: unknown } | { serviceBindingProxy: unknown } | { httpProxy: unknown } | { tenantDispatch: unknown }
  >;

export interface ServiceBindingProxySpec extends Omit<Declared.ServiceBindingProxySpec, "upstreamHost"> {
  binding: BindingName<"service">;
}

/** Cloudflare alone serves the route: a workerd config holds no URL (ADR-0090 §5). */
export interface HttpProxySpec extends Declared.HttpProxySpec {
  urlBinding: BindingName<"text", "cloudflare">;
}

export interface TenantDispatchSpec extends Declared.TenantDispatchSpec {
  tenants: readonly TenantDispatchRow[];
}

export interface TenantDispatchRow extends Declared.TenantDispatchRow {
  binding: BindingName<"service">;
}

export interface McpRouteSpec extends Omit<Declared.McpRouteSpec, "backends"> {
  backends: readonly Backend[];
}

export interface Backend extends Omit<Declared.Backend, "kind"> {
  kind: BackendKind;
}

export type BackendKind =
  | { durableObject:  DoBackend }
  | { mcpProxy:       HttpForwardBackend }
  | { serviceBinding: ServiceBindingBackend }
  | { udsForward:     UdsForwardBackend }
  | { leylineNet:     LeylineNetBackend };

export interface DoBackend extends Declared.DoBackend {
  binding: BindingName<"namespace">;
}

/** An MCP server the gateway is a client of, by one of the two ways a backend says how it is reached. */
export type HttpForwardBackend = BoundForwardBackend | VaultedForwardBackend;

/** Its upstream has one name for each deployment path: a service binding on workerd, a URL on Cloudflare (ADR-0075 §14). */
export interface BoundForwardBackend extends Omit<Declared.HttpForwardBackend, "protocolModeRetired" | "vaultService"> {
  serviceBinding: BindingName<"service", "workerd">;
  urlBinding:     BindingName<"text", "cloudflare">;
}

/** The vault service it names makes its requests, on either path (ADR-0092), so it names no binding. */
export interface VaultedForwardBackend
  extends Omit<Declared.HttpForwardBackend, "protocolModeRetired" | "serviceBinding" | "urlBinding"> {}

export interface ServiceBindingBackend extends Declared.ServiceBindingBackend {
  binding: BindingName<"service">;
}

/** Its companion is named as an `mcpProxy` backend's upstream is, once for each path (ADR-0005, amended 2026-12-27). */
export interface UdsForwardBackend extends Declared.UdsForwardBackend {
  companionBinding:    BindingName<"service", "workerd">;
  companionUrlBinding: BindingName<"text", "cloudflare">;
}

/** Its companion is named as a `udsForward` backend's is. */
export interface LeylineNetBackend extends Declared.LeylineNetBackend {
  companionBinding:    BindingName<"service", "workerd">;
  companionUrlBinding: BindingName<"text", "cloudflare">;
}
