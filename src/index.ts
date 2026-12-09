/**
 * cloister — SSE/HTTP edge router for the ART constellation, as workerd runs
 * it.
 *
 * cloister is *not* an MCP gateway. It is an edge router that delivers bytes
 * over SSE/HTTP to a table of EdgeRoutes; MCP is one tenant of that pipe.
 *
 * Architecture: ADR-0001 (workerd choice), ADR-0002 (router + backends seam),
 *               ADR-0004 (Cap'n Proto manifest as the registration format),
 *               ADR-0090 (the gateway runs what its cluster directory declares).
 *
 * The image builds this entry. Its route table is the cluster directory's:
 * the config `cloister cluster generate` renders into gateway/ gives it the
 * declaration as a binding, which is read when this module is evaluated
 * (`renderedDeclaration`, src/gateway.ts). A config that does not fit the
 * image's code, or one not rendered at all, stops the Worker before it
 * serves. On Cloudflare, src/cloudflare.ts is the entry.
 */

import { env } from "cloudflare:workers";

import type { Env } from "./types.js";
import { gatewayHandler, renderedDeclaration } from "./gateway.js";

export * from "./durable-objects.js";

export default gatewayHandler(renderedDeclaration(env as unknown as Env));
