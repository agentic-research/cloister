// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="vite/types/importMeta.d.ts" />
//
// This repository's gateway declaration as the gateway reads it when it
// starts (`gatewayHandler`, src/gateway.ts): gateway/gateway.json, which
// `cloister cluster generate` renders from cluster.toml and
// cluster.lock.toml, through `readGatewayDeclaration` (ADR-0090). A test that
// pins what the shipped gateway serves reads it here, so it cannot pass
// against an invented one.

import declaration from "../../gateway/gateway.json";
import { readGatewayDeclaration } from "../../src/manifest/declaration.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import { toolSchemas } from "../../src/generated/tool-schemas.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import { DisclosureRoute } from "../../src/routes/disclosure.ts";
import { McpEdgeRoute } from "../../src/routes/mcp.ts";

export const shippedGateway: Gateway = readGatewayDeclaration(declaration, toolSchemas);

/**
 * Every cluster directory's gateway declaration, as its gateway reads it:
 * this repository's and each recipe's, which `cloister init` copies and
 * `recipes:check` holds to what the recipe's cluster.toml renders. Vite reads
 * the files a glob names, so a recipe added is read with no list to edit.
 * Keyed by the file's path from this one.
 */
export const clusterGateways: ReadonlyMap<string, Gateway> = new Map(
  Object.entries(
    import.meta.glob<unknown>(["../../gateway/gateway.json", "../../recipes/*/gateway/gateway.json"], {
      eager:  true,
      import: "default",
    }),
  ).map(([path, read]) => [path, readGatewayDeclaration(read, toolSchemas)]),
);

/**
 * The shipped gateway's MCP route, with the backends it declares, built as the
 * gateway builds it when it starts (`instantiate`). A test that calls a tool
 * through the edge calls one the gateway declares.
 */
export function shippedMcpRoute(): McpEdgeRoute {
  const route = instantiate(shippedGateway).find((candidate) => candidate instanceof McpEdgeRoute);
  if (route === undefined) throw new Error("gateway/gateway.json declares no mcp route");
  return route;
}

/**
 * The shipped gateway's disclosure route, built as the gateway builds it when
 * it starts: with the policy it declares, and naming in a page's header the
 * key its lease gate verifies a certificate under.
 */
export function shippedDisclosureRoute(): DisclosureRoute {
  const route = instantiate(shippedGateway).find((candidate) => candidate instanceof DisclosureRoute);
  if (route === undefined) throw new Error("gateway/gateway.json declares no disclosure route");
  return route;
}
