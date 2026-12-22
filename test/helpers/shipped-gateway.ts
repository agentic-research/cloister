// SPDX-License-Identifier: AGPL-3.0-or-later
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
import { McpEdgeRoute } from "../../src/routes/mcp.ts";

export const shippedGateway: Gateway = readGatewayDeclaration(declaration, toolSchemas);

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
