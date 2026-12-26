/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import { validateCluster, type Bundle, type Cluster } from "../../src/manifest/cluster-types.ts";
import { BundleSchema, ClusterSchema, ConnectionTargetSchema } from "../../src/generated/cluster.zod.ts";

// ── Helpers ──────────────────────────────────────────────────────────────
//
// Each fixture states what its test is about and takes every other field's
// default from the schema (cluster.capnp, projected to src/generated/
// cluster.zod.ts), where a default is declared once. The projection gives a
// field that holds a struct no default, so a fixture names each such struct,
// empty, and the parse fills in its fields: the empty confinement of a bundle
// that declares none, as toml-to-cluster writes it, is one.

function bundle(name: string, over: Partial<Bundle> = {}): Bundle {
  const tier = over.tier ?? "cluster";
  return {
    ...BundleSchema.parse({
      name,
      description: `${name} test bundle`,
      // tier=hypervisor requires a non-empty rationale (validateCluster
      // enforces this per math-friend ADR-0018 review gap 1). Default to
      // a placeholder when the test promotes a bundle to hypervisor;
      // tests that want to exercise the empty-rationale rejection
      // override `hypervisorRationale: ""` explicitly via `over`.
      hypervisorRationale: tier === "hypervisor" ? "test hypervisor rationale" : "",
      confinement: { fs: {}, network: {}, port: {} },
      kind: { external: { image: `${name}:test`, ipcSocket: `/run/cloister-uds/${name}.sock` } },
    }),
    // Set after the parse, which refuses a tier the schema does not define,
    // so a test's tier reaches validateCluster as the test wrote it.
    tier,
    ...over,
  };
}

function cluster(over: Partial<Cluster> = {}): Cluster {
  return {
    ...ClusterSchema.parse({
      metadata: { name: "test-cluster", version: "0.0.1" },
      gateway:  { metadata: {}, actor: {}, policy: {} },
      inspect:  {},
    }),
    ...over,
  };
}

/** A connection's target: `bundle`'s port named `mcp`, under compose. */
const toBundle = (bundle: string) => ConnectionTargetSchema.parse({ env: "compose", bundle, port: "mcp" });

// ── happy path ───────────────────────────────────────────────────────────

describe("validateCluster — happy path", () => {
  it("accepts an empty cluster", () => {
    expect(() => validateCluster(cluster())).not.toThrow();
  });

  it("accepts a cluster with bundles + connections + storage", () => {
    expect(() => validateCluster(cluster({
      bundles: [
        bundle("cloister-router", { tier: "hypervisor" }),
        bundle("mache"),
        bundle("rosary"),
      ],
      connections: [
        { from: "cloister-router", name: "mache-bundle", appProtocol: "art.http", minStrength: "", targets: [toBundle("mache")] },
        { from: "cloister-router", name: "rosary-bundle", appProtocol: "art.http", minStrength: "", targets: [toBundle("rosary")] },
      ],
    }))).not.toThrow();
  });

  it("accepts mixed tier classification", () => {
    expect(() => validateCluster(cluster({
      bundles: [
        bundle("router", { tier: "hypervisor" }),
        bundle("tool",   { tier: "cluster" }),
      ],
    }))).not.toThrow();
  });
});

// ── metadata validation ─────────────────────────────────────────────────

describe("validateCluster — metadata", () => {
  it("rejects missing metadata.name", () => {
    expect(() => validateCluster(cluster({
      metadata: { name: "", version: "0.0.1" },
    }))).toThrow(/metadata.name is required/);
  });

  it("rejects missing metadata.version", () => {
    expect(() => validateCluster(cluster({
      metadata: { name: "x", version: "" },
    }))).toThrow(/metadata.version is required/);
  });
});

// ── bundle validation ───────────────────────────────────────────────────

describe("validateCluster — bundles", () => {
  it("rejects bundle with empty name", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("")],
    }))).toThrow(/name is required/);
  });

  it("rejects duplicate bundle names", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("mache"), bundle("mache")],
    }))).toThrow(/duplicate name "mache"/);
  });

  it("rejects unknown tier", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("x", { tier: "magical" as unknown as "cluster" })],
    }))).toThrow(/unknown tier "magical"/);
  });

  it("rejects tier=hypervisor without hypervisorRationale (math-friend gap 1)", () => {
    // Per ADR-0018 review: promotion to hypervisor inherits the lint's
    // Inv 1/2/4 exemptions and must be justified explicitly. Empty
    // hypervisorRationale on a hypervisor-tier bundle is a validation
    // error at both the TS-side (validateCluster) and the lint-side
    // (Inv 3, lint/bundle-isolation.mjs).
    expect(() => validateCluster(cluster({
      bundles: [bundle("hyper", { tier: "hypervisor", hypervisorRationale: "" })],
    }))).toThrow(/hypervisorRationale/);
  });

  it("accepts tier=hypervisor with non-empty hypervisorRationale", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("hyper", {
        tier: "hypervisor",
        hypervisorRationale: "mediates trust, multi-bundle blast, singleton",
      })],
    }))).not.toThrow();
  });
});

