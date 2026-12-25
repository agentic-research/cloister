/**
 * Edge router — protocol-agnostic dispatch over an ordered table of EdgeRoutes.
 *
 * Routes are tried in declaration order; the first whose `match(request)` returns
 * true handles the request. One none matches is answered by the Router: 405,
 * naming the methods, where the routes answer its path by others
 * (`methodNotAllowed`), and the gateway's one 404 where they answer it by none
 * (`notFound`; ADR-0002, amended 2026-12-25). Routes never see one another and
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
import { methodNotAllowed } from "./routes/method-not-allowed.ts";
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
  /**
   * What the route answers (src/manifest/route-claims.ts). `match` says
   * whether one of them takes a request, and the Router reads by which
   * methods they answer the path of a request no route takes.
   */
  readonly claims: readonly Claim[];
  match(request: Request): boolean;
  handle(request: Request, env: Env, afterAnswer: AfterAnswer): Promise<Response>;
}

/**
 * The pathnames a claim answers: its URLPattern pattern, compiled. A claim
 * that names a host is a tenantDispatch row's, which its route's own table
 * matches (`matchTenant`).
 */
function pathnames(claim: Claim): URLPattern {
  if (claim.host !== undefined) {
    throw new TypeError(`a claim that names a host is matched by its route's table: ${claim.host}`);
  }
  return new URLPattern({ pathname: claim.pathname });
}

/**
 * A route's `match`, built from its claims: whether one of them answers the
 * request. Each claim's pattern is compiled here, once.
 */
export function claimMatcher(claims: readonly Claim[]): (request: Request) => boolean {
  const compiled = claims.map((claim) => ({ methods: claim.methods, pattern: pathnames(claim) }));
  return (request) =>
    compiled.some(
      ({ methods, pattern }) =>
        (methods === "any" || methods.includes(request.method)) && pattern.test(request.url),
    );
}

/**
 * The methods `claims` name for a request's path, each once, in order. A claim
 * that takes every method names none: a request at its path is its route's.
 */
function claimedMethods(claims: readonly Claim[]): (request: Request) => string[] {
  const named = claims.flatMap((claim) =>
    claim.methods === "any" ? [] : [{ methods: claim.methods, pattern: pathnames(claim) }],
  );
  return (request) =>
    [...new Set(named.flatMap(({ methods, pattern }) => (pattern.test(request.url) ? methods : [])))].sort();
}

export class Router {
  private readonly routes: readonly EdgeRoute[];
  /** By which methods the routes answer a request's path, read for one that none of them takes. */
  private readonly methodsAt: (request: Request) => string[];

  constructor(routes: readonly EdgeRoute[]) {
    this.routes = routes;
    this.methodsAt = claimedMethods(routes.flatMap((route) => route.claims));
  }

  async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const afterAnswer: AfterAnswer = { waitUntil: (promise) => ctx.waitUntil(promise) };
    for (const route of this.routes) {
      if (route.match(request)) return route.handle(request, env, afterAnswer);
    }
    const methods = this.methodsAt(request);
    return methods.length === 0 ? notFound() : methodNotAllowed(methods);
  }
}
