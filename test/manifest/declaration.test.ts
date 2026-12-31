// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The function the gateway reads its declaration with when it starts
// (src/manifest/declaration.ts, ADR-0090 §3). `cloister cluster generate` runs
// it before it writes gateway/gateway.json (cli/test/cluster/emit-gateway.test.mjs
// covers that path); these cases are what it refuses in a file nothing
// generated, and how it gives the gateway's own tools their schemas.

import { describe, expect, it } from "vitest";
import { ProtocolModeSchema } from "../../src/generated/cloister.zod.ts";
import { parseGatewayDeclaration, readGatewayDeclaration } from "../../src/manifest/declaration.ts";
import type { HttpForwardBackend } from "../../src/manifest/types.ts";
import { ACTOR_FINGERPRINT } from "../helpers/actor.ts";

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

  it("refuses a kind no cluster declares, of a route, of a backend and of a vault service's injection, naming where", () => {
    const backend = { name: "old", handlesPrefix: "old_", kind: { httpForward: { urlBinding: "OLD_URL" } } };
    const service = { name: "svc", upstreamBaseUrl: "https://api.example", injection: { passthrough: null } };
    const cases: [string, unknown][] = [
      ["routes.0.kind", { ...IDENTITY, routes: [{ path: "/x", kind: { unheardOf: null } }] }],
      ["routes.0.kind.mcp.backends.0.kind", { ...IDENTITY, routes: [{ path: "/mcp", kind: { mcp: { backends: [backend] } } }] }],
      ["vaultProxyServices.0.injection", { ...IDENTITY, routes: [], vaultProxyServices: [service] }],
    ];
    for (const [at, declaration] of cases) {
      expect(() => parseGatewayDeclaration(declaration))
        .toThrow(new TypeError(`manifest: the gateway's declaration is not a Cloister.Gateway (manifest/cloister.capnp) at ${at}: Invalid input`));
    }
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

  describe("an mcpProxy backend's protocol mode (ADR-0015, amended 2026-12-23)", () => {
    /** A declaration whose /mcp route has one mcpProxy backend, `lsp`, with `spec` added to its payload. */
    const proxied = (spec: Record<string, string>) => ({
      ...IDENTITY,
      routes: [{
        path: "/mcp",
        kind: { mcp: { backends: [{ name: "lsp", handlesPrefix: "lsp_", kind: { mcpProxy: { urlBinding: "LLO_MCP_URL", ...spec } } }] } },
      }],
    });
    const modeOf = (spec: Record<string, string>) => {
      const kind = parseGatewayDeclaration(proxied(spec)).routes[0].kind;
      if (!("mcp" in kind)) throw new Error("the route is not the /mcp route");
      const backend = kind.mcp.backends[0].kind;
      if (!("mcpProxy" in backend)) throw new Error("the backend is not an mcpProxy backend");
      return backend.mcpProxy;
    };
    const refusal = (json: unknown): string => {
      try {
        parseGatewayDeclaration(json);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("the declaration was read");
    };

    it("is the one a declaration names, and current where it names none", () => {
      expect(modeOf({}).protocolMode).toBe("current");
      for (const mode of ProtocolModeSchema.options) expect(modeOf({ protocolMode: mode }).protocolMode).toBe(mode);
    });

    it("refuses a mode the schema does not hold, the empty text among them, with the schema's refusal", () => {
      for (const mode of ["", "nxt", "Next"]) {
        expect(refusal(proxied({ protocolMode: mode }))).toBe(
          "manifest: the gateway's declaration is not a Cloister.Gateway (manifest/cloister.capnp) at " +
            `routes.0.kind.mcp.backends.0.kind.mcpProxy.protocolMode: ${ProtocolModeSchema.safeParse(mode).error?.issues[0].message}`,
        );
      }
    });

    it("refuses a value for protocolModeRetired, which the schema keeps only for its ordinal, and leaves it out", () => {
      expect(refusal(proxied({ protocolModeRetired: "next" }))).toBe(
        'manifest: backend "lsp" sets protocolModeRetired, which is retired: the backend\'s mode is protocolMode, ' +
          'one of "current", "next" and "auto" (ADR-0015, amended 2026-12-23). Remove protocolModeRetired',
      );
      const unset: Record<string, string>[] = [{}, { protocolModeRetired: "" }];
      for (const spec of unset) expect(Object.hasOwn(modeOf(spec), "protocolModeRetired")).toBe(false);
    });
  });

  describe("how an mcpProxy backend's upstream is reached (ADR-0092)", () => {
    /** The backend `tickets`, as the gateway reads one whose payload is `given`. */
    const read = (given: Record<string, string>): HttpForwardBackend => {
      const backend = { name: "tickets", handlesPrefix: "tickets_", kind: { mcpProxy: given } };
      const [{ kind }] = parseGatewayDeclaration({ ...IDENTITY, routes: [{ path: "/mcp", kind: { mcp: { backends: [backend] } } }] }).routes;
      if (!("mcp" in kind) || !("mcpProxy" in kind.mcp.backends[0].kind)) throw new Error("the backend is not an mcpProxy backend");
      return kind.mcp.backends[0].kind.mcpProxy;
    };
    /** The members of `spec` that say so. */
    const ways = (spec: HttpForwardBackend) =>
      Object.fromEntries(Object.entries(spec).filter(([member]) => ["serviceBinding", "urlBinding", "vaultService"].includes(member)));

    it("is by the bindings it names, or by the vault service, and the other way is left out", () => {
      expect(ways(read({ serviceBinding: "TICKETS_MCP" }))).toEqual({ serviceBinding: "TICKETS_MCP", urlBinding: "" });
      expect(ways(read({ urlBinding: "TICKETS_URL", vaultService: "" }))).toEqual({ serviceBinding: "", urlBinding: "TICKETS_URL" });
      expect(ways(read({}))).toEqual({ serviceBinding: "", urlBinding: "" });
      expect(ways(read({ vaultService: "tickets" }))).toEqual({ vaultService: "tickets" });
      expect(ways(read({ serviceBinding: "", urlBinding: "", vaultService: "tickets" }))).toEqual({ vaultService: "tickets" });
    });

    it("is one way: a binding beside a vault service is refused, since nothing would read it", () => {
      for (const [given, both, unread] of [
        [{ serviceBinding: "TICKETS_MCP" }, "serviceBinding", "the binding"],
        [{ urlBinding: "TICKETS_URL" }, "urlBinding", "the binding"],
        [{ serviceBinding: "TICKETS_MCP", urlBinding: "TICKETS_URL" }, "serviceBinding and urlBinding", "the bindings"],
      ] as const) {
        expect(() => read({ ...given, vaultService: "tickets" })).toThrow(new TypeError(
          `manifest: backend "tickets" gives vaultService and ${both}: the vault makes its requests, at the URL the service "tickets" ` +
            `declares, so nothing would read ${unread}. Give vaultService alone, or leave it out (ADR-0092)`,
        ));
      }
    });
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
    expect(() => readGatewayDeclaration(twice, REGISTERED)).toThrow(
      new TypeError('manifest: route 2 (health at "/health") can answer no GET or HEAD request to /health: route 1 (health at "/health") answers each one first'),
    );
  });

  // The gateway publishes its actor's key as an Ed25519 key, under the
  // fingerprint that names it (ADR-0007, amended 2026-12-24), so a
  // declaration that says otherwise is refused when the gateway reads it.
  it("refuses an actor the gateway cannot publish", () => {
    const acting = (actor: Record<string, unknown>) =>
      () => readGatewayDeclaration({ ...IDENTITY, actor, routes: [{ path: "/health", kind: { health: null } }] }, REGISTERED);
    for (const algorithm of ["ml-dsa-44", "Ed25519", ""]) {
      expect(acting({ algorithm })).toThrow(new TypeError(
        `manifest: actor.algorithm is "${algorithm}", but the gateway publishes the actor's key as an Ed25519 key, ` +
          'so the one it takes is "ed25519"',
      ));
    }
    for (const fingerprint of ["sha256:abc123", ACTOR_FINGERPRINT.slice("sha256:".length), ACTOR_FINGERPRINT.toUpperCase(), `${ACTOR_FINGERPRINT}\n`]) {
      expect(acting({ fingerprint })).toThrow(new TypeError(
        `manifest: actor.fingerprint is ${JSON.stringify(fingerprint)}, which is no fingerprint: ` +
          'write "sha256:" and 64 lowercase hex digits, or leave it out',
      ));
    }
    expect(acting({ fingerprint: ACTOR_FINGERPRINT, algorithm: "ed25519" })().actor.fingerprint).toBe(ACTOR_FINGERPRINT);
    expect(acting({})().actor).toEqual({
      fingerprint: "", algorithm: "ed25519", pubkeyBinding: "", attestationRepo: "", tunnelEndpoint: "",
    });
  });

  // The lease check applies the declared policy (ADR-0007, amended
  // 2026-12-23), so a value it cannot apply is refused when the gateway
  // reads its declaration, not published and left unapplied.
  it("refuses a policy the lease check cannot apply", () => {
    const policed = (policy: Record<string, unknown>) =>
      () => readGatewayDeclaration({ ...IDENTITY, policy, routes: [{ path: "/health", kind: { health: null } }] }, REGISTERED);
    expect(policed({ minAlgorithm: "ml-dsa-44" })).toThrow(new TypeError(
      'manifest: policy.minAlgorithm is "ml-dsa-44", but the lease check verifies Ed25519 certificates alone, ' +
        'so the minimum it applies is "ed25519"',
    ));
    expect(policed({ requireInterlock: true })).toThrow(new TypeError(
      "manifest: policy.requireInterlock is true, but the lease envelope carries no interlock peer-ref " +
        "(interlace-spec 0.1.0 §3.1), so the lease check cannot require one",
    ));
    expect(readGatewayDeclaration({ ...IDENTITY, routes: [] }, REGISTERED).policy).toEqual({
      maxCertLifetimeSeconds: 300, requireInterlock: false, minAlgorithm: "ed25519",
    });
  });
});