// ── wires are retired ───────────────────────────────────────────────────
//
// A wire is a connection and an env row bound to it (ADR-0075 §9). The field
// keeps its capnp ordinal and is always empty. What validateCluster checked of
// a wire (its ends declared, distinct, named) the parser checks of a
// connection: cli/test/cluster/declared-connections.test.mjs.

describe("validateCluster — wires", () => {
  it("refuses any wire, naming the connection to write", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("a"), bundle("b")],
      wires: [{ from: "a", to: "b", binding: "B", transport: { uds: null } }],
    }))).toThrow(/cluster\.wires\[\]: 1 wire\(s\), which are retired: write each as a \[\[connections\]\] row and an env row on its source bound to it \(ADR-0075 §9\)/);
  });
});

// ── edges are retired ───────────────────────────────────────────────────
//
// An edge named two tenants and the label of what passes between them, and
// nothing read one (ADR-0069 §4). The field is as empty as `wires`.

describe("validateCluster — edges", () => {
  it("refuses any edge, naming the connection to write", () => {
    expect(() => validateCluster(cluster({
      bundles: [bundle("a"), bundle("b")],
      edges: [{ from: "a", to: "b", appProtocol: "art.http", transport: "" }],
    }))).toThrow(/cluster\.edges\[\]: 1 edge\(s\), which are retired: write each as a \[\[connections\]\] row to a port its target declares \(ADR-0069 §4\)/);
  });

  it("takes a cluster with no edges, and one that leaves the field out", () => {
    const { edges: _edges, ...without } = cluster({ bundles: [bundle("a")], edges: [] });
    expect(() => validateCluster(cluster({ bundles: [bundle("a")], edges: [] }))).not.toThrow();
    expect(() => validateCluster(without)).not.toThrow();
  });
});

// ── consumer manifest sanity ────────────────────────────────────────────

describe("the generated cluster.ts (consumer manifest)", () => {
  it("loads + validates without errors", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    expect(() => validateCluster(real)).not.toThrow();
  });

  it("declares the five expected bundles", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    const names = real.bundles.map(b => b.name).sort();
    expect(names).toEqual([
      "cloister-router",
      "mache",
      "notme-identity",
      "notme-proxy",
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

  // notme-proxy is the cloister-companion (ADR-0005; cloister-46fc1a,
  // cloister-4cdba5) — the UDS bridge workerd dials through and the holder of
  // the bridge cert. It was reachable only by hand-editing COMPANION_URL away
  // from the stub until it was declared here (cloister-af3d5d), so assert both
  // the bundle and the connection to it rather than a bare count.
  it("declares notme-proxy as a hypervisor-tier companion, reached as COMPANION", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    const proxy = real.bundles.find(b => b.name === "notme-proxy");
    expect(proxy?.tier).toBe("hypervisor");
    expect(proxy?.hypervisorRationale ?? "").not.toBe("");

    const edge = edgesOf(real).find(e => e.as === "COMPANION");
    expect(edge?.to).toBe("notme-proxy");
    // Intra-cluster, the companion is reached on its unix socket, never over a
    // network: the port the connection targets is a socket.
    const port = proxy?.ports.find(p => p.name === edge?.port);
    expect(port?.socket).toBe("/run/cloister-uds/companion.sock");
  });

  // The companion dials rosary's unix socket. That dial is an edge, so it is a
  // connection, and the connection is what mounts rosary's socket directory
  // into the companion's container (ADR-0075 §5, §11). Every other edge
  // originates at the gateway. (workerd dials a unix socket as well, through
  // an external service whose address is `unix:<path>`: the gateway reaches
  // rosary and the companion that way, at the addresses compose gives it,
  // ADR-0075 §14.)
  it("every connection originates at cloister-router, except the companion's dial of rosary", async () => {
    const { cluster: real } = await import("../../src/generated/cluster.ts");
    const edges = edgesOf(real).map(e => `${e.from} → ${e.to} as ${e.as}`).sort();
    expect(edges).toEqual([
      "cloister-router → mache as MACHE_MCP",
      "cloister-router → notme-identity as NOTME",
      "cloister-router → notme-proxy as COMPANION",
      "cloister-router → rosary as ROSARY_BUNDLE",
      "notme-proxy → rosary as ROSARY_SOCKET",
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
