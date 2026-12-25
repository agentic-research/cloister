// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instantiate } from "../../src/manifest/runtime.ts";
import { Router } from "../../src/router.ts";
import { notFound } from "../../src/routes/not-found.ts";
import type { Env } from "../../src/types.ts";
import { ACTOR_FINGERPRINT } from "../helpers/actor.ts";
import { clusterGateways, shippedGateway } from "../helpers/shipped-gateway.ts";
import { NOT_FOUND, wholeAnswer } from "../helpers/whole-answer.ts";

// The gateway's one 404 (ADR-0002, amended 2026-12-25; threat model §13.7.1):
// a request it has nothing for is answered as interlace-spec 0.1.0 §5.3
// writes the disclosure's refusal, whatever it lacks. What gen/test/
// emit-workerd-code.test.mjs adds is the same on the wire, where a tenant's
// gateway is another process.

const RECIPE = "../../recipes/multi-tenant-smoke/gateway/gateway.json";

/** A page the shipped gateway serves anyone, and the recipe's does not serve. */
const PAGE = "/.well-known/mcp-registry/v0.1/servers";

/** What a gateway of that declaration answers a GET of `url`, given `gatewayEnv`. */
function gatewayOf(declared: ReturnType<typeof clusterGateways.get>, gatewayEnv: Env) {
  if (declared === undefined) throw new Error("no such cluster directory");
  const router = new Router(instantiate(declared));
  return (request: Request): Promise<Response> => router.handle(request, gatewayEnv, createExecutionContext());
}

describe("notFound", () => {
  it("is the answer interlace-spec 0.1.0 §5.3 writes, by its vector", async () => {
    expect(await wholeAnswer(notFound())).toEqual(NOT_FOUND);
    expect(NOT_FOUND.content).toHaveLength(256);
  });
});

describe("a request the gateway has nothing for", () => {
  // A gateway outside dev mode with no authority refuses every disclosure
  // (ADR-0053 rule 5), and says why in its log alone.
  const refusing = Object.assign({}, env, { CLOISTER_MODE: "prod" }) as Env;
  const PEER = `/interlace/peers/${ACTOR_FINGERPRINT}`;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([...clusterGateways.keys()])("is answered 404 by the gateway %s declares, at a path no route of it claims", async (declared) => {
    const ask = gatewayOf(clusterGateways.get(declared), env);
    expect(await wholeAnswer(await ask(new Request("https://gateway.example/no/such/path")))).toEqual(NOT_FOUND);
  });

  it("is answered alike where no tenant is, where one's binding is not wired, and by a tenant's own gateway", async () => {
    // alice's gateway is this repository's, whole, behind the binding the
    // recipe's gateway reaches alice by; bob's binding is not wired.
    const alice = gatewayOf(shippedGateway, refusing);
    const asked: string[] = [];
    const T_ALICE = {
      fetch: (request: Request) => {
        asked.push(new URL(request.url).pathname);
        return alice(request);
      },
    };
    const ask = gatewayOf(clusterGateways.get(RECIPE), Object.assign({}, env, { T_ALICE }) as Env);

    expect((await ask(new Request(`https://alice.cluster.example${PAGE}`))).status).toBe(200);
    for (const url of [
      `https://nobody.cluster.example${PEER}`,
      `https://gateway.example/t/nobody${PEER}`,
      `https://gateway.example/t/bob${PEER}`,
      `https://alice.cluster.example${PEER}`,
      "https://alice.cluster.example/no/such/path",
    ]) {
      expect(await wholeAnswer(await ask(new Request(url))), url).toEqual(NOT_FOUND);
    }
    // The last two answers are alice's gateway's.
    expect(asked).toEqual([PAGE, PEER, "/no/such/path"]);
  });
});
