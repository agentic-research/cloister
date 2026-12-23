/**
 * Edge router — protocol-agnostic dispatch over an ordered table of EdgeRoutes.
 *
 * Routes are tried in declaration order; the first whose `match(request)` returns
 * true handles the request. No match → 404. Routes never see one another and
 * never call back into the Router; they return a Response.
 *
 * The Router does not know about MCP, SSE, or any application protocol. It only
 * delivers bytes to the matching route.
 */

import type { Env } from "./types.ts";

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
    return new Response("not found", { status: 404 });
  }
}
