// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { claimSegments, routeAnswerers, type Claim } from "../../src/manifest/route-claims.ts";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { Gateway } from "../../src/manifest/types.ts";
import { Router } from "../../src/router.ts";
import { ACTOR_FINGERPRINT } from "../helpers/actor.ts";
import { clusterGateways, shippedGateway } from "../helpers/shipped-gateway.ts";
import { watchedStores } from "../helpers/watched-stores.ts";
import { notAllowed, wholeAnswer } from "../helpers/whole-answer.ts";

// The gateway's one 405 (ADR-0002, amended 2026-12-25; RFC 9110 §15.5.6): a
// path it serves, asked by a method it does not serve there, is answered with
// the methods it does. test/router.test.ts holds the Router's rule over claims
// of its own; this asks the gateways the cluster directories here declare.

const { callEnv, calls } = watchedStores(env);

/** What a gateway of that declaration answers `method` at `path`. */
function gatewayOf(declared: Gateway): (method: string, path: string) => Promise<Response> {
  const router = new Router(instantiate(declared));
  return (method, path) =>
    router.handle(new Request(`https://gateway.example${path}`, { method }), callEnv, createExecutionContext());
}

/** A path a claim answers, each of its parameters written "x". */
const pathOf = (claim: Claim): string =>
  `/${claimSegments(claim.pathname).map((s) => (s.kind === "literal" ? s.text : "x")).join("/")}`;

describe("a path the gateway serves, asked by a method it does not serve there", () => {
  const ask = gatewayOf(shippedGateway);

  it.each([
    ["/health", ["GET", "HEAD"]],
    ["/.well-known/interlace/index.json", ["GET", "HEAD"]],
    ["/.well-known/openid-configuration", ["GET", "HEAD"]],
    ["/.well-known/jwks.json", ["GET", "HEAD"]],
    ["/.well-known/webfinger", ["GET", "HEAD"]],
    ["/.well-known/nostr.json", ["GET", "HEAD"]],
    ["/oauth/token", ["POST"]],
    ["/interlace/ca-bundle", ["GET", "HEAD"]],
    ["/interlace/ca-bundle/7", ["GET", "HEAD"]],
    ["/.well-known/mcp-registry/v0.1/servers", ["GET", "HEAD"]],
    ["/.well-known/mcp-registry/v0.1/servers/a/b", ["GET", "HEAD"]],
    ["/v2", ["GET", "HEAD"]],
    ["/v2/", ["GET", "HEAD"]],
    ["/v2/_catalog", ["GET", "HEAD"]],
    ["/v2/a/b/tags/list", ["GET", "HEAD"]],
    ["/v2/a/b/manifests/latest", ["GET", "HEAD", "PUT"]],
    ["/v2/a/b/blobs/sha256:0", ["GET", "HEAD"]],
    ["/v2/a/b/blobs/uploads/", ["POST"]],
    ["/v2/a/b/blobs/uploads/u", ["PATCH", "PUT"]],
    // A receipt is over the bytes a page is sent with, and a HEAD's has none.
    [`/interlace/peers/${ACTOR_FINGERPRINT}`, ["GET"]],
  ])("at %s, is told it is served by %s", async (path, methods) => {
    calls.length = 0;
    expect(await wholeAnswer(await ask("DELETE", path))).toEqual(notAllowed(...methods));
    // What the declaration says of the path, and nothing of what is stored.
    expect(calls).toEqual([]);
  });

  it("is told so at /mcp too, under the header a browser's client reads the answer by", async () => {
    const { headers, ...answer } = notAllowed("POST");
    expect(await wholeAnswer(await ask("DELETE", "/mcp"))).toEqual({
      ...answer, headers: { ...headers, "access-control-allow-origin": "*" },
    });
  });

  // Every cluster directory's, by the claims its check reads, so a route or a
  // claim added to one is asked with no list to edit.
  it.each([...clusterGateways])("is told which by the gateway %s declares, at each path its routes name methods for", async (_path, declared) => {
    const asks = gatewayOf(declared);
    const claims = declared.routes.flatMap(routeAnswerers).flatMap((answerer) => answerer.claims);
    const named = claims.filter((claim) => claim.methods !== "any");
    expect(named.length).toBeGreaterThan(0);
    for (const path of new Set(named.map(pathOf))) {
      const methods = new Set(named.filter((claim) => pathOf(claim) === path).flatMap((claim) => [...claim.methods]));
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].filter((m) => !methods.has(m))) {
        const answer = await wholeAnswer(await asks(method, path));
        expect(answer, `${method} ${path}`).toEqual(notAllowed(...[...methods].sort()));
      }
    }
  });
});
