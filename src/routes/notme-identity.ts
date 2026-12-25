/**
 * /identity/* → notme, through the NOTME binding.
 *
 * Takes the declared prefix (/identity) off the path, so notme sees its own
 * root paths. On Cloudflare the binding is the notme-bot Worker's; under
 * workerd it is the gateway's connection to notme-identity, whose address the
 * placement gives (ADR-0075 §14). Either way the request is addressed to the
 * authority the gateway's host dials notme at (`addressed`, ADR-0075 §18),
 * not the client's: workerd sends a request's URL authority as its `Host`.
 */

import { claimMatcher, type EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { addressed } from "../core-env.ts";
import { FIXED_MOUNTS, pathBeneath } from "../manifest/route-claims.ts";
import { notFound } from "./not-found.ts";
import { relayed } from "./relay.ts";

export class NotmeIdentityRoute implements EdgeRoute {
  private readonly stripPrefix: string;
  // Every path beneath "/identity/", not "/identity" itself: the proxy
  // forwards the rest of the path as it is.
  readonly claims = FIXED_MOUNTS.serviceBindingProxy.claims;
  readonly match = claimMatcher(this.claims);

  constructor(stripPrefix: string) {
    this.stripPrefix = stripPrefix;
  }

  async handle(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = pathBeneath(url.pathname, this.stripPrefix);
    if (path === undefined) return notFound();
    return relayed("NOTME", env.NOTME, addressed(env, "NOTME", path + url.search), request);
  }
}
