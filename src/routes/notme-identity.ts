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

import { claimMatcher, type EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { addressed } from "../core-env.ts";
import { FIXED_MOUNTS } from "../manifest/route-claims.ts";
import { relayed } from "./relay.ts";

export class NotmeIdentityRoute implements EdgeRoute {
  // Every path beneath "/identity/", not "/identity" itself: the proxy
  // forwards the rest of the path as it is.
  readonly claims = FIXED_MOUNTS.serviceBindingProxy.claims;
  readonly match = claimMatcher(this.claims);

  async handle(request: Request, env: Env): Promise<Response> {
    const url      = new URL(request.url);
    const stripped = url.pathname.replace(/^\/identity/, "") || "/";
    return relayed("NOTME", env.NOTME.fetch(new Request(addressed(env, "NOTME", stripped + url.search), request)));
  }
}
