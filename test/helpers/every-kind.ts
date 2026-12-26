// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A gateway with a route of every kind there is, what a client may ask of it,
// and a stand-in for each peer it relays to.

import { createExecutionContext, env } from "cloudflare:test";
import { vi } from "vitest";
import { routeAnswerers, type KindName } from "../../src/manifest/route-claims.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import { Router } from "../../src/router.ts";
import type { Env } from "../../src/types.ts";
import { claimedPath } from "./route-claims.ts";
import { shippedGateway } from "./shipped-gateway.ts";

/** This repository's gateway, with a route of each kind it does not declare: every kind there is. */
export const EVERY_KIND: Gateway = {
  ...shippedGateway,
  routes: [
    ...shippedGateway.routes,
    { path: "/proxy", kind: { httpProxy: { urlBinding: "PROXIED", stripPrefix: "/proxy" } } },
    { path: "/", kind: { tenantDispatch: { tenants: [
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
      { name: "bob", mode: "path-prefix", matchValue: "/t/bob", binding: "T_BOB" },
    ] } } },
  ],
};

/** A request at each path a route of any kind claims, by each method it takes there: a GET and a POST where it takes any. */
export const CLAIMED: ReadonlyArray<{ readonly kind: KindName; readonly method: string; readonly url: string }> =
  EVERY_KIND.routes.flatMap((route) => routeAnswerers(route).flatMap(({ claims }) => claims).flatMap(({ methods, host, pathname }) =>
    (methods === "any" ? ["GET", "POST"] : methods).map((method) => ({
      kind: Object.keys(route.kind)[0] as KindName,
      method,
      url:  `https://${host ?? "gateway.example"}${claimedPath(pathname)}`,
    }))));

export type Peer = (request: Request) => Promise<Response>;

/**
 * What the gateway of `declared`, reached by the name gateway.example, answers
 * when `peer` is behind each binding it relays through, its other bindings the
 * pool's and `over`. It replaces the Worker's own fetch, which
 * `vi.restoreAllMocks` puts back.
 */
export function gatewayReaching(peer: Peer, declared: Gateway = EVERY_KIND, over: Partial<Env> = {}): Peer {
  // An httpProxy's peer is named by a URL, and reached by the Worker's own fetch.
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => peer(new Request(input, init)));
  const bound = Object.assign({}, env, {
    ALLOWED_HOSTS: "gateway.example",
    NOTME: { fetch: peer }, T_ALICE: { fetch: peer }, T_BOB: { fetch: peer }, PROXIED: "https://upstream.example",
  }, over) as Env;
  const router = new Router(instantiate(declared));
  return (request) => router.handle(request, bound, createExecutionContext());
}
