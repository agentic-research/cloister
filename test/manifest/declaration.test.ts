// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The function the gateway reads its declaration with when it starts
// (src/manifest/declaration.ts, ADR-0090 §3). `cloister cluster generate` runs
// it before it writes gateway/gateway.json (cli/test/cluster/emit-gateway.test.mjs
// covers that path); these cases are what it refuses in a file nothing
// generated, and how it gives the gateway's own tools their schemas.

import { describe, expect, it } from "vitest";
import { parseGatewayDeclaration, readGatewayDeclaration } from "../../src/manifest/declaration.js";

const IDENTITY = { metadata: { name: "gw", version: "0.0.0" }, actor: {}, policy: {} };

const REGISTERED = {
  demo_tool: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
};

/** A declaration whose /mcp route has one durableObject backend with one tool. */
function withTool(name: string, inputSchemaJson: string): unknown {
  return {
    ...IDENTITY,
    routes: [{
      path: "/mcp",
      kind: {
        mcp: {
          backends: [{
            name: "demo",
            handlesPrefix: "demo_",
            kind: { durableObject: { binding: "DEMO", keyArg: "repo", tools: [{ name, description: "", inputSchemaJson }] } },
          }],
        },
      },
    }],
  };
}

function toolOf(json: unknown) {
  const route = readGatewayDeclaration(json, REGISTERED).routes[0];
  if (!("mcp" in route.kind)) throw new Error("expected the /mcp route");
  const kind = route.kind.mcp.backends[0].kind;
  if (!("durableObject" in kind)) throw new Error("expected a durableObject backend");
  return kind.durableObject.tools[0];
}

describe("parseGatewayDeclaration", () => {
  it("refuses a value that is not a Cloister.Gateway, naming where", () => {
    expect(() => parseGatewayDeclaration({ ...IDENTITY, routes: [{ path: 7, kind: { health: null } }] }))
      .toThrow(/is not a Cloister\.Gateway \(manifest\/cloister\.capnp\) at routes\.0\.path: /);
  });

  it("refuses a key the schema does not define", () => {
    expect(() => parseGatewayDeclaration({ ...IDENTITY, routes: [], rutes: [] }))
      .toThrow(/is not a Cloister\.Gateway[\s\S]*rutes/);
  });

  it("refuses a backend of the kind the schema keeps only for its ordinal (httpForward, ADR-0015)", () => {
    const declaration = {
      ...IDENTITY,
      routes: [{
        path: "/mcp",
        kind: { mcp: { backends: [{ name: "old", handlesPrefix: "old_", kind: { httpForward: { urlBinding: "OLD_URL" } } }] } },
      }],
    };
    expect(() => parseGatewayDeclaration(declaration))
      .toThrow(/backend "old" is an httpForward backend, the kind ADR-0015 renamed mcpProxy; declare it as mcpProxy/);
  });

  it("refuses a value for upstreamHost, which the schema keeps only for its ordinal (ADR-0075 §18), and leaves it out", () => {
    const proxy = (spec: Record<string, string>) => ({
      ...IDENTITY,
      routes: [{ path: "/identity", kind: { serviceBindingProxy: { binding: "NOTME", stripPrefix: "/identity", ...spec } } }],
    });
    expect(() => parseGatewayDeclaration(proxy({ upstreamHost: "notme-bot" })))
      .toThrow(/route "\/identity" sets upstreamHost, which is retired: nothing read it\. A request through the binding names the authority the gateway's host dials\. Remove upstreamHost \(ADR-0075 §18\)/);
    const unset: Record<string, string>[] = [{}, { upstreamHost: "" }];
    for (const spec of unset) {
      expect(parseGatewayDeclaration(proxy(spec)).routes[0].kind)
        .toEqual({ serviceBindingProxy: { binding: "NOTME", stripPrefix: "/identity" } });
    }
  });

  it("gives a field the file leaves out the schema's default", () => {
    const gateway = parseGatewayDeclaration({ ...IDENTITY, routes: [{ path: "/health", kind: { health: null } }] });
    expect(gateway.actor.fingerprint).toBe("");
    expect(gateway.policy.requireInterlock).toBe(false);
    expect(gateway.vaultProxyServices).toEqual([]);
  });
});

describe("readGatewayDeclaration", () => {
  it("gives a tool the code registers, and that declares no schema, the code's", () => {
    expect(toolOf(withTool("demo_tool", ""))).toMatchObject({ inputSchemaJson: JSON.stringify(REGISTERED.demo_tool) });
  });

  it("keeps a declared schema that is the code's with its keys in another order", () => {
    const reordered = JSON.stringify({ required: ["repo"], properties: { repo: { type: "string" } }, type: "object" });
    expect(toolOf(withTool("demo_tool", reordered)).inputSchemaJson).toBe(reordered);
  });

  it("refuses a declared schema other than the code's, showing both (cloister-7ca96c)", () => {
    expect(() => toolOf(withTool("demo_tool", '{"type":"object"}')))
      .toThrow(/tool "demo_tool" declares an input schema that differs[\s\S]*declared \{"type":"object"\}, registered \{"properties"/);
  });

  it("refuses a declared schema that is not JSON", () => {
    expect(() => toolOf(withTool("demo_tool", "{not json"))).toThrow(/tool "demo_tool" has an inputSchemaJson that is not JSON/);
    expect(() => toolOf(withTool("demo_other", "{not json"))).toThrow(/tool "demo_other" has an inputSchemaJson that is not JSON/);
  });

  it("keeps the schema a tool the code does not register declares, and refuses one that declares none", () => {
    expect(toolOf(withTool("demo_other", '{"type":"object"}')).inputSchemaJson).toBe('{"type":"object"}');
    expect(() => toolOf(withTool("demo_other", ""))).toThrow(/tool "demo_other" has no input schema/);
  });

  it("runs the checks every declaration passes", () => {
    const twice = { ...IDENTITY, routes: [{ path: "/health", kind: { health: null } }, { path: "/health", kind: { health: null } }] };
    expect(() => readGatewayDeclaration(twice, REGISTERED)).toThrow(/duplicate route path "\/health"/);
  });
});
