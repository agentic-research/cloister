/**
 * GET /health: the gateway is up.
 *
 * It is a liveness probe's, asked with no lease, and says nothing of what the
 * gateway serves or reaches. The registry listing says the first
 * (well-known-mcp-registry.ts), and whether a peer answers is known by the
 * call that asks it.
 */

import { claimMatcher, type EdgeRoute } from "../router.ts";
import { FIXED_MOUNTS } from "../manifest/route-claims.ts";

export class HealthRoute implements EdgeRoute {
  readonly claims = FIXED_MOUNTS.health.claims;
  readonly match = claimMatcher(this.claims);

  async handle(): Promise<Response> {
    return Response.json({ status: "ok", service: "cloister" });
  }
}
