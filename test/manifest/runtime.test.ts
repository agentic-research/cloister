/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, it, expect } from "vitest";
import { instantiate } from "../../src/manifest/runtime.ts";
import type { AttestedTool, Backend, Gateway, HttpForwardBackend } from "../../src/manifest/types.ts";
import { declared, type Part } from "../helpers/declared.ts";

// ── Helpers ────────────────────────────────────────────────────────────────

const mkTool = (name: string) => ({
  name,
  description: `${name} (test)`,
  inputSchemaJson: '{"type":"object"}',
});

/** A gateway whose one route is `/mcp`, with these backends. */
const mcpRoute = (...backends: Part<Backend>[]): Gateway => declared({
  routes: [{ path: "/mcp", kind: { mcp: { backends } } }],
});

/** An `mcpProxy` backend: a static one with no tools, but for what `spec` says. */
const proxy = (name: string, handlesPrefix: string, spec: Part<HttpForwardBackend>): Part<Backend> => ({
  name,
  handlesPrefix,
  kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [], ...spec } },
});

// ── Validation ─────────────────────────────────────────────────────────────

describe("manifest runtime: validation", () => {
  it("rejects a route the routes before it answer in full", () => {
    const m = declared({
      routes: [
        { path: "/health", kind: { health: null } },
        { path: "/health", kind: { health: null } },
      ],
    });
    expect(() => instantiate(m)).toThrow(
      new TypeError('manifest: route 2 (health at "/health") can answer no GET or HEAD request to /health: route 1 (health at "/health") answers each one first'),
    );
  });

  // A call reaches the backend that lists its name, so the check refuses two
  // backends that can list one name, read from their declarations, and
  // compares nothing else of their prefixes (ADR-0006, amended 2026-12-23).
  it("accepts two static backends that share a prefix: each serves the tools it declares", () => {
    const m = mcpRoute(
      proxy("a", "x_", { tools: [mkTool("x_one")] }),
      proxy("b", "x_", { tools: [mkTool("x_two")] }),
    );
    expect(() => instantiate(m)).not.toThrow();
  });

  // cloister-2d987e: the P3 resolver can emit multiple dynamicTools
  // backends from ONE input's server.json that all share an
  // `advertisedPrefix` (e.g. mache's navigation/callgraph/lsp/lifecycle/
  // linter/mutate groups all advertise under "mache_"), each with the
  // stripPrefix it derives. Each lists the tools it claims, under its
  // stripPrefix, so their names are disjoint.
  it("allows multiple claims-backed backends to share a prefix (multi-group same-prefix server.json)", () => {
    const m = mcpRoute(
      proxy("navigation", "mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["get_overview", "list_directory"] }),
      proxy("callgraph", "mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers", "find_callees"] }),
    );
    expect(() => instantiate(m)).not.toThrow();
  });

  // The root declaration's shape: mache's callgraph group lists its
  // find_callers as mache_find_callers, and LLO's query group lists its own as
  // it is, so the two are two names.
  it("accepts two backends that claim one upstream name and list it under different names", () => {
    const m = mcpRoute(
      proxy("callgraph", "mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers"] }),
      proxy("query", "", { dynamicTools: true, claims: ["find_callers", "read_content"] }),
    );
    expect(() => instantiate(m)).not.toThrow();
  });

  it("refuses a claims-backed backend and a claims-less one that can both list a name", () => {
    const m = mcpRoute(
      proxy("a", "mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers"] }),
      proxy("b", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
    );
    expect(() => instantiate(m)).toThrow(new TypeError('manifest: backends "a" and "b" can both list the tool "mache_find_callers"'));
  });

  it("refuses two claims-less backends that list under one prefix, or one inside the other's", () => {
    const shared = mcpRoute(
      proxy("a", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
      proxy("b", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
    );
    expect(() => instantiate(shared)).toThrow(new TypeError('manifest: backends "a" and "b" can both list a tool whose name starts with "mache_"'));
    const nested = mcpRoute(
      proxy("a", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
      proxy("b", "mache_lsp_", { dynamicTools: true, stripPrefix: "mache_" }),
    );
    expect(() => instantiate(nested)).toThrow(new TypeError('manifest: backends "a" and "b" can both list a tool whose name starts with "mache_lsp_"'));
  });

  it("refuses a name one backend declares or claims under the prefix another lists every tool beneath", () => {
    const declared = mcpRoute(
      proxy("a", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
      proxy("b", "mache_", { tools: [mkTool("mache_other")] }),
    );
    expect(() => instantiate(declared)).toThrow(new TypeError('manifest: backends "a" and "b" can both list the tool "mache_other"'));
    const claimed = mcpRoute(
      proxy("a", "mache_", { dynamicTools: true, stripPrefix: "mache_" }),
      proxy("b", "", { dynamicTools: true, claims: ["mache_x"] }),
    );
    expect(() => instantiate(claimed)).toThrow(new TypeError('manifest: backends "a" and "b" can both list the tool "mache_x"'));
  });

  it("refuses one tool declared by two backends, whatever their prefixes", () => {
    const m = mcpRoute(
      proxy("a", "", { tools: [mkTool("x_dup")] }),
      proxy("b", "x_", { tools: [mkTool("x_dup")] }),
    );
    expect(() => instantiate(m)).toThrow(new TypeError('manifest: backends "a" and "b" can both list the tool "x_dup"'));
  });

  // The tools a route attests the calls of (ADR-0012, amended 2026-12-27) are
  // ones a call of the route reaches, over a backend of each way there is to
  // list names: it declares them, claims them of its upstream, or lists
  // whatever its upstream has.
  describe("the tools a route attests", () => {
    const attesting = (...attests: AttestedTool[]): Gateway => declared({
      routes: [{ path: "/mcp", kind: { mcp: { attests, backends: [
        proxy("beads", "bead_", { tools: [mkTool("bead_create"), mkTool("bead_close")] }),
        proxy("callgraph", "mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers"] }),
        proxy("rosary", "rsry_", { dynamicTools: true }),
      ] } } }],
    });
    const refusal = (...attests: AttestedTool[]): string => {
      try {
        instantiate(attesting(...attests));
      } catch (error) {
        if (error instanceof TypeError) return error.message;
        throw error;
      }
      return "none";
    };

    it("are any a backend of the route can list, and a bead's id is named by any JSON Pointer, or by none", () => {
      expect(refusal()).toBe("none");
      expect(refusal(
        { tool: "bead_close", beadId: "/id" },
        { tool: "mache_find_callers", beadId: "" },
        { tool: "rsry_bead_create", beadId: "/beads/0/id" },
        { tool: "rsry_whatever_it_lists", beadId: "/a~1b" },
      )).toBe("none");
    });

    it("are none a backend cannot list, which would attest nothing: a name misspelt, an upstream's own for one listed under a prefix", () => {
      for (const tool of ["bead_closed", "bead_", "Bead_close", "find_callers", "mache_find_callees", "a_rsry_tool", "rsry", ""]) {
        expect(refusal({ tool: "bead_close", beadId: "" }, { tool, beadId: "" }), tool)
          .toBe(`manifest: the /mcp route's attests names the tool ${JSON.stringify(tool)}, which no backend of the route can list`);
      }
    });

    it("are not bead_create, whose attestation the gateway writes with the bead", () => {
      expect(refusal({ tool: "bead_create", beadId: "/id" }))
        .toBe('manifest: the /mcp route\'s attests names "bead_create", which the gateway attests with the bead it writes (ADR-0012): leave it out');
    });

    it("are each named once, whatever each says of the bead", () => {
      for (const beadId of ["/id", ""]) {
        expect(refusal({ tool: "bead_close", beadId: "/id" }, { tool: "rsry_x", beadId: "" }, { tool: "bead_close", beadId }))
          .toBe('manifest: the /mcp route\'s attests names the tool "bead_close" twice');
      }
    });

    it("name a bead's id by a JSON Pointer and by nothing else", () => {
      const said = (beadId: string) => refusal({ tool: "bead_close", beadId });
      const refused = (beadId: string, problem: string) =>
        `manifest: the /mcp route's attests gives "bead_close" the beadId ${JSON.stringify(beadId)}, which is no JSON Pointer (RFC 6901): ${problem}`;
      expect(said("id")).toBe(refused("id", 'it does not begin with "/"'));
      expect(said("/a~2")).toBe(refused("/a~2", 'a "~" in it is followed by neither "0" nor "1"'));
    });
  });

  it("refuses a tool declared twice in one backend", () => {
    const m = mcpRoute(proxy("a", "", { tools: [mkTool("dup"), mkTool("dup")] }));
    expect(() => instantiate(m)).toThrow(new TypeError('manifest: backend "a" declares the tool "dup" twice'));
  });

  it("refuses a claim the backend would list outside its prefix", () => {
    // With no stripPrefix, find_callers is listed as it is, not as mache_find_callers.
    const m = mcpRoute(proxy("a", "mache_", { dynamicTools: true, claims: ["find_callers"] }));
    expect(() => instantiate(m)).toThrow(new TypeError(
      'manifest: backend "a" claims "find_callers", which it would list as "find_callers", outside its prefix "mache_"',
    ));
  });

  it("refuses a claim with an empty name", () => {
    const m = mcpRoute(proxy("a", "", { dynamicTools: true, claims: ["status", ""] }));
    expect(() => instantiate(m)).toThrow(new TypeError('manifest: backend "a" claims a tool with an empty name, which no upstream lists'));
  });

  it("refuses claims on a backend that does not list its upstream's tools", () => {
    const m = mcpRoute(proxy("a", "lsp_", { tools: [mkTool("lsp_hover")], claims: ["lsp_defs"] }));
    expect(() => instantiate(m)).toThrow(new TypeError(
      'manifest: backend "a" claims upstream tools, but does not list its upstream\'s tools (dynamicTools is false): it lists and serves the tools it declares',
    ));
  });

  it("refuses a claims-less backend whose prefix and stripPrefix begin no name together", () => {
    const m = mcpRoute(proxy("a", "mache_", { dynamicTools: true, stripPrefix: "lsp_" }));
    expect(() => instantiate(m)).toThrow(new TypeError(
      'manifest: backend "a" can list none of its upstream\'s tools: it lists each under its stripPrefix "lsp_", and no such name starts with its prefix "mache_"',
    ));
  });

  // A backend serves the tools it declares, and an mcpProxy whose dynamicTools
  // is true its upstream's as well, so one that declares none and lists none
  // of its upstream's is a route no call reaches (ADR-0002, amended
  // 2026-12-23).
  it.each<[string, Part<Backend["kind"]>]>([
    ["durableObject", { durableObject: { binding: "BEAD_STORE", keyArg: "repo", tools: [] } }],
    ["mcpProxy", { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [] } }],
    ["serviceBinding", { serviceBinding: { binding: "NOTME", tools: [] } }],
    ["udsForward", { udsForward: { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL", socketPath: "/tmp/ignored.sock", tools: [] } }],
    ["leylineNet", { leylineNet: { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL", upstreamId: "rosary", tools: [] } }],
  ])("refuses a %s backend that can list no tool", (_name, kind) => {
    const m = mcpRoute({ name: "a", handlesPrefix: "a_", kind });
    expect(() => instantiate(m)).toThrow(new TypeError(
      'manifest: backend "a" can list no tool: it declares none, and serves only the tools it declares',
    ));
  });

  // A backend that reaches its peer by a name its declaration gives has one
  // for each deployment path (`boundUpstream`), and with neither each call of
  // its tools would be refused as it is made (ADR-0005, amended 2026-12-27).
  // An mcpProxy may have the vault make its requests instead (ADR-0092).
  it.each<[string, string, [string, string], string, (names: Record<string, string>) => Part<Backend["kind"]>]>([
    ["mcpProxy", "upstream", ["serviceBinding", "urlBinding"], ", nor vaultService, the vault service that makes its requests (ADR-0092)",
      (names) => ({ mcpProxy: { protocolMode: "current", urlBinding: "", tools: [mkTool("a_one")], ...names } })],
    ["udsForward", "companion", ["companionBinding", "companionUrlBinding"], "",
      (names) => ({ udsForward: { socketPath: "/run/a.sock", tools: [mkTool("a_one")], companionBinding: "", companionUrlBinding: "", ...names } })],
    ["leylineNet", "companion", ["companionBinding", "companionUrlBinding"], "",
      (names) => ({ leylineNet: { upstreamId: "a", tools: [mkTool("a_one")], companionBinding: "", companionUrlBinding: "", ...names } })],
  ])("refuses a %s backend that gives no name its %s is reached by, and takes one that gives either", (_name, peer, fields, nor, kind) => {
    const declaring = (names: Record<string, string>) => () => instantiate(mcpRoute({ name: "a", handlesPrefix: "a_", kind: kind(names) }));
    const [onWorkerd, onCloudflare] = fields;
    for (const none of [{}, { [onWorkerd]: "" }]) {
      expect(declaring(none)).toThrow(new TypeError(
        `manifest: backend "a" does not say how its ${peer} is reached: it gives neither ${onWorkerd}, ` +
        `the service binding workerd reaches it through, nor ${onCloudflare}, the variable that holds its URL on Cloudflare${nor}`,
      ));
    }
    for (const field of fields) expect(declaring({ [field]: "PEER" }), field).not.toThrow();
  });

  // ADR-0092: the vault makes such a backend's requests, so the service it
  // names is there, and has the credential the vault makes them with.
  describe("an mcpProxy backend that names a vault service", () => {
    const service = (name: string, credentialBinding = "A_TOKEN") =>
      ({ name, upstreamBaseUrl: "https://a.example/mcp", injection: { authorizationBearer: null }, credentialBinding });
    const declaring = (vaultService: string, vaultProxyServices: Array<ReturnType<typeof service>>) => () => instantiate(declared({
      vaultProxyServices,
      routes: [{ path: "/mcp", kind: { mcp: { backends: [{ name: "a", handlesPrefix: "a_", kind: { mcpProxy: { vaultService, tools: [mkTool("a_one")] } } }] } } }],
    }));

    it("needs the gateway to declare the service, and no route of the vault's", () => {
      expect(declaring("tickets", [service("tickets")])).not.toThrow();
      const undeclared = 'manifest: backend "a" names the vault service "tickets", which the gateway does not declare: its vaultProxyServices are';
      expect(declaring("tickets", [])).toThrow(new TypeError(`${undeclared} none (ADR-0092)`));
      expect(declaring("tickets", [service("ticket"), service("tickets.v2")])).toThrow(new TypeError(`${undeclared} "ticket", "tickets.v2" (ADR-0092)`));
    });

    it("needs the service to name its credential's binding, whoever else the service has one stored for", () => {
      expect(declaring("tickets", [service("tickets", ""), service("other")])).toThrow(new TypeError(
        'manifest: backend "a" names the vault service "tickets", which names no credentialBinding, so the vault has no credential to make ' +
          "its requests with: name the binding of the secret its server asks for (ADR-0092)",
      ));
      expect(declaring("other", [service("tickets", ""), service("other")])).not.toThrow();
    });
  });

  it("refuses a second vault route, so a gateway has one vault, whoever asks it", () => {
    const vaults = (...names: string[]) => () => instantiate(declared({
      routes: names.map((bundleIdName) => ({ path: "/vault/proxy", kind: { vaultProxy: { bundleIdName } } })),
    }));
    expect(vaults("one")).not.toThrow();
    expect(vaults("one", "two")).toThrow(new TypeError(
      'manifest: route 2 (vaultProxy at "/vault/proxy") can answer no request to /vault/proxy/*: route 1 (vaultProxy at "/vault/proxy") answers each one first',
    ));
  });

  it("rejects tool name not matching backend prefix (when prefix is non-empty)", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "a", handlesPrefix: "lsp_", kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [mkTool("oops_one")] } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).toThrow(/does not start with backend prefix/);
  });

  it("allows empty handlesPrefix with arbitrary tool names (exact-match mode)", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "lifecycle", handlesPrefix: "", kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [
            mkTool("reparse"), mkTool("status"),
          ] } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).not.toThrow();
  });

  it("rejects health route with wrong path", () => {
    const m = declared({
      routes: [{ path: "/wrong", kind: { health: null } }],
    });
    expect(() => instantiate(m)).toThrow(/health route must have path/);
  });

  it("rejects mcp route with wrong path", () => {
    const m = declared({
      routes: [
        { path: "/wrong", kind: { mcp: { backends: [] } } },
      ],
    });
    expect(() => instantiate(m)).toThrow(/mcp route must have path/);
  });

  it("rejects unsupported serviceBindingProxy bindings", () => {
    const m = declared({
      routes: [
        { path: "/identity", kind: { serviceBindingProxy: {
          binding: "OTHER", stripPrefix: "/identity",
        }}},
      ],
    });
    expect(() => instantiate(m)).toThrow(/binding "NOTME"/);
  });
});

