/**
 * cloister on Cloudflare Workers: the entry wrangler.toml names, and the one
 * the worker tests run (vitest.config.ts).
 *
 * A Cloudflare Worker is given no config file, so its route table is built
 * into it: gateway/gateway.json, which `cloister cluster generate` renders
 * from this repository's cluster.toml and cluster.lock.toml, imported here
 * and read by the one function every declaration goes through
 * (`gatewayHandler`, src/gateway.ts). On workerd, src/index.ts is the entry,
 * and reads its cluster directory's (ADR-0090).
 */

import { gatewayHandler } from "./gateway.js";
import declaration from "../gateway/gateway.json";

export * from "./durable-objects.js";

export default gatewayHandler(declaration);
