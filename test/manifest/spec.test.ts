/// <reference types="@cloudflare/vitest-pool-workers/types" />
//
// Which calls a backend with declared tools answers (`DeclaredTools`,
// src/manifest/spec.ts), and that each of the four kinds that declare their
// tools answers by it.

import { describe, it, expect } from "vitest";
import { DeclaredTools } from "../../src/manifest/spec.ts";
import type { DoBackend, LeylineNetBackend, McpToolSpec, ServiceBindingBackend, UdsForwardBackend } from "../../src/manifest/types.ts";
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
    expect(new DeclaredTools(TOOLS, "").list).toEqual([
      { name: "bead_create", description: "make a bead", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
      { name: "bead_list",   description: "list beads",  inputSchema: { type: "object" } },
    ]);
  });

  it("with no prefix, answers a call of a tool it declares and no other", () => {
    const declared = new DeclaredTools(TOOLS, "");
    expect(declared.handles("bead_create")).toBe(true);
    expect(declared.handles("bead_list")).toBe(true);
    expect(declared.handles("bead_close")).toBe(false);
    expect(declared.handles("")).toBe(false);
  });

  it("with a prefix, answers a call of any name that starts with it", () => {
    const declared = new DeclaredTools(TOOLS, "bead_");
    expect(declared.handles("bead_create")).toBe(true);
    expect(declared.handles("bead_close")).toBe(true);
    expect(declared.handles("bead")).toBe(false);
    expect(declared.handles("lsp_hover")).toBe(false);
  });

  it("refuses a tool whose input schema is not JSON, naming the tool", () => {
    expect(() => new DeclaredTools([{ name: "broken", description: "", inputSchemaJson: "{" }], ""))
      .toThrow(/tool "broken" has invalid inputSchemaJson/);
  });
});

describe("the four kinds that declare their tools answer by one rule", () => {
  const kinds: Record<string, (prefix: string) => ToolBackend> = {
    durableObject: (prefix) => new DurableObjectToolBackend({ binding: "BEAD_STORE", keyArg: "repo", tools: TOOLS } as DoBackend, prefix),
    serviceBinding: (prefix) => new ServiceBindingToolBackend({ binding: "BEADS", tools: TOOLS } as ServiceBindingBackend, prefix),
    leylineNet: (prefix) => new LeylineNetToolBackend({ companionUrlBinding: "COMPANION_URL", upstreamId: "beads", tools: TOOLS } as LeylineNetBackend, prefix),
    udsForward: (prefix) => new UdsForwardToolBackend({ socketPath: "/run/cloister-uds/beads.sock", tools: TOOLS } as UdsForwardBackend, prefix),
  };
  const CALLS = ["bead_create", "bead_list", "bead_close", "bead", "lsp_hover", ""];

  for (const prefix of ["", "bead_"]) {
    it(`with ${prefix === "" ? "no prefix" : `the prefix "${prefix}"`}`, () => {
      const declared = new DeclaredTools(TOOLS, prefix);
      for (const [kind, make] of Object.entries(kinds)) {
        const backend = make(prefix);
        expect(backend.tools(), kind).toEqual(declared.list);
        expect(CALLS.filter(call => backend.handles(call)), kind).toEqual(CALLS.filter(call => declared.handles(call)));
      }
    });
  }
});