// ── Instantiation ──────────────────────────────────────────────────────────

describe("manifest runtime: instantiation", () => {
  it("returns one EdgeRoute per route entry", () => {
    const m = declared({
      routes: [
        { path: "/health", kind: { health: null } },
        { path: "/identity", kind: { serviceBindingProxy: {
          binding: "NOTME", stripPrefix: "/identity",
        }}},
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "bead", handlesPrefix: "bead_", kind: { durableObject: {
            binding: "BEAD_STORE", keyArg: "repo",
            tools: [mkTool("bead_create")],
          }}},
        ]}}},
      ],
    });
    const routes = instantiate(m);
    expect(routes).toHaveLength(3);
  });

  it("allows MULTIPLE empty-prefix backends in the same mcp route (exact-match mode)", () => {
    // Two backends with handlesPrefix="" must coexist; tool-name uniqueness
    // is the right invariant in exact-match mode, not prefix uniqueness.
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "lifecycle", handlesPrefix: "", kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [
            mkTool("reparse"), mkTool("status"),
          ] } } },
          { name: "ops", handlesPrefix: "", kind: { mcpProxy: { protocolMode: "current", urlBinding: "V", tools: [
            mkTool("snapshot"),
          ] } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).not.toThrow();
  });

  it("still rejects duplicate tool names across two empty-prefix backends", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "a", handlesPrefix: "", kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [mkTool("dup")] } } },
          { name: "b", handlesPrefix: "", kind: { mcpProxy: { protocolMode: "current", urlBinding: "V", tools: [mkTool("dup")] } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).toThrow(new TypeError('manifest: backends "a" and "b" can both list the tool "dup"'));
  });

  it("supports all four backend kinds in a single mcp route", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "do", handlesPrefix: "do_", kind: { durableObject: {
            binding: "BEAD_STORE", keyArg: "repo", tools: [mkTool("do_one")],
          }}},
          { name: "http", handlesPrefix: "http_", kind: { mcpProxy: {
            protocolMode: "current",
            urlBinding: "LLO_MCP_URL", tools: [mkTool("http_one")],
          }}},
          { name: "svc", handlesPrefix: "svc_", kind: { serviceBinding: {
            binding: "NOTME", tools: [mkTool("svc_one")],
          }}},
          { name: "uds", handlesPrefix: "uds_", kind: { udsForward: {
            companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL",
            socketPath: "/tmp/ignored.sock", tools: [mkTool("uds_one")],
          }}},
        ]}}},
      ],
    });
    expect(() => instantiate(m)).not.toThrow();
  });
});

