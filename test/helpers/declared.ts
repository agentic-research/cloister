// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a test declares, as the gateway reads it. The test writes the part it is
// about, and the declaration's reader gives every other field the schema's
// default, as it does for a gateway/gateway.json that leaves the field out.

import { parseGatewayDeclaration } from "../../src/manifest/declaration.ts";
import type { Gateway, HttpForwardBackend } from "../../src/manifest/types.ts";

/** Any part of a declaration, to any depth. */
export type Part<T> =
  T extends readonly (infer Item)[] ? readonly Part<Item>[]
  : T extends object ? { readonly [Field in keyof T]?: Part<T[Field]> }
  : T;

/**
 * The gateway whose declaration says `part`. Every declaration has a metadata,
 * an actor and a policy, whatever it says in them, so each stands here, empty,
 * where the part gives none.
 */
export const declared = (part: Part<Gateway>): Gateway =>
  parseGatewayDeclaration({ metadata: {}, actor: {}, policy: {}, ...part });

/** The `mcpProxy` backend's spec that says `part`. */
export function declaredProxy(part: Part<HttpForwardBackend>): HttpForwardBackend {
  const backends = [{ name: "proxied", handlesPrefix: "", kind: { mcpProxy: part } }];
  for (const { kind } of declared({ routes: [{ path: "/mcp", kind: { mcp: { backends } } }] }).routes) {
    if (!("mcp" in kind)) continue;
    for (const backend of kind.mcp.backends) if ("mcpProxy" in backend.kind) return backend.kind.mcpProxy;
  }
  throw new Error("a declaration of one mcpProxy backend has none");
}
