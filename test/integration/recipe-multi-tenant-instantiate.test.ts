/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// The multi-tenant recipe's declaration, run by the gateway's runtime. The
// recipe ships gateway/gateway.json, which `recipes:check` holds to what its
// cluster.toml renders, so this reads the recipe's own file, through the
// function the gateway reads its declaration with (ADR-0090).
//
// What this catches that the contract test doesn't:
//
// 1. The runtime's `instantiate()` accepts the recipe's tenantDispatch
//    payload without throwing. Past schema gaps (zod missing the
//    variant, runtime missing the dispatcher branch) would fail here.
// 2. The TenantDispatchRoute constructor consumes the parsed tenants
//    table without rejecting any row.
// 3. The route's `match()` semantics align with what the recipe
//    declares: alice's SNI host matches alice; bob's path prefix
//    matches bob; unknown host/path → no match.
//
// Per ADR-0030 §A2 + cloister-f289c8 epic. Tracking bead: cloister-c2bd47.

import { describe, expect, it } from "vitest";
import declaration from "../../recipes/multi-tenant-smoke/gateway/gateway.json";
import { TenantDispatchRoute, compileDispatchTable } from "../../src/routes/tenant-dispatch.js";
import { instantiate } from "../../src/manifest/runtime.js";
import { readGatewayDeclaration } from "../../src/manifest/declaration.js";
import { toolSchemas } from "../../src/generated/tool-schemas.js";
import type { TenantDispatchSpec } from "../../src/manifest/types.js";

const gateway = readGatewayDeclaration(declaration, toolSchemas);

function recipeSpec(): TenantDispatchSpec {
  const route = gateway.routes.find((candidate) => "tenantDispatch" in candidate.kind);
  expect(route).toBeDefined();
  return (route!.kind as { tenantDispatch: TenantDispatchSpec }).tenantDispatch;
}

describe("recipe → instantiate pipeline: multi-tenant-smoke (cloister-c2bd47)", () => {
  it("the recipe's declaration carries both declared tenants at /", () => {
    const spec = recipeSpec();
    expect(gateway.metadata.name).toBe("cloister-multi-tenant-smoke");
    expect(gateway.routes.find((r) => "tenantDispatch" in r.kind)?.path).toBe("/");
    expect(spec.tenants.length).toBe(2);

    // The recipe shape: alice via SNI, bob via path-prefix. Pin both.
    const alice = spec.tenants.find((t) => t.name === "alice")!;
    const bob = spec.tenants.find((t) => t.name === "bob")!;
    expect(alice.mode).toBe("sni");
    expect(alice.matchValue).toBe("alice.cluster.example");
    expect(alice.binding).toBe("T_ALICE");
    expect(bob.mode).toBe("path-prefix");
    expect(bob.matchValue).toBe("/t/bob");
    expect(bob.binding).toBe("T_BOB");
  });

  it("the parsed tenantDispatch payload survives instantiate() without throwing", () => {
    const routes = instantiate(gateway);
    expect(routes.length).toBe(gateway.routes.length);
    expect(routes.filter((r) => r instanceof TenantDispatchRoute).length).toBe(1);
  });

  it("compileDispatchTable accepts the recipe's tenants without operator-config rejections", () => {
    const spec = recipeSpec();
    // The compiler enforces: non-empty names, valid modes, no SNI
    // collision, non-empty bindings. The recipe shape is the
    // operator-facing canonical example — these properties MUST hold.
    expect(() => compileDispatchTable(spec)).not.toThrow();
  });

  it("alice's SNI host matches alice; bob's path-prefix matches bob; unknown does not match (round-trip semantics)", () => {
    const spec = recipeSpec();
    const route = new TenantDispatchRoute(spec);

    // alice: SNI host match
    expect(route.match(new Request("https://alice.cluster.example/foo"))).toBe(true);
    // bob: path-prefix match
    expect(route.match(new Request("https://router.example/t/bob/mcp"))).toBe(true);
    // bob: exact prefix (no trailing path) match
    expect(route.match(new Request("https://router.example/t/bob"))).toBe(true);
    // separator-aware: /t/bob-staging does NOT match /t/bob (boundary check)
    expect(route.match(new Request("https://router.example/t/bob-staging"))).toBe(false);
    // unknown host
    expect(route.match(new Request("https://dave.cluster.example/foo"))).toBe(false);
    // unknown path
    expect(route.match(new Request("https://router.example/t/dave"))).toBe(false);
  });
});
