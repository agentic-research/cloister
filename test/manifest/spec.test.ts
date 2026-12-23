/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Which calls a backend with declared tools answers (`DeclaredTools`,
// src/manifest/spec.ts): a call of a tool it declares, and no other, whatever
// its prefix. Each of the four kinds that declare their tools answers by it.
// The tools a backend declares are read one way, whatever its kind
// (`backendTools`), and a kind the gateway does not read is refused.

import { describe, it, expect } from "vitest";
import { DeclaredTools, backendTools } from "../../src/manifest/spec.ts";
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
    udsForward:     { udsForward:     { socketPath: "/run/cloister-uds/beads.sock", tools: TOOLS } as UdsForwardBackend },
    leylineNet:     { leylineNet:     { companionUrlBinding: "COMPANION_URL", upstreamId: "beads", tools: TOOLS } as LeylineNetBackend },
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
    leylineNet: (prefix) => new LeylineNetToolBackend({ companionUrlBinding: "COMPANION_URL", upstreamId: "beads", tools: TOOLS } as LeylineNetBackend, prefix),
    udsForward: (prefix) => new UdsForwardToolBackend({ socketPath: "/run/cloister-uds/beads.sock", tools: TOOLS } as UdsForwardBackend, prefix),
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
