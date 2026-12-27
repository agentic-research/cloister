// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A claim says whether a lease admits the requests it takes (`leased`,
// src/manifest/route-claims.ts), and `cloister cluster generate` tells an
// operator by it which requests a gateway with no authority refuses. This
// asks such a gateway, outside dev mode, for what each claim of every kind of
// route takes, and holds the word to the lease check (ADR-0053 rule 5).

import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_PATH } from "../../src/manifest/route-paths.ts";
import { IDENTITY_BRIDGE_PATHS, routeAnswerers, routeKind } from "../../src/manifest/route-claims.ts";
import { ERR_CA_UNAVAILABLE } from "../../src/routes/lease-middleware.ts";
import { ACTOR_FINGERPRINT, ACTOR_KEY_B64 } from "../helpers/actor.ts";
import { EVERY_KIND, gatewayReaching } from "../helpers/every-kind.ts";
import { claimedPath } from "../helpers/route-claims.ts";

const CLAIMS = EVERY_KIND.routes.flatMap((route) =>
  routeAnswerers(route).flatMap(({ claims }) => claims).map((claim) => ({ kind: routeKind(route), claim, pathname: claim.pathname })),
);

/** What a client POSTs at each path whose route reads the body before it asks for a lease: a call it would take. */
const POSTED: Readonly<Record<string, RequestInit>> = {
  [MCP_PATH]: { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), headers: { "content-type": "application/json" } },
  [IDENTITY_BRIDGE_PATHS.oauthToken]: { body: new URLSearchParams({ grant_type: "client_credentials", scope: "tool:bead_list:*" }) },
};
const sent = (pathname: string, method: string): RequestInit => ({ method, ...(method === "POST" ? POSTED[pathname] : {}) });

describe("a claim marked leased", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(CLAIMS)("is one the lease check is asked of: $kind, $pathname", async ({ claim }) => {
    // With no actor to publish, the identity bridge serves none of its paths.
    const actor = { INTERLACE_ACTOR_FP: ACTOR_FINGERPRINT, INTERLACE_MASTER_PUBKEY: ACTOR_KEY_B64 };
    const ask = gatewayReaching(async () => new Response("a peer's"), EVERY_KIND, Object.assign({ CLOISTER_MODE: "prod", INTERLACE_ROOT_PUBKEY: "" }, actor));
    const refusedForWantOfAnAuthority: boolean[] = [];
    for (const method of claim.methods === "any" ? ["GET", "POST"] : claim.methods) {
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      const answer = await ask(new Request(`https://${claim.host ?? "gateway.example"}${claimedPath(claim.pathname)}`, sent(claim.pathname, method)));
      await answer.arrayBuffer();
      const events: Array<{ target: string; code?: number }> = log.mock.calls.map(([line]) => JSON.parse(String(line)));
      refusedForWantOfAnAuthority.push(events.some(({ target, code }) => target === "lease_gate" && code === ERR_CA_UNAVAILABLE));
      log.mockRestore();
    }
    // One that names its methods asks a lease of each, or of none.
    if (claim.methods !== "any") expect(new Set(refusedForWantOfAnAuthority).size).toBe(1);
    expect(refusedForWantOfAnAuthority.includes(true)).toBe(claim.leased === true);
  });
});