// ── httpProxy route kind ───────────────────────────────────────────────────

describe("manifest runtime: httpProxy route kind", () => {
  it("matches its declared path and the path/* prefix; not other paths", () => {
    const m = declared({
      routes: [
        { path: "/proxy", kind: { httpProxy: {
          urlBinding: "ROSARY_MCP_URL", stripPrefix: "/proxy",
        }}},
      ],
    });
    const [route] = instantiate(m);
    expect(route.match(new Request("http://x/proxy"))).toBe(true);
    expect(route.match(new Request("http://x/proxy/something"))).toBe(true);
    expect(route.match(new Request("http://x/proxyx"))).toBe(false); // not a prefix
    expect(route.match(new Request("http://x/other"))).toBe(false);
  });
});

// ── UdsForwardToolBackend manifest-runtime integration ─────────────────────
//
// Deep behavioral coverage (round-trip wire, success/error paths) lives in
// test/manifest/uds-forward-backend.test.ts. These tests verify slot-in to
// the manifest runtime and that invocation with no companion bound fails
// with the expected diagnostic (mirrors LeylineNet's pattern).

describe("UdsForwardToolBackend (manifest integration)", () => {
  it("advertises tools and matches handlesPrefix", async () => {
    const { UdsForwardToolBackend } = await import("../../src/manifest/backends/uds-forward.ts");
    const b = new UdsForwardToolBackend(
      { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL", socketPath: "/tmp/x.sock", tools: [{ name: "x_one", description: "", inputSchemaJson: '{"type":"object"}' }] },
      "x_",
    );
    expect(b.tools().map(t => t.name)).toEqual(["x_one"]);
    expect(b.handles("x_one")).toBe(true);
    expect(b.handles("other")).toBe(false);
  });

  it("throws JsonRpcInvocationError(-32603) when COMPANION_URL is unset", async () => {
    const { UdsForwardToolBackend } = await import("../../src/manifest/backends/uds-forward.ts");
    const b = new UdsForwardToolBackend(
      { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL", socketPath: "/tmp/x.sock", tools: [{ name: "x_one", description: "", inputSchemaJson: '{"type":"object"}' }] },
      "x_",
    );
    await expect(b.invoke("x_one", {}, {} as never)).rejects.toMatchObject({
      name: "JsonRpcInvocationError",
      code: -32603,
      message: expect.stringContaining("COMPANION_URL"),
    });
  });
});

// ── LeylineNetToolBackend manifest-runtime integration ─────────────────────
//
// The deep behavioral coverage (success paths, error paths, wire fidelity)
// lives in test/manifest/leyline-net-backend.test.ts. These tests verify
// that the backend slots into the manifest runtime correctly and that
// invocation without COMPANION_URL fails with the expected diagnostic.

describe("LeylineNetToolBackend (manifest integration)", () => {
  it("advertises tools and matches handlesPrefix", async () => {
    const { LeylineNetToolBackend } = await import("../../src/manifest/backends/leyline-net.ts");
    const b = new LeylineNetToolBackend(
      {
        companionBinding:    "COMPANION",
        companionUrlBinding: "COMPANION_URL",
        upstreamId:          "rosary",
        tools: [{ name: "rsry_status", description: "rosary status", inputSchemaJson: '{"type":"object"}' }],
      },
      "rsry_",
    );
    expect(b.tools().map(t => t.name)).toEqual(["rsry_status"]);
    expect(b.handles("rsry_status")).toBe(true);
    expect(b.handles("bead_create")).toBe(false);
  });

  it("throws JsonRpcInvocationError(-32603) when companion URL is unset", async () => {
    const { LeylineNetToolBackend } = await import("../../src/manifest/backends/leyline-net.ts");
    const b = new LeylineNetToolBackend(
      {
        companionBinding:    "COMPANION",
        companionUrlBinding: "COMPANION_URL",
        upstreamId:          "rosary",
        tools: [{ name: "rsry_status", description: "", inputSchemaJson: '{"type":"object"}' }],
      },
      "rsry_",
    );
    await expect(b.invoke("rsry_status", {}, {} as never)).rejects.toMatchObject({
      name: "JsonRpcInvocationError",
      code: -32603,
      message: expect.stringContaining("COMPANION_URL"),
    });
  });

  it("instantiates via the manifest runtime alongside other kinds", () => {
    const m = declared({
      routes: [
        { path: "/mcp", kind: { mcp: { backends: [
          { name: "rosary", handlesPrefix: "rsry_", kind: { leylineNet: {
            companionBinding:    "COMPANION",
            companionUrlBinding: "COMPANION_URL",
            upstreamId:          "rosary",
            tools: [mkTool("rsry_status")],
          } } },
        ]}}},
      ],
    });
    expect(() => instantiate(m)).not.toThrow();
  });
});
