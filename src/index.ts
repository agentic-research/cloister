/**
 * cloister — SSE/HTTP edge router for the ART constellation.
 *
 * cloister is *not* an MCP gateway. It is an edge router that delivers bytes
 * over SSE/HTTP to a table of EdgeRoutes; MCP is one tenant of that pipe.
 *
 * Architecture: ADR-0001 (workerd choice), ADR-0002 (router + backends seam),
 *               ADR-0004 (Cap'n Proto manifest as the registration format),
 *               ADR-0090 (the gateway runs what its cluster directory declares).
 *
 * The route table is not written here. `cloister cluster generate` renders it
 * from this repository's cluster.toml and cluster.lock.toml into
 * `gateway/gateway.json`, and it is read when this module is evaluated, by
 * the one function every declaration goes through (`readGatewayDeclaration`):
 * a declaration it refuses stops the Worker before it serves. To add a
 * tenant, add its route to cluster.toml and run `cloister cluster generate`.
 */

import type { Env } from "./types.js";
import { Router } from "./router.js";
import { instantiate } from "./manifest/runtime.js";
import { readGatewayDeclaration } from "./manifest/declaration.js";
import { toolSchemas } from "./generated/tool-schemas.js";
import declaration from "../gateway/gateway.json";

export { BeadStore } from "./beads.js";
export { TrustStore } from "./trust-store.js";
export { BlobStore } from "./blob-store.js";
export { CredentialVault } from "./vault-store.js";

const router = new Router(instantiate(readGatewayDeclaration(declaration, toolSchemas)));

export default {
  fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return router.handle(request, env);
  },
} satisfies ExportedHandler<Env>;
