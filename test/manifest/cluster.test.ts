/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";

// What this repository's cluster declares, as src/generated/cluster.ts has it.
// The parser holds every cluster.toml to the rules a cluster keeps
// (cli/test/cluster/isolation.test.mjs and its neighbours), and
// `cluster:ts:check-drift` holds the file to what the parser reads.

describe("the generated cluster.ts (consumer manifest)", () => {
  it("declares the bundles this cluster runs", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    const names = real.bundles.map(b => b.name).sort();
    expect(names).toEqual([
      "cloister-router",
      "llo",
      "mache",
      "notme-identity",
      "rosary",
    ]);
  });

  // An edge, read as the name its source reads the address under: the env row
  // bound to a connection, and that connection's target (ADR-0075 §9).
  type Real = typeof import("../../src/generated/cluster.ts")["cluster"];
  function edgesOf(real: Real): Array<{ from: string; as: string; to: string; port: string }> {
    const out: Array<{ from: string; as: string; to: string; port: string }> = [];
    for (const b of real.bundles) {
      if (!("external" in b.kind)) continue;
      for (const row of b.kind.external.env ?? []) {
        if (!row.connection) continue;
        const c = (real.connections ?? []).find(x => x.from === b.name && x.name === row.connection);
        for (const t of c?.targets ?? []) out.push({ from: b.name, as: row.name, to: t.bundle, port: t.port });
      }
    }
    return out;
  }

  // workerd dials each peer itself, through an external service at the address
  // compose gives it (ADR-0075 §14), so no edge starts anywhere else. A
  // cluster with a backend that goes through a companion declares the
  // companion's edges too (docs/tenants/notme-proxy-mcp.md).
  it("every connection originates at cloister-router", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    const edges = edgesOf(real).map(e => `${e.from} → ${e.to} as ${e.as}`).sort();
    expect(edges).toEqual([
      "cloister-router → llo as LSP_MCP",
      "cloister-router → mache as MACHE_MCP",
      "cloister-router → notme-identity as NOTME",
      "cloister-router → rosary as ROSARY_BUNDLE",
    ]);
  });

  it("keeps state only where a bundle declares it (ADR-0078 §4)", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    expect(real.storage.doStoragePath).toBe("");
    const states = real.bundles
      .filter((b) => "external" in b.kind && b.kind.external.state !== "")
      .map((b) => `${b.name} keeps ${"external" in b.kind ? b.kind.external.state : ""}`);
    expect(states).toEqual(["cloister-router keeps cloister-do"]);
  });
});
