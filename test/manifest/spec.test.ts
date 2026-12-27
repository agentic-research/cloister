/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Which calls a backend with declared tools answers (`DeclaredTools`,
// src/manifest/spec.ts): a call of a tool it declares, and no other, whatever
// its prefix. Each of the four kinds that declare their tools answers by it.
// The tools a backend declares are read one way, whatever its kind
// (`backendTools`), and a kind the gateway does not read is refused. The
// names a backend can list are read one way too (`listableNames`), and an
// mcpProxy backend's from its declaration alone (`ProxyToolNames`).

import { describe, it, expect } from "vitest";
import { DeclaredTools, ProxyToolNames, backendTools, listableNames } from "../../src/manifest/spec.ts";
import type {
  Backend,
  BackendKind,
  DoBackend,
  HttpForwardBackend,
  LeylineNetBackend,
  McpToolSpec,
  ServiceBindingBackend,
  UdsForwardBackend,
} from "../../src/manifest/types.ts";
import type { ToolBackend } from "../../src/backends.ts";
import { DurableObjectToolBackend } from "../../src/manifest/backends/durable-object.ts";
import { ServiceBindingToolBackend } from "../../src/manifest/backends/service-binding.ts";
import { LeylineNetToolBackend } from "../../src/manifest/backends/leyline-net.ts";
import { UdsForwardToolBackend } from "../../src/manifest/backends/uds-forward.ts";

const TOOLS: McpToolSpec[] = [
  { name: "bead_create", description: "make a bead", inputSchemaJson: '{"type":"object","properties":{"repo":{"type":"string"}}}' },
  { name: "bead_list",   description: "list beads",  inputSchemaJson: '{"type":"object"}' },
];

/** The companion a backend that goes through one names. */
const COMPANION = { companionBinding: "COMPANION", companionUrlBinding: "COMPANION_URL" };

describe("DeclaredTools", () => {
  it("lists the tools as tools/list advertises them, in the order declared", () => {
    expect(new DeclaredTools(TOOLS).list).toEqual([
      { name: "bead_create", description: "make a bead", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
      { name: "bead_list",   description: "list beads",  inputSchema: { type: "object" } },
    ]);
  });

  it("answers a call of a tool it declares and no other", () => {
    const declared = new DeclaredTools(TOOLS);
    expect(declared.handles("bead_create")).toBe(true);
    expect(declared.handles("bead_list")).toBe(true);
    expect(declared.handles("bead_close")).toBe(false);
    expect(declared.handles("bead")).toBe(false);
    expect(declared.handles("lsp_hover")).toBe(false);
    expect(declared.handles("")).toBe(false);
  });

  it("refuses a tool whose input schema is not JSON, naming the tool", () => {
    expect(() => new DeclaredTools([{ name: "broken", description: "", inputSchemaJson: "{" }]))
      .toThrow(/tool "broken" has invalid inputSchemaJson/);
  });
});

describe("backendTools", () => {
  const kinds: Record<string, BackendKind> = {
    durableObject:  { durableObject:  { binding: "BEAD_STORE", keyArg: "repo", tools: TOOLS } as DoBackend },
    mcpProxy:       { mcpProxy:       { protocolMode: "current", urlBinding: "UPSTREAM_URL", tools: TOOLS } as HttpForwardBackend },
    serviceBinding: { serviceBinding: { binding: "BEADS", tools: TOOLS } as ServiceBindingBackend },
    udsForward:     { udsForward:     { ...COMPANION, socketPath: "/run/cloister-uds/beads.sock", tools: TOOLS } as UdsForwardBackend },
    leylineNet:     { leylineNet:     { ...COMPANION, upstreamId: "beads", tools: TOOLS } as LeylineNetBackend },
  };

  it.each(Object.entries(kinds))("reads the tools a %s backend declares", (_name, kind) => {
    expect(backendTools({ name: "b", handlesPrefix: "bead_", kind })).toEqual(TOOLS);
  });

  it("refuses a backend of a kind the gateway does not read, rather than listing none of its tools", () => {
    const unread = { name: "b", handlesPrefix: "", kind: { httpForward: { tools: TOOLS } } } as unknown as Backend;
    expect(() => backendTools(unread)).toThrow(
      new TypeError(`manifest: backend "b" has no kind the gateway reads: ${JSON.stringify({ httpForward: { tools: TOOLS } })}`),
    );
  });
});

describe("the four kinds that declare their tools answer by one rule", () => {
  const kinds: Record<string, (prefix: string) => ToolBackend> = {
    durableObject: () => new DurableObjectToolBackend({ binding: "BEAD_STORE", keyArg: "repo", tools: TOOLS } as DoBackend),
    serviceBinding: () => new ServiceBindingToolBackend({ binding: "BEADS", tools: TOOLS } as ServiceBindingBackend),
    leylineNet: (prefix) => new LeylineNetToolBackend({ ...COMPANION, upstreamId: "beads", tools: TOOLS } as LeylineNetBackend, prefix),
    udsForward: (prefix) => new UdsForwardToolBackend({ ...COMPANION, socketPath: "/run/cloister-uds/beads.sock", tools: TOOLS } as UdsForwardBackend, prefix),
  };
  const CALLS = ["bead_create", "bead_list", "bead_close", "bead", "lsp_hover", ""];

  for (const prefix of ["", "bead_"]) {
    it(`with ${prefix === "" ? "no prefix" : `the prefix "${prefix}"`}`, () => {
      const declared = new DeclaredTools(TOOLS);
      for (const [kind, make] of Object.entries(kinds)) {
        const backend = make(prefix);
        expect(backend.tools(), kind).toEqual(declared.list);
        expect(CALLS.filter(call => backend.handles(call)), kind).toEqual(CALLS.filter(call => declared.handles(call)));
      }
    });
  }
});

describe("the names a backend can list (ADR-0006, amended 2026-12-23)", () => {
  const proxy = (handlesPrefix: string, spec: Partial<HttpForwardBackend>): Backend => ({
    name: "p",
    handlesPrefix,
    kind: { mcpProxy: { protocolMode: "current", urlBinding: "U", tools: [], ...spec } as HttpForwardBackend },
  });
  const listed = (b: Backend) => {
    const names = listableNames(b);
    return { names: [...names.names].sort(), under: names.under };
  };
  const tool = (name: string): McpToolSpec => ({ name, description: "", inputSchemaJson: '{"type":"object"}' });

  it("a backend of a kind that declares its tools can list those alone", () => {
    expect(listed({ name: "b", handlesPrefix: "bead_", kind: { durableObject: { binding: "BEAD_STORE", keyArg: "repo", tools: TOOLS } as DoBackend } }))
      .toEqual({ names: ["bead_create", "bead_list"], under: undefined });
  });

  it("an mcpProxy backend that does not list its upstream's tools can list the ones it declares", () => {
    expect(listed(proxy("lsp_", { tools: [tool("lsp_hover")] }))).toEqual({ names: ["lsp_hover"], under: undefined });
  });

  it("one that claims can list each claim under its stripPrefix, and the tools it declares", () => {
    expect(listed(proxy("mache_", { dynamicTools: true, stripPrefix: "mache_", claims: ["find_callers", "find_callees"], tools: [tool("mache_status")] })))
      .toEqual({ names: ["mache_find_callees", "mache_find_callers", "mache_status"], under: undefined });
  });

  it("one with no claims can list every name under the longer of its prefix and its stripPrefix", () => {
    expect(listed(proxy("mache_", { dynamicTools: true, stripPrefix: "mache_lsp_" }))).toEqual({ names: [], under: "mache_lsp_" });
    expect(listed(proxy("mache_lsp_", { dynamicTools: true, stripPrefix: "mache_" }))).toEqual({ names: [], under: "mache_lsp_" });
    expect(listed(proxy("lsp_", { dynamicTools: true }))).toEqual({ names: [], under: "lsp_" });
  });

  it("one with no claims whose prefix and stripPrefix begin no name together can list none of its upstream's", () => {
    expect(listed(proxy("mache_", { dynamicTools: true, stripPrefix: "lsp_", tools: [tool("mache_status")] })))
      .toEqual({ names: ["mache_status"], under: undefined });
  });

  it("a name it can list is a name it handles, before its upstream lists anything", () => {
    const names = new ProxyToolNames("mache_", { protocolMode: "current", urlBinding: "U", tools: [], dynamicTools: true, stripPrefix: "mache_lsp_" } as HttpForwardBackend);
    expect(["mache_lsp_hover", "mache_hover", "lsp_hover", "hover"].filter(n => names.handles(n))).toEqual(["mache_lsp_hover"]);
    expect(names.upstreamName("mache_lsp_hover")).toBe("hover");
  });
});
