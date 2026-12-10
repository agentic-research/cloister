/**
 * /identity/* → notme, through the NOTME binding.
 *
 * Strips the /identity prefix so notme sees its own root paths. On Cloudflare
 * the binding is the notme-bot Worker's; under workerd it is the gateway's
 * connection to notme-identity, whose address the placement gives (ADR-0075
 * §14). Either way the request is addressed to the authority the gateway's
 * host dials notme at (`addressed`, ADR-0075 §18), not the client's: workerd
 * sends a request's URL authority as its `Host`.
 */

import type { EdgeRoute } from "../router.js";
import type { Env } from "../types.js";
import { addressed } from "../core-env.js";

const IDENTITY_PATTERN = new URLPattern({ pathname: "/identity/*" });

export class NotmeIdentityRoute implements EdgeRoute {
  match(request: Request): boolean {
    // URLPattern rejects "/identity" (no trailing segment), accepts
    // "/identity/<anything>". The `*` greedy matcher captures the rest
    // of the path so the proxy can forward it as-is.
    return IDENTITY_PATTERN.test(request.url);
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const url      = new URL(request.url);
    const stripped = url.pathname.replace(/^\/identity/, "") || "/";
    return env.NOTME.fetch(new Request(addressed(env, "NOTME", stripped + url.search), request));
  }
}
