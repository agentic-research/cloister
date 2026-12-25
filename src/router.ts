/**
 * Edge router — protocol-agnostic dispatch over an ordered table of EdgeRoutes.
 *
 * Routes are tried in declaration order; the first whose `match(request)` returns
 * true handles the request, and a request none matches gets the gateway's one
 * 404 (`notFound`; ADR-0002, amended 2026-12-25). Routes never see one another and
 * never call back into the Router; they return a Response. A route matches by
 * its claims (`claimMatcher`), each at or beneath the path it declares, and
 * the declaration's check refuses a route the routes before it answer in full
 * (src/manifest/route-claims.ts; ADR-0002, amended 2026-12-24).
 *
 * The Router does not know about MCP, SSE, or any application protocol. It only
 * delivers bytes to the matching route.
 */

import type { Env } from "./types.ts";
import type { Claim } from "./manifest/route-claims.ts";
import { notFound } from "./routes/not-found.ts";

/**
 * What a route is handed of the request's execution context: a way to keep
 * work it starts running after it answers, since the runtime may cancel what
 * a request started once it is answered (`ExecutionContext.waitUntil`).
 *
 * It is that alone, so no value reaches a route through it: `waitUntil` takes
 * a promise and returns nothing. A route has no slot for an identity a caller
 * asserts (`test/edge-route-contract.test.ts`, cloister-99a85a), and the
 * runtime's context would be one, since it carries the props a binding sets
 * (`ctx.props`). So the Router hands each route an object of its own.
 */
export interface AfterAnswer {
  waitUntil(promise: Promise<unknown>): void;
}

export interface EdgeRoute {
  match(request: Request): boolean;
  handle(request: Request, env: Env, afterAnswer: AfterAnswer): Promise<Response>;
}

/**
 * A route's `match`, built from its claims: whether one of them answers the
 * request. A claim's pathname is a URLPattern pattern, compiled here once. A
 * claim that names a host is a tenantDispatch row's, which its route's own
 * table matches (`matchTenant`).
 */
export function claimMatcher(claims: readonly Claim[]): (request: Request) => boolean {
  const compiled = claims.map((claim) => {
    if (claim.host !== undefined) {
      throw new TypeError(`a claim that names a host is matched by its route's table: ${claim.host}`);
    }
    return { methods: claim.methods, pattern: new URLPattern({ pathname: claim.pathname }) };
  });
  return (request) =>
    compiled.some(
      ({ methods, pattern }) =>
        (methods === "any" || methods.includes(request.method)) && pattern.test(request.url),
    );
}

export class Router {
  private readonly routes: readonly EdgeRoute[];

  constructor(routes: readonly EdgeRoute[]) {
    this.routes = routes;
  }

  async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const afterAnswer: AfterAnswer = { waitUntil: (promise) => ctx.waitUntil(promise) };
    for (const route of this.routes) {
      if (route.match(request)) return route.handle(request, env, afterAnswer);
    }
    return notFound();
  }
}
