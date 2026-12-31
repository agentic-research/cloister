/**
 * Edge router — protocol-agnostic dispatch over an ordered table of EdgeRoutes.
 *
 * A request for a host the declaration gives a tenant is that tenant's, at every
 * path, and no other route sees it. Any other is the gateway's own, and one for
 * a host that is none of the gateway's names is answered before any route sees
 * it, with the gateway's one 404 (`unnamedHost`; ADR-0002, amended 2026-12-26).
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
import type { Claim, PathClaim } from "./manifest/route-claims.ts";
import { logEvent } from "./obs/log.ts";
import { unnamedHost } from "./routes/gateway-names.ts";
import { methodNotAllowed } from "./routes/method-not-allowed.ts";
import { notFound } from "./routes/not-found.ts";
import { parsedUrl } from "./wire/url.ts";

/**
 * What a route is handed of the request's execution context: a way to keep
 * work it starts running after it answers, or though its client leaves, since
 * the runtime may cancel what a request started once it is answered, and does
 * once its client has gone (`ExecutionContext.waitUntil`).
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

/** The pathnames a claim answers: its URLPattern pattern, compiled. */
const pathnames = (claim: PathClaim): URLPattern => new URLPattern({ pathname: claim.pathname });

/**
 * A route's `match`, built from its claims: whether one of them answers the
 * request. Each claim's pattern is compiled here, once. A route with a claim
 * that names a host, a tenantDispatch, matches by its own table instead.
 */
export function claimMatcher(claims: readonly PathClaim[]): (request: Request) => boolean {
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
  /**
   * The route each host a claim names is given to, whole (`HostClaim`). It has
   * one: the declaration's check refuses a second route that names the host.
   */
  private readonly tenants: ReadonlyMap<string, EdgeRoute>;
  /** By which methods the routes answer a request's path, read for one that none of them takes. */
  private readonly methodsAt: (request: Request) => string[];

  constructor(routes: readonly EdgeRoute[]) {
    this.routes = routes;
    this.tenants = new Map(routes.flatMap((route) =>
      route.claims.flatMap(({ host }) => (host === undefined ? [] : [[host, route] as const]))));
    this.methodsAt = claimedMethods(routes.flatMap((route) => route.claims));
  }

  async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const afterAnswer: AfterAnswer = { waitUntil: (promise) => ctx.waitUntil(promise) };
    const host = parsedUrl(request.url)?.hostname;
    const tenant = host === undefined ? undefined : this.tenants.get(host);
    if (tenant !== undefined) return tenant.handle(request, env, afterAnswer);
    const unnamed = unnamedHost(host, env);
    if (unnamed !== undefined) {
      logEvent("warn", { target: "router", op: "name", outcome: "refused", ...unnamed });
      return notFound();
    }
    for (const route of this.routes) {
      if (route.match(request)) return route.handle(request, env, afterAnswer);
    }
    const methods = this.methodsAt(request);
    return methods.length === 0 ? notFound() : methodNotAllowed(methods);
  }
}
