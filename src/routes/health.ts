/**
 * GET /health — service liveness + backend configuration snapshot.
 *
 * Returns a stable shape so external probes can assert connectivity. The
 * `backends` field reports configured (not necessarily reachable) targets.
 */

import { claimMatcher, type EdgeRoute } from "../router.ts";
import type { Env } from "../types.ts";
import { FIXED_MOUNTS } from "../manifest/route-claims.ts";

export class HealthRoute implements EdgeRoute {
  private readonly answers = claimMatcher(FIXED_MOUNTS.health.claims);

  match(request: Request): boolean {
    return this.answers(request);
  }

  async handle(_request: Request, env: Env): Promise<Response> {
    return Response.json({
      status: "ok",
      service: "cloister",
      backends: {
        notme:  "service-binding",
        // The gateway's connection to rosary, ROSARY_BUNDLE, wins over the
        // URL var when it is bound (ADR-0075 §13, §14), as in the
        // orchestrator and mcpProxy.
        rosary: typeof env.ROSARY_BUNDLE?.fetch === "function"
          ? "service-binding"
          : env.ROSARY_MCP_URL || "not configured",
        signet: env.SIGNET_URL     || "not configured",
      },
    });
  }
}
