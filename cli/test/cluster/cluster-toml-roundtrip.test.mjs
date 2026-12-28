// cli/test/cluster/cluster-toml-roundtrip.test.mjs
//
// Bidi TOML ↔ cluster.ts roundtrip tests (cloister-ae06f3, ADR-0025).
//
// Run with:
//   node --test cli/test/cluster/cluster-toml-roundtrip.test.mjs
//
// Lives in a node:test directory (not test/) for the same reason
// cli-init.test.mjs and lint-bundle-isolation.test.mjs do: vitest-
// pool-workers runs inside workerd which has no `node:fs`,
// `node:child_process`, or a TOML parser. Node's own test runner, with no
// loader, as every Node test runs (cli/lib/dev/test-runner.mjs): the zod
// schema is generated TypeScript, whose types Node strips
// (cli/lib/cluster/cluster-schema.mjs).
//
// The product-owned cluster library is exercised directly here.

import { taskGraph } from "../../../lint/lib/taskfiles.mjs";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parse as parseToml } from "smol-toml";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseTomlToCluster,
  renderClusterTs,
} from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { imageRefProblem } from "../../lib/oci-artifact.mjs";
import { TENANT_PORT, withTenant } from "../fixtures/tenants.mjs";
import { ClusterSchema, ProtocolModeSchema } from "../../../src/generated/cluster.zod.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

// ── Fixtures ──────────────────────────────────────────────────────────────

/**
 * What a cluster.toml with no [gateway] parses to (cloister-c919d7 /
 * ADR-0031): each field the schema's default, which is its type's zero but
 * for the actor's algorithm and the two the policy declares (ADR-0031,
 * amended 2026-12-23 and 2026-12-24). The emitter takes the default identity
 * for it.
 */
const EMPTY_GATEWAY = {
  metadata: { name: "", version: "", metaNamespace: "" },
  actor: {
    fingerprint: "",
    algorithm: "ed25519",
    pubkeyBinding: "",
    attestationRepo: "",
    tunnelEndpoint: "",
  },
  policy: {
    maxCertLifetimeSeconds: 300,
    requireInterlock: false,
    minAlgorithm: "ed25519",
  },
  vaultProxyServices: [],
      harnessTargets: [],
      // ADR-0061 — appended field; an empty gateway declares no skills.
      skills: [],
};

/**
 * The zero value of `[inspect]` (ADR-0073, amendment of 2026-11-24): the
 * schema requires the field, and a cluster.toml without the table parses to
 * this. The emitter writes no `[inspect]` for it.
 */
const EMPTY_INSPECT = { mappings: [], crds: [] };

/** A minimal cluster shape that passes ClusterSchema. */
// cloister-a34edc: the empty deny-all confinement — the schema default every
// bundle carries unless it opts in (fail-closed baseline, Inv 10).
const EMPTY_CONFINEMENT = {
  fs: { allow: [] },
  network: { allowHosts: [] },
  port: { bind: 0, address: "" },
  credentialSource: "",
};

function minimalCluster() {
  return {
    metadata: { name: "test-cluster", version: "0.0.1" },
    bundles: [
      {
        name: "alpha",
        description: "A test bundle",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "",
        hypervisorRationale: "",
        confinement: EMPTY_CONFINEMENT,
        kind: {
          external: {
            image: "alpha:0.1",
            ipcSocket: "/run/alpha.sock",
            httpPort: 0,
            args: [],
            env: [],
            entryPoint: "",
            executionMode: "",
          },
        },
      },
    ],
    wires: [],
    inputs: [], // ADR-0026 / cloister-cf7a3b Phase 1a — required schema field
    routes: [], // cloister-345ad1 / ADR-0031 Phase 2 — required schema field
    gateway: EMPTY_GATEWAY, // cloister-c919d7 / ADR-0031 Phase 4a — required schema field
    inspect: EMPTY_INSPECT,
    edges: [], // retired (ADR-0069 §4): always empty
  };
}

/** Cluster covering both kind variants, and a connection with the env row bound to it. */
function richCluster() {
  return {
    metadata: { name: "rich", version: "0.0.2" },
    bundles: [
      {
        name: "router",
        description: "router bundle",
        tier: "hypervisor",
        holdsCredential: ["VAULT"],
        workerdServiceName: "router",
        hypervisorRationale: "Mediates all traffic. Singleton.",
        perTenant: false,
        confinement: EMPTY_CONFINEMENT,
        ports: [{ name: "mcp", port: 8787, appProtocol: "art.http", expose: "cluster" }],
        kind: {
          external: {
            image: "router:0.1",
            ipcSocket: "/run/router.sock",
            httpPort: 8787,
            args: ["--ipc-socket", "/run/router.sock"],
            // It names a Worker, so each row is a binding (ADR-0075 §14).
            env: [{ name: "STORE_URL", connection: "store" }, { name: "TOOL", connection: "tool" }],
            entryPoint: "",
            executionMode: "",
          },
        },
      },
      // A Worker inside the router's workerd (ADR-0089 §3): it names its
      // host, its port has no number, and its env row is a service binding.
      {
        name: "tool",
        description: "tool bundle",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "tool",
        hypervisorRationale: "",
        perTenant: false,
        confinement: EMPTY_CONFINEMENT,
        ports: [{ name: "fetch", port: 0, appProtocol: "art.http", expose: "cluster" }],
        kind: { workerd: { entryPoint: "", host: "router", env: [{ name: "ROUTER", connection: "router" }] } },
      },
      {
        name: "store",
        description: "store bundle",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "",
        hypervisorRationale: "",
        perTenant: false,
        confinement: EMPTY_CONFINEMENT,
        ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }],
        kind: {
          external: {
            image: "store:0.1",
            ipcSocket: "",
            httpPort: 0,
            args: [],
            env: [{ name: "DEBUG", value: "1" }],
            entryPoint: "",
            executionMode: "",
          },
        },
      },
    ],
    wires: [],
    connections: [
      { from: "router", name: "store", appProtocol: "art.http", targets: [{ env: "compose", bundle: "store", port: "http" }] },
      // Both ways inside the router's workerd.
      { from: "router", name: "tool", appProtocol: "art.http", targets: [{ env: "compose", bundle: "tool", port: "fetch" }] },
      { from: "tool", name: "router", appProtocol: "art.http", targets: [{ env: "compose", bundle: "router", port: "mcp" }] },
    ],
    inputs: [], // ADR-0026 / cloister-cf7a3b Phase 1a — required schema field
    routes: [], // cloister-345ad1 / ADR-0031 Phase 2 — required schema field
    gateway: EMPTY_GATEWAY, // cloister-c919d7 / ADR-0031 Phase 4a — required schema field
    inspect: EMPTY_INSPECT,
    edges: [], // retired (ADR-0069 §4): always empty
  };
}

// ── Contract 1: forward parse + validate + render ─────────────────────────

test("toml-to-cluster: parses TOML, validates via ClusterSchema, returns Cluster object", async () => {
  // Hardcoded TOML (not generated by the writer) so this test
  // exercises the READER in isolation — independent of Phase 4.
  const toml = `
[metadata]
name = "test-cluster"
version = "0.0.1"

[[bundles]]
description = "A test bundle"
holdsCredential = []
hypervisorRationale = ""
kind = "external"
name = "alpha"
tier = "cluster"
workerdServiceName = ""

[bundles.external]
args = []
env = []
httpPort = 0
image = "alpha:0.1"
ipcSocket = "/run/alpha.sock"

`;
  const parsed = await parseTomlToCluster(toml);

  // The parsed result must match the schema-validated shape.
  const validated = ClusterSchema.parse(parsed);
  assert.equal(validated.metadata.name, "test-cluster");
  assert.equal(validated.bundles.length, 1);
  assert.equal(validated.bundles[0].name, "alpha");
  // Union shape (un-flattened from the TOML kind = "external" + [bundles.external]):
  assert.ok(
    "external" in validated.bundles[0].kind,
    "bundle.kind must be the { external: {...} } union shape after un-flattening",
  );
  assert.equal(validated.bundles[0].kind.external.image, "alpha:0.1");
});

// ── [inspect] (ADR-0073, amendment of 2026-11-24) ───────────────────────────

const INSPECT_BASE = `
[metadata]
name = "test-cluster"
version = "0.0.1"

[[bundles]]
kind = "external"
name = "alpha"
tier = "cluster"

[bundles.external]
image = "alpha:0.1"
ipcSocket = "/run/alpha.sock"

`;

test("[inspect]: its mappings and CRD rows parse, each row's env and replaces defaulting to every environment and none", async () => {
  const parsed = await parseTomlToCluster(`${INSPECT_BASE}
[inspect]
mappings = ["deploy/inspect.mapping.json"]

[[inspect.crds]]
file = "deploy/crds/widgets.yaml"

[[inspect.crds]]
env = "prod"
file = "deploy/crds/prod/widgets.yaml"
replaces = ["example.test/v1 Widget"]
`);
  assert.deepEqual(parsed.inspect, {
    mappings: ["deploy/inspect.mapping.json"],
    crds: [
      { file: "deploy/crds/widgets.yaml", env: "", replaces: [] },
      { file: "deploy/crds/prod/widgets.yaml", env: "prod", replaces: ["example.test/v1 Widget"] },
    ],
  });
  // A cluster.toml without the table names no files.
  assert.deepEqual((await parseTomlToCluster(INSPECT_BASE)).inspect, EMPTY_INSPECT);
});

test("[inspect]: a key the schema does not define is refused, never dropped", async () => {
  await assert.rejects(parseTomlToCluster(`${INSPECT_BASE}
[inspect]
mapping = ["deploy/inspect.mapping.json"]
`), /mapping/);
  await assert.rejects(parseTomlToCluster(`${INSPECT_BASE}
[[inspect.crds]]
file = "deploy/crds/widgets.yaml"
replace = ["example.test/v1 Widget"]
`), /replace/);
});

test("[inspect]: emitted only when it names a file, and a row writes only what it sets", async () => {
  const parsed = await parseTomlToCluster(`${INSPECT_BASE}
[inspect]
mappings = ["m.json"]

[[inspect.crds]]
file = "w.yaml"

[[inspect.crds]]
env = "prod"
file = "p.yaml"
replaces = ["example.test/v1 Widget"]
`);
  const toml = clusterToToml(parsed);
  // smol-toml's tables have a null prototype; compare the values.
  assert.deepEqual(JSON.parse(JSON.stringify(parseToml(toml).inspect)), {
    crds: [{ file: "w.yaml" }, { env: "prod", file: "p.yaml", replaces: ["example.test/v1 Widget"] }],
    mappings: ["m.json"],
  });
  assert.deepEqual((await parseTomlToCluster(toml)).inspect, parsed.inspect);
  assert.ok(!clusterToToml(await parseTomlToCluster(INSPECT_BASE)).includes("inspect"));
});

test("toml-to-cluster: renderClusterTs emits the canonical cluster.ts shape", () => {
  const c = minimalCluster();
  const ts = renderClusterTs(c);
  // Header + import + export const cluster: Cluster = {...} as const;
  assert.match(ts, /AUTO-GENERATED/);
  assert.match(ts, /import type \{ Cluster \} from "..\/manifest\/cluster-types.ts";/);
  assert.match(ts, /export const cluster: Cluster = \{[\s\S]+\} as const;/);
  // The data body itself must include the cluster name.
  assert.match(ts, /"name": "test-cluster"/);
});

// ── Contract 2: schema-violation rejection ────────────────────────────────

test("toml-to-cluster: rejects TOML that violates ClusterSchema with a clear error", async () => {
  // Missing required `metadata.name` field.
  const bad = `
[metadata]
version = "0.0.1"

`;
  await assert.rejects(
    () => parseTomlToCluster(bad),
    (err) => {
      // Error message must cite the field path `metadata.name`
      // (not just any field containing "name") so operators see
      // the location precisely. Tightened per skeptic-agent N5.
      return /metadata\.name/.test(err.message);
    },
    "expected a schema-validation error citing the missing 'metadata.name' field",
  );
});

// ── Contract 3: semantic reference rejection ──────────────────────────────

test("toml-to-cluster: rejects TOML where a connection names a nonexistent bundle", async () => {
  // A connection's from names a bundle that isn't declared. zod doesn't
  // catch this (the schema lets any string in from); the semantic pass must
  // reject it.
  const bad = `
[metadata]
name = "test"
version = "0.0.1"

[[bundles]]
name = "real"
description = "exists"
tier = "cluster"
kind = "external"

[bundles.external]
image = "real:0.1"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[connections]]
from = "ghost"
name = "x"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "real"
port = "http"

`;
  await assert.rejects(
    () => parseTomlToCluster(bad),
    /connection "x" \(from "ghost"\): from "ghost" is not a declared bundle/,
  );
});

// ── Contract 4: canonical write is deterministic ──────────────────────────

test("cluster-to-toml: emits canonical TOML (deterministic key order — two calls produce byte-identical output)", () => {
  const c = richCluster();
  const t1 = clusterToToml(c);
  const t2 = clusterToToml(c);
  assert.equal(t1, t2, "canonical output must be byte-stable across calls");
});

test("cluster-to-toml: canonical TOML has metadata before bundles before connections, and no retired table", () => {
  const c = richCluster();
  const t = clusterToToml(c);
  const iMeta = t.indexOf("[metadata]");
  const iBund = t.indexOf("[[bundles]]");
  const iConn = t.indexOf("[[connections]]");
  assert.ok(iMeta >= 0 && iBund > iMeta, "metadata must come before bundles");
  assert.ok(iConn > iBund, "bundles must come before connections");
  assert.equal(t.indexOf("wires"), -1, "a cluster with no wires writes no wires key");
  assert.equal(t.indexOf("[storage]"), -1, "[storage] is retired, and never written (ADR-0078 §4)");
});

test("cluster-to-toml: a cluster that carries a storage path is refused, naming what to declare instead", () => {
  const c = richCluster();
  c.storage = { doStoragePath: "/data/do" };
  assert.throws(() => clusterToToml(c), /storage\.doStoragePath, which is retired: declare state on the bundle that keeps it \(ADR-0078 §4\)/);
});

test("toml-to-cluster: a [storage] table is refused, naming the state that keeps each store it gave", async () => {
  const head = `[metadata]\nname = "s"\nversion = "0.0.1"\n\n`;
  const router = `[[bundles]]\nname = "cloister-router"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "cloister:0.1.0"\n\n`;
  const tenant = `[[bundles]]\nname = "store"\nkind = "external"\ntier = "cluster"\nperTenant = true\n\n[bundles.external]\nimage = "store:1"\n${TENANT_PORT}${withTenant("store")}`;
  await assert.rejects(
    parseTomlToCluster(`${head}[storage]\ndoStoragePath = "/data/do"\n\n${router}${tenant}`),
    (e) => {
      assert.match(e.message, /^\[storage\] is retired \(ADR-0078 §4\)/);
      assert.match(e.message, /bundle "cloister-router" was given the volume "cloister-do": write state = "cloister-do"/);
      assert.match(e.message, /bundle "store" is perTenant, and each tenant's instance was given a volume "cloister-do-store-<tenant>": write state = "cloister-do-store"/);
      assert.match(e.message, /reads its state at \/data, where it read \/data\/do\./);
      return true;
    },
  );
  // Empty, it is refused too: the file was written for the retired rule.
  await assert.rejects(parseTomlToCluster(`${head}[storage]\n\n${router}`), /bundle "cloister-router" was given the volume "cloister-do"/);
  // A bundle that already declares its state is not named again.
  const declared = router.replace('image = "cloister:0.1.0"', 'image = "cloister:0.1.0"\nstate = "cloister-do"');
  await assert.rejects(parseTomlToCluster(`${head}[storage]\n\n${declared}`), /it gave no bundle here a store that the bundle does not now declare\./);
  // Without the table, the same file parses, and a bundle keeps only what it declares.
  const parsed = await parseTomlToCluster(`${head}${declared}${tenant}`);
  assert.deepEqual(parsed.bundles.map((b) => b.kind.external.state), ["cloister-do", "", ""]);
  assert.equal(parsed.storage.doStoragePath, "");
});

test("cluster-to-toml: a cluster that carries a wire is refused, naming what to write instead", () => {
  const c = richCluster();
  c.wires = [{ from: "router", to: "store", binding: "STORE", transport: { uds: null } }];
  assert.throws(
    () => clusterToToml(c),
    /the cluster carries 1 wire\(s\), which are retired: write each as a \[\[connections\]\] row and an env row on its source bound to it \(ADR-0075 §9\)/,
  );
});

test("cluster-to-toml: a cluster that carries an edge is refused, naming what to write instead", () => {
  const c = richCluster();
  c.edges = [{ from: "alice", to: "bob", appProtocol: "art.http", transport: "" }];
  assert.throws(
    () => clusterToToml(c),
    /the cluster carries 1 edge\(s\), which are retired: write each as a \[\[connections\]\] row to a port its target declares \(ADR-0069 §4\)/,
  );
});

// ── Contract 5: discriminated unions flatten to kind = "<variant>" ────────

test("cluster-to-toml: discriminated unions emit as kind = \"<variant>\" + [bundle.<variant>] sibling", () => {
  const c = richCluster();
  const t = clusterToToml(c);

  // The router bundle is { external: {...} } — must appear as
  // kind = "external" + a [bundles.external] subtable with image=.
  assert.match(t, /kind = "external"/, "external bundle must emit kind = \"external\"");
  assert.match(t, /\[bundles\.external\]/, "external bundle must have a [bundles.external] subtable");
  assert.match(t, /image = "router:0.1"/, "subtable must contain the payload fields");

  // The tool bundle is { workerd: {...} }: its host, its env rows, and no
  // field at its default (the retired entryPoint among them).
  assert.match(t, /kind = "workerd"/, "workerd bundle must emit kind = \"workerd\"");
  assert.match(t, /\[bundles\.workerd\]\nhost = "router"\n\n\[\[bundles\.workerd\.env\]\]\nconnection = "router"\nname = "ROUTER"\n/);
  // Its port has no number, and none is written.
  assert.match(t, /\[\[bundles\.ports\]\]\nappProtocol = "art\.http"\nexpose = "cluster"\nname = "fetch"\n\n/);
});

test("cluster-to-toml: omits bundle schema defaults while preserving semantic roundtrip", async () => {
  const c = minimalCluster();
  c.bundles[0] = {
    ...c.bundles[0],
    description: "",
    holdsCredential: [],
    workerdServiceName: "",
    hypervisorRationale: "",
    perTenant: false,
    kind: {
      external: {
        image: "alpha:0.1",
        ipcSocket: "/run/alpha.sock",
        httpPort: 0,
        args: [],
        env: [],
        entryPoint: "",
        executionMode: "",
      },
    },
  };

  const t = clusterToToml(c);

  assert.match(t, /\[\[bundles\]\]/, "bundle row must still be emitted");
  assert.match(t, /name = "alpha"/, "bundle identity must remain explicit");
  assert.match(t, /tier = "cluster"/, "bundle tier must remain explicit");
  assert.match(t, /kind = "external"/, "bundle kind must remain explicit");
  assert.match(t, /image = "alpha:0\.1"/, "external image must remain explicit");
  assert.match(t, /ipcSocket = "\/run\/alpha\.sock"/, "external ipcSocket must remain explicit");

  assert.ok(!t.includes("description"), "empty description must not emit boilerplate");
  assert.ok(!t.includes("holdsCredential"), "empty holdsCredential[] must not emit boilerplate");
  assert.ok(!t.includes("hypervisorRationale"), "empty hypervisorRationale must not emit boilerplate");
  assert.ok(!t.includes("workerdServiceName"), "empty workerdServiceName must not emit boilerplate");
  assert.ok(!t.includes("perTenant"), "perTenant=false must not emit boilerplate");
  assert.ok(!t.includes("args"), "empty external args[] must not emit boilerplate");
  assert.ok(!t.includes("env"), "empty external env[] must not emit boilerplate");
  assert.ok(!t.includes("httpPort"), "external httpPort=0 must not emit boilerplate");
  assert.ok(!t.includes('image = ""'), "empty external image must not emit boilerplate");

  const reparsed = await parseTomlToCluster(t);
  assert.deepEqual(
    ClusterSchema.parse(reparsed),
    ClusterSchema.parse(c),
    "parser defaults must restore omitted schema-default bundle fields",
  );
});

test("cluster-to-toml: omits empty confinement leaves inside a non-empty policy", async () => {
  const c = minimalCluster();
  c.bundles[0].perTenant = false;
  c.bundles[0].confinement = {
    fs: { allow: [{ path: "/workspace", mode: "rw" }] },
    network: { allowHosts: [] },
    port: { bind: 7532, address: "" },
    credentialSource: "",
  };

  const t = clusterToToml(c);
  assert.match(t, /path = "\/workspace"/);
  // Value, not rendering — this test is about which confinement LEAVES survive
  // canonicalization, not how the serializer renders an integer. Asserting
  // `bind = 7_532` coupled it to smol-toml's thousand-separator, so a library
  // swap failed a test that has nothing to do with libraries.
  assert.equal(parseToml(t).bundles[0].confinement.port.bind, 7532);
  assert.ok(!t.includes("credentialSource"), "empty credentialSource must stay implicit");
  assert.ok(!t.includes("allowHosts"), "empty network allow-list must stay implicit");
  assert.ok(!t.includes('address = ""'), "empty bind address must stay implicit");

  const reparsed = await parseTomlToCluster(t);
  assert.deepEqual(ClusterSchema.parse(reparsed), ClusterSchema.parse(c));
});

// ── Contract 7: TOML → cluster.ts → TOML is byte-equal ────────────────────

test("roundtrip: canonical TOML → cluster object → canonical TOML produces byte-equal output", async () => {
  const c = richCluster();
  const t1 = clusterToToml(c);
  const obj = await parseTomlToCluster(t1);
  const t2 = clusterToToml(obj);
  assert.equal(t2, t1, "canonical roundtrip must be byte-equal");
});

// ── Contract 8: cluster.ts → TOML → cluster.ts is semantically equivalent ──

test("roundtrip: cluster object → TOML → cluster object is semantically equivalent (zod-validated identical shape)", async () => {
  const c = richCluster();
  const t = clusterToToml(c);
  const back = await parseTomlToCluster(t);

  // Both shapes pass ClusterSchema.
  const a = ClusterSchema.parse(c);
  const b = ClusterSchema.parse(back);

  // After zod-parse, the structural shape must be identical.
  assert.deepEqual(b, a, "roundtrip must preserve all data faithfully");
});

// ── Contract 9: duplicate bundle names rejected ──────────────────────────

test("toml-to-cluster: rejects TOML with duplicate bundle names", async () => {
  const bad = `
[metadata]
name = "test"
version = "0.0.1"

[[bundles]]
name = "twin"
description = "first"
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
kind = "external"
[bundles.external]
image = "twin:0.1"
ipcSocket = "/twin1.sock"
httpPort = 0
args = []
env = []

[[bundles]]
name = "twin"
description = "second — duplicate name"
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
kind = "external"
[bundles.external]
image = "twin:0.2"
ipcSocket = "/twin2.sock"
httpPort = 0
args = []
env = []

`;
  await assert.rejects(
    () => parseTomlToCluster(bad),
    (err) => /bundle name "twin" is declared more than once/.test(err.message),
    "expected duplicate-bundle-name rejection citing the collision",
  );
});

// ── Contract 9a: an operator's image is a reference cloister reads ───────

// An image was trimmed and split at its last ":" and "@" wherever it was read,
// so one Docker refuses reached the registry probe and the compose file.
test("toml-to-cluster: an operator's image Docker refuses, or whose digest is not sha256, is refused as written, naming each bundle", async () => {
  const bundle = (name, image) => `
[[bundles]]
name = "${name}"
description = "${name}"
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
kind = "external"
[bundles.external]
image = ${JSON.stringify(image)}
ipcSocket = "/${name}.sock"
httpPort = 0
args = []
env = []
`;
  const cluster = (...bundles) => `
[metadata]
name = "test"
version = "0.0.1"
${bundles.join("")}`;
  const SPACED = " ghcr.io/acme/db:1";
  const EMPTY_COMPONENT = "ghcr.io/acme//db:1";
  const SHA512 = `ghcr.io/acme/db@sha512:${"a".repeat(128)}`;
  await assert.rejects(
    () => parseTomlToCluster(cluster(bundle("a", SPACED), bundle("b", "ghcr.io/acme/db:1"), bundle("c", EMPTY_COMPONENT), bundle("d", SHA512))),
    (err) => err.message === [
      `bundle "a" [bundles.external] image ${JSON.stringify(SPACED)} ${imageRefProblem(SPACED)} (ADR-0083 §2)`,
      `bundle "c" [bundles.external] image ${JSON.stringify(EMPTY_COMPONENT)} ${imageRefProblem(EMPTY_COMPONENT)} (ADR-0083 §2)`,
      `bundle "d" [bundles.external] image ${JSON.stringify(SHA512)} ${imageRefProblem(SHA512)} (ADR-0083 §2)`,
    ].join("\n"),
  );
  // An image Docker reads is read, and so is none, which the inputs decide.
  const read = await parseTomlToCluster(cluster(
    bundle("a", `ghcr.io/acme/db:1@sha256:${"a".repeat(64)}`),
    bundle("b", "dolt-grpc-demo/dolt:dev"),
    bundle("c", ""),
  ));
  assert.deepEqual(read.bundles.map((b) => b.kind.external.image), [`ghcr.io/acme/db:1@sha256:${"a".repeat(64)}`, "dolt-grpc-demo/dolt:dev", ""]);
});

// ── Contract 10: an env row's name is declared once per bundle ───────────

test("toml-to-cluster: rejects TOML with an env row declared twice on one bundle", async () => {
  // The name a wire's source read its address under was unique per source.
  // It is an env row now (ADR-0075 §9), and a bundle declares each name once.
  const bad = `
[metadata]
name = "test"
version = "0.0.1"

[[bundles]]
name = "alpha"
tier = "cluster"
kind = "external"

[bundles.external]
image = "alpha:0.1"

[[bundles.external.env]]
name = "DUPED"
connection = "beta"

[[bundles.external.env]]
name = "DUPED"
value = "1"

[[bundles]]
name = "beta"
tier = "cluster"
kind = "external"

[bundles.external]
image = "beta:0.1"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[connections]]
from = "alpha"
name = "beta"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "beta"
port = "http"

`;
  await assert.rejects(
    () => parseTomlToCluster(bad),
    /bundle "alpha" env "DUPED" is declared more than once: a variable has one value, so declare it once/,
  );
});

// ── Contract 11: empty cluster roundtrips deterministically ──────────────

test("roundtrip: empty bundles/connections arrays are byte-equal across roundtrip (TOML hoists them per spec — known artifact, documented in ADR-0025 §Canonicalization)", async () => {
  const empty = {
    metadata: { name: "empty", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [], // ADR-0026 / cloister-cf7a3b Phase 1a — required schema field
    routes: [], // cloister-345ad1 / ADR-0031 Phase 2 — required schema field
    gateway: EMPTY_GATEWAY, // cloister-c919d7 / ADR-0031 Phase 4a — required schema field
    inspect: EMPTY_INSPECT,
    edges: [], // retired (ADR-0069 §4): always empty
    connections: [], // ADR-0069 / cloister-991e65 — schema default
    storage: { doStoragePath: "" }, // retired (ADR-0078 §4): the schema default, never written
  };
  const t1 = clusterToToml(empty);
  const back = await parseTomlToCluster(t1);
  const t2 = clusterToToml(back);
  assert.equal(t2, t1, "empty-cluster canonical form must be byte-stable");
  // Confirm zod validates the parsed-back shape too.
  const validated = ClusterSchema.parse(back);
  assert.deepEqual(validated, empty);
});

// ── Contract 12: a skill row names one directory, once, with a pin a run computes ──
//
// ADR-0061. A run reads each declared skill from the harness's skills
// directory by its name and compares its digest with the pin, so a row no run
// can satisfy is refused when the declaration is read, not by every run.

const SKILLS_BASE = `[metadata]
name = "skills"
version = "0.0.1"
`;
const PIN = `sha256:${"0123456789abcdef".repeat(4)}`;
const skillRow = (name, digest) => `\n[[gateway.skills]]\nname = ${JSON.stringify(name)}\ndigest = ${JSON.stringify(digest)}\n`;

test("[[gateway.skills]]: a row pinned or unpinned round-trips byte-stable", async () => {
  const cluster = await parseTomlToCluster(SKILLS_BASE + skillRow("pr-board", PIN) + skillRow("drafts", ""));
  assert.deepEqual(cluster.gateway.skills, [{ name: "pr-board", digest: PIN }, { name: "drafts", digest: "" }]);
  const canonical = clusterToToml(cluster);
  assert.equal(clusterToToml(await parseTomlToCluster(canonical)), canonical);
});

test("[[gateway.skills]]: a name declared twice is refused, whatever each row pins", async () => {
  for (const second of [PIN, ""]) {
    await assert.rejects(
      () => parseTomlToCluster(SKILLS_BASE + skillRow("pr-board", PIN) + skillRow("pr-board", second)),
      /\[\[gateway\.skills\]\] name "pr-board" is declared more than once — a skill is one directory, admitted by one row with one pin/,
    );
  }
});

test("[[gateway.skills]]: a name that is no entry of a directory is refused", async () => {
  for (const name of ["", ".", "..", "a/b", "/abs", "a\u0000b"]) {
    await assert.rejects(
      () => parseTomlToCluster(SKILLS_BASE + skillRow(name, "")),
      /names no directory: a skill is one entry of the harness's skills directory/,
      `name ${JSON.stringify(name)}`,
    );
  }
  // A row that names nothing at all is the empty name, refused the same way.
  await assert.rejects(
    () => parseTomlToCluster(`${SKILLS_BASE}\n[[gateway.skills]]\ndigest = ""\n`),
    /\[\[gateway\.skills\]\] name "" names no directory/,
  );
});

test("[[gateway.skills]]: a pin that is not the digest a run computes is refused", async () => {
  const hex = "0123456789abcdef".repeat(4);
  for (const digest of ["sha256:00", `SHA256:${hex}`, `sha256:${hex.toUpperCase()}`, hex, `sha512:${hex}`, `sha256:${hex} `]) {
    await assert.rejects(
      () => parseTomlToCluster(SKILLS_BASE + skillRow("pr-board", digest)),
      /\[\[gateway\.skills\]\] "pr-board" digest .* is no digest a run computes/,
      `digest ${JSON.stringify(digest)}`,
    );
  }
});

test("[[gateway.skills]]: the canonical writer refuses a row that names no skill, rather than leaving it out", () => {
  const cluster = {
    metadata: { name: "skills", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: { ...EMPTY_GATEWAY, skills: [{ name: "", digest: PIN }] },
    inspect: EMPTY_INSPECT,
    edges: [],
    connections: [],
    storage: { doStoragePath: "" },
  };
  assert.throws(() => clusterToToml(cluster), /clusterToToml: a \[\[gateway\.skills\]\] row names no skill/);
});

// ── cloister-fe891f: generation canonicalizes operator-edited TOML ──
//
// Spec: the generation transaction parses the operator's cluster.toml and
// renders its canonical form before committing any projection. The two pure
// directions below prove that canonicalization remains a fixed point without
// giving Taskfile ownership of their ordering.

const NON_CANONICAL_TOML = `
[metadata]
name = "fe891f-test"
version = "0.0.1"

[[bundles]]
description = "fe891f probe — non-canonical formatting"
holdsCredential = []
hypervisorRationale = ""
kind = "external"
name = "probe"
tier = "cluster"
workerdServiceName = ""

  [bundles.external]
  args = []
  env = []
  httpPort = 9999
  image = "probe:0.1"
  ipcSocket = "/run/probe.sock"

`;

let chainPasses = 0;

/**
 * One pass of the pipeline through the module it renders: cluster.toml → a
 * cluster.ts → the Cluster that module exports → canonical cluster.toml.
 */
async function runChain(workDir, tomlPath) {
  // Forward: parse cluster.toml → render cluster.ts, as gen/cluster-ts.mjs
  // does. Each pass writes a file of its own: a module is loaded once per
  // path, so a second pass through one path would read the first pass's value.
  const tsPath = resolve(workDir, `cluster.${++chainPasses}.ts`);
  writeFileSync(tsPath, renderClusterTs(await parseTomlToCluster(readFileSync(tomlPath, "utf8"))));
  // Reverse: the Cluster the rendered module exports → canonical cluster.toml
  // (overwriting the input). The module is generated TypeScript, which Node
  // loads by itself.
  const { cluster } = await import(pathToFileURL(tsPath).href);
  writeFileSync(tomlPath, clusterToToml(cluster));
}

test("cloister-fe891f: chained workflow canonicalizes non-canonical operator-edited TOML in one pass", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "fe891f-"));
  const tomlPath = resolve(tmp, "cluster.toml");

  try {
    writeFileSync(tomlPath, NON_CANONICAL_TOML);

    // A single forward/reverse pass models the CLI generation transaction.
    await runChain(tmp, tomlPath);

    const afterChain = readFileSync(tomlPath, "utf8");

    // 1. The chain rewrote the file (operator's non-canonical input
    //    was normalized).
    assert.notEqual(
      afterChain,
      NON_CANONICAL_TOML,
      "chain must rewrite operator-edited TOML to canonical form",
    );

    // 2. The integer survives canonicalization with its VALUE intact.
    //
    // This used to assert `httpPort = 9_999` — the thousand-separator
    // smol-toml happened to render. That pinned a LIBRARY ARTIFACT as if it
    // were the contract, and its own comment gave the library as the reason
    // ("per smol-toml thousand-separator behavior"), which is a
    // characterization test wearing a specification's clothes. Swapping to
    // smol-toml (maintained; @iarna's last release was 2023) failed it, and
    // the failure said nothing about correctness — 8787 and 8_787 are the same
    // number, and a port rendered as "8,787" is the WORSE of the two to put in
    // front of an operator.
    //
    // What this test is actually for is named in its title: the chain
    // canonicalizes operator-edited TOML in one pass. So assert the property —
    // the value round-trips — not the rendering. Assertion 3 below already
    // pins the stronger, format-independent half (canonical is a fixed point),
    // which is what makes the old assertion redundant as well as brittle.
    assert.equal(
      parseToml(afterChain).bundles[0].external.httpPort,
      9999,
      "the port's VALUE must survive canonicalization, however it is rendered",
    );

    // 3. Second chain pass is a no-op (canonical is the fixed point).
    await runChain(tmp, tomlPath);
    const afterSecondChain = readFileSync(tomlPath, "utf8");
    assert.equal(
      afterSecondChain,
      afterChain,
      "canonical TOML must be a fixed point of the chain (second pass = no-op)",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Taskfile cluster:toml delegates the whole transaction to the product CLI", () => {
  // The CLI transaction now owns both directions and every projection. Task is
  // only an alias, so there cannot be a second shell-authored generation order.
  const task = taskGraph(REPO_ROOT).get("cluster:toml");
  assert.ok(task, "a Taskfile must declare cluster:toml");
  assert.ok(
    task.cmds.some((cmd) => /node bin\/cloister\.mjs cluster generate --dir \./.test(cmd)),
    "cluster:toml must delegate to cloister cluster generate",
  );
  for (const cmd of task.cmds) {
    assert.doesNotMatch(
      cmd,
      /toml-to-cluster\.mjs|cluster-to-toml\.mjs|emit-gateway\.mjs|emit-compose\.mjs/,
      "Task must not recreate the CLI's generation pipeline",
    );
  }
});

test("Taskfile cluster drift gates delegate to the CLI's no-write check", () => {
  const graph = taskGraph(REPO_ROOT);
  for (const taskName of [
    "cluster:toml:roundtrip",
    "cluster:emit:check-drift",
  ]) {
    const task = graph.get(taskName);
    assert.ok(task, `a Taskfile must declare ${taskName}`);
    assert.ok(
      task.cmds.some((cmd) => /node bin\/cloister\.mjs cluster generate --check --dir \./.test(cmd)),
      `${taskName} must delegate to cloister cluster generate --check`,
    );
    for (const cmd of task.cmds) {
      assert.doesNotMatch(
        cmd,
        /(?:toml-to-cluster|cluster-to-toml|emit-gateway|emit-compose)\.mjs/,
        `${taskName} must not recreate a projection check outside the CLI`,
      );
    }
  }
});

// ── cloister-cf7a3b Phase 1a: [inputs.*] schema lands in bidi pipeline ───

test("inputs: TOML [inputs.<name>] table roundtrips to InputSpec[] and back to byte-equal canonical TOML", async () => {
  const { parseTomlToCluster, renderClusterTs } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");

  // Inline TOML fixture covering: ref-only (no version), version-pinned,
  // digest-pinned (defense-in-depth), dev-loop `from` override, and the
  // lego-blocks provides/requires capability declarations.
  const tomlIn = `
[metadata]
name    = "inputs-fixture"
version = "0.0.1"

[[bundles]]
name                = "router"
description         = "self-loop"
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "router:0.1"
  ipcSocket = "/run/r.sock"
  httpPort  = 0
  args      = []
  env       = []

[inputs.rosary]
ref      = "io.github.jamestexas/rosary"
version  = "0.1.0"
provides = ["cloister/mcp-tool/v1"]
requires = ["cloister/credential-isolation/v1"]

[inputs.python-tools]
ref      = "skills.sh/python"
version  = "1.0.0"
digest   = "sha256:deadbeef"
provides = ["cloister/skill/v1", "cloister/python-runtime/v1"]

[inputs.local-dev]
ref     = "io.github.jamestexas/mache"
version = "0.3.0"
from    = "file:///abs/path/to/mache"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.inputs.length, 3, "expected 3 inputs after unflatten");
  const byName = Object.fromEntries(parsed.inputs.map((i) => [i.name, i]));
  assert.equal(byName.rosary.ref, "io.github.jamestexas/rosary");
  assert.equal(byName.rosary.version, "0.1.0");
  assert.deepEqual(byName.rosary.provides, ["cloister/mcp-tool/v1"]);
  assert.deepEqual(byName.rosary.requires, ["cloister/credential-isolation/v1"]);
  assert.equal(byName["python-tools"].digest, "sha256:deadbeef");
  assert.equal(byName["local-dev"].from, "file:///abs/path/to/mache");

  // Reverse leg: cluster object → canonical TOML. Two stringifications
  // produce byte-identical bytes (existing deterministic-emit property
  // extends to inputs).
  const t1 = clusterToToml(parsed);
  const t2 = clusterToToml(parsed);
  assert.equal(t1, t2, "cluster-to-toml emit must be deterministic");

  // The emitted TOML carries the three [inputs.<name>] table headers.
  // Substring checks (not regex) so the intent is plain — we're
  // asserting these exact strings appear, nothing fancier.
  assert.ok(t1.includes("[inputs.rosary]"),       "missing [inputs.rosary] header");
  assert.ok(t1.includes("[inputs.python-tools]"), "missing [inputs.python-tools] header");
  assert.ok(t1.includes("[inputs.local-dev]"),    "missing [inputs.local-dev] header");

  // Forward leg is idempotent: parsing the emitted TOML returns the
  // same cluster shape (this is the load-bearing roundtrip property +
  // also implicitly proves "empty fields omitted" — if cluster-to-toml
  // emitted `digest = ""` for the rosary input, parseTomlToCluster
  // would happily re-parse it back, so the deepEqual is the real test).
  const reparsed = await parseTomlToCluster(t1);
  assert.deepEqual(reparsed.inputs, parsed.inputs, "inputs must round-trip identity");

  // renderClusterTs handles the inputs field (no crash); structural
  // check on the rendered body — re-import via dynamic eval would be
  // overkill, so we assert presence of the field via plain substring.
  const tsBody = renderClusterTs(parsed);
  assert.ok(tsBody.includes('"inputs"'), "rendered TS body must serialize the inputs field");
  // Same body re-parsed as JSON (after stripping the TS wrapper) round-trips
  // the inputs structurally.
  const jsonBody = tsBody
    .replace(/^[\s\S]*export const cluster: Cluster = /, "")
    .replace(/ as const;\s*$/, "");
  const reparsedFromTs = JSON.parse(jsonBody);
  assert.deepEqual(reparsedFromTs.inputs, parsed.inputs);
});

test("inputs: cluster.toml with NO [inputs.*] tables parses to empty inputs array (back-compat)", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const tomlIn = `
[metadata]
name    = "no-inputs"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "alpha:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.deepEqual(parsed.inputs, [], "missing [inputs] table → empty array");
});

test("inputs: empty inputs array omits the [inputs] section from emitted TOML (back-compat)", async () => {
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");
  const cluster = {
    metadata: { name: "no-inputs", version: "0.0.1" },
    bundles: [
      {
        name: "alpha", description: "", tier: "cluster",
        holdsCredential: [], workerdServiceName: "", hypervisorRationale: "",
        kind: { external: { image: "a:0.1", ipcSocket: "/run/a", httpPort: 0, args: [], env: [] } },
      },
    ],
    wires: [],
    inputs: [],
    routes: [],
    gateway: EMPTY_GATEWAY,
    inspect: EMPTY_INSPECT,
  };
  const toml = clusterToToml(cluster);
  // Substring check, not regex. The contract: any "[inputs" header
  // would be a sign we emitted a stray section for an empty list.
  assert.ok(!toml.includes("[inputs"), "empty inputs[] must NOT emit a [inputs] table");
});

// ── cloister-05334b (P1 of LLO arc): urlBinding + serviceBinding on InputSpec ──
//
// The transport-binding hints thread through to [[generatedBackends]] rows in
// cluster.lock.toml when the resolved input carries _meta.art.cloister/v1
// (or when the heuristic fallback fires). `cloister cluster generate` then
// adds the generated mcpProxy backend, with those bindings, to the gateway's
// declaration (cli/lib/cluster/emit-gateway.mjs). Schema add: append-only ordinals @7 / @8 on
// InputSpec per ADR-0004 schema-evolution rules.

test("inputs: urlBinding + serviceBinding round-trip through cluster.toml (populated)", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");
  const tomlIn = `
[metadata]
name    = "with-bindings"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "alpha:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[inputs.llo]
ref            = "github://agentic-research/ley-line-open@main"
version        = "0.4.5"
urlBinding     = "LLO_MCP_URL"
serviceBinding = "LSP_MCP"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.inputs.length, 1);
  assert.equal(parsed.inputs[0].urlBinding, "LLO_MCP_URL", "urlBinding must thread through the parse");
  assert.equal(parsed.inputs[0].serviceBinding, "LSP_MCP", "serviceBinding must thread through the parse");

  // Forward then reverse leg — round-trip preserves the bindings.
  const emitted = clusterToToml(parsed);
  assert.ok(emitted.includes('urlBinding = "LLO_MCP_URL"'), "emitted TOML must carry urlBinding");
  assert.ok(emitted.includes('serviceBinding = "LSP_MCP"'), "emitted TOML must carry serviceBinding");

  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.inputs, parsed.inputs, "binding hints must round-trip identity");
});

test("inputs: omitting urlBinding + serviceBinding parses to empty strings (back-compat)", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");
  const tomlIn = `
[metadata]
name    = "no-bindings"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "alpha:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[inputs.bare]
ref = "file:///tmp/foo"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.inputs.length, 1);
  // Defaults: empty strings (canonical "unspecified" shape).
  assert.equal(parsed.inputs[0].urlBinding, "");
  assert.equal(parsed.inputs[0].serviceBinding, "");

  // Reverse leg must NOT emit empty-string bindings (canonicalization
  // drops empty fields so operators see only what they set).
  const emitted = clusterToToml(parsed);
  assert.ok(!emitted.includes("urlBinding"), "empty urlBinding must NOT appear in canonical TOML");
  assert.ok(!emitted.includes("serviceBinding"), "empty serviceBinding must NOT appear in canonical TOML");
});

test("inputs: zod strict-mode ACCEPTS urlBinding + serviceBinding (P5 follow-up — was previously a reject)", async () => {
  // Before this bead, the `.strict()` ClusterSchema rejected unknown
  // keys on InputSpec, so the resolver couldn't thread urlBinding /
  // serviceBinding from [inputs.*] through the bidi pipeline. This
  // test pins the fix.
  const { ClusterSchema } = await import("../../../src/generated/cluster.zod.ts");
  const sample = {
    metadata: { name: "x", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [{
      name: "llo", ref: "x", version: "1", digest: "", from: "",
      provides: [], requires: [],
      urlBinding: "LLO_MCP_URL", serviceBinding: "LSP_MCP",
      // Retired ordinal, name-only change (cloister-553c39 / ADR-0004).
      requiresSessionRetired: false,
      tenancy: { mode: "", workerdId: "", trustedTier: false, sharesWorkerdWith: [], host: "", sharesHostWith: [] },
      // ADR-0051. This fixture hand-builds a CURRENT-shape cluster object and
      // feeds it straight to zod, so it carries every field the schema has.
      // Backward compatibility for OLD documents lives one layer up, in
      // parseTomlToCluster's normalizers — verified separately: a cluster.toml
      // with no [inputs.*.connection] parses and defaults to
      // `{transport: {unset: null}}`.
      connection: { transport: { unset: null }, socketPath: "", vaultSlice: "" },
      // ADR-0041. Empty ⇒ fail closed on an unresolvable OCI digest; this
      // fixture is current-shape, so it carries the field explicitly.
      mutableTagReason: "",
    }],
    routes: [], // cloister-345ad1 / ADR-0031 Phase 2 — required schema field
    gateway: EMPTY_GATEWAY, // cloister-c919d7 / ADR-0031 Phase 4a — required schema field
    inspect: EMPTY_INSPECT,
    edges: [], // retired (ADR-0069 §4): always empty
  };
  const out = ClusterSchema.parse(sample);
  assert.equal(out.inputs[0].urlBinding, "LLO_MCP_URL");
  assert.equal(out.inputs[0].serviceBinding, "LSP_MCP");
});

// ── ADR-0030 §A5 / cloister-0e3004 — tenancy on InputSpec roundtrip ────

test("inputs: tenancy block roundtrips byte-identically through cluster.toml (ADR-0030 §A5)", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");

  const tomlIn = `
[metadata]
name    = "tenancy-roundtrip"
version = "0.0.1"

[[bundles]]
name                = "router"
description         = "self-loop"
tier                = "hypervisor"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = "fixture: a host that inputs run in"
kind                = "external"
  [bundles.external]
  image     = "router:0.1"
  ipcSocket = "/run/r.sock"
  httpPort  = 0
  args      = []
  env       = []

[inputs.notme]
ref     = "github://agentic-research/notme"
version = "0.1.0"
  [inputs.notme.tenancy]
  host           = "router"
  trustedTier    = true
  sharesHostWith = ["signet"]

[inputs.signet]
ref     = "github://agentic-research/signet"
version = "0.1.0"
  [inputs.signet.tenancy]
  host        = "router"
  trustedTier = true

[inputs.mache]
ref     = "github://agentic-research/mache"
version = "0.8.0"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  // notme tenancy: every field a file may write
  const notme = parsed.inputs.find((i) => i.name === "notme");
  assert.equal(notme.tenancy.host, "router");
  assert.equal(notme.tenancy.trustedTier, true);
  assert.deepEqual(notme.tenancy.sharesHostWith, ["signet"]);
  // mache writes no tenancy, and no bundle has its name: it runs outside the
  // cluster, and every field is its default.
  const mache = parsed.inputs.find((i) => i.name === "mache");
  assert.equal(mache.tenancy.host, "");
  assert.equal(mache.tenancy.trustedTier, false);
  assert.deepEqual(mache.tenancy.sharesHostWith, []);
  // The withheld keys parse to their empty defaults and are written by no one.
  assert.equal(notme.tenancy.mode, "");
  assert.equal(notme.tenancy.workerdId, "");
  assert.deepEqual(notme.tenancy.sharesWorkerdWith, []);
  // Roundtrip preserves the populated tenancy declarations.
  const t1 = clusterToToml(parsed);
  const reparsed = await parseTomlToCluster(t1);
  assert.deepEqual(reparsed.inputs, parsed.inputs, "tenancy must roundtrip");
  // Reverse leg is deterministic.
  const t2 = clusterToToml(parsed);
  assert.equal(t1, t2, "cluster-to-toml must be deterministic with tenancy");
});

test("inputs: omitting tenancy parses to all-empty TenancySpec (back-compat)", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const tomlIn = `
[metadata]
name = "no-tenancy"
version = "0.0.1"

[[bundles]]
name = "x"
description = "x"
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
kind = "external"
  [bundles.external]
  image = "x:0.1"
  ipcSocket = "/x.sock"
  httpPort = 0
  args = []
  env = []

[inputs.legacy]
ref = "x"
version = "0.1.0"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  const legacy = parsed.inputs.find((i) => i.name === "legacy");
  // Pre-ADR-0030 cluster.toml continues to parse; tenancy block defaults
  // to all-empty (resolver inherits server.json defaults).
  assert.deepEqual(legacy.tenancy, {
    mode: "",
    workerdId: "",
    trustedTier: false,
    sharesWorkerdWith: [],
    host: "",
    sharesHostWith: [],
  });
});

// ── cloister-345ad1 / ADR-0031 Phase 2 — [[routes]] bidi round-trip ─────
//
// The Route discriminated union has 11 variants. Operators write routes
// in `cluster.toml` using the TOML-flat shape:
//
//   [[routes]]
//   path = "/health"
//   kind = "health"
//
//   [[routes]]
//   path = "/identity"
//   kind = "serviceBindingProxy"
//     [routes.serviceBindingProxy]
//     binding = "NOTME"
//     stripPrefix = "/identity"
//
// The bidi pipeline un-flattens this to the zod-nested form
// (`kind: { health: null }` for void variants;
// `kind: { serviceBindingProxy: {...} }` for payload variants), and the
// canonicalizer reverses on emit. Round-trip preserves every variant +
// payload field, deterministically.

test("routes: void variant (health) round-trips through TOML", async () => {
  const tomlIn = `
[metadata]
name    = "routes-void"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/health"
kind = "health"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.routes.length, 1, "expected 1 route after unflatten");
  assert.equal(parsed.routes[0].path, "/health");
  assert.deepEqual(parsed.routes[0].kind, { health: null });

  const emitted = clusterToToml(parsed);
  assert.ok(emitted.includes("[[routes]]"), "emitted TOML must carry [[routes]]");
  assert.ok(emitted.includes('path = "/health"'));
  assert.ok(emitted.includes('kind = "health"'));
  // Void variant has NO [routes.health] subtable.
  assert.ok(!emitted.includes("[routes.health]"), "void variant must NOT emit a subtable");

  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.routes, parsed.routes, "void route must round-trip identity");
});

test("routes: serviceBindingProxy variant (payload) round-trips through TOML", async () => {
  const tomlIn = `
[metadata]
name    = "routes-sbp"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/identity"
kind = "serviceBindingProxy"
  [routes.serviceBindingProxy]
  binding      = "NOTME"
  stripPrefix  = "/identity"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.routes.length, 1);
  assert.equal(parsed.routes[0].path, "/identity");
  // The schema keeps the retired upstreamHost for its ordinal, at "".
  assert.deepEqual(parsed.routes[0].kind, {
    serviceBindingProxy: {
      binding: "NOTME",
      upstreamHost: "",
      stripPrefix: "/identity",
    },
  });

  // Round-trip the payload variant. The file leaves the retired key out.
  const emitted = clusterToToml(parsed);
  assert.equal(emitted.includes("upstreamHost"), false);
  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.routes, parsed.routes, "payload route must round-trip identity");

  // A value is refused by the parser, and by the writer when a cluster
  // built some other way carries one (ADR-0075 §18).
  await assert.rejects(
    parseTomlToCluster(tomlIn.replace('stripPrefix  = "/identity"', () => 'stripPrefix  = "/identity"\n  upstreamHost = "notme-bot"')),
    /route "\/identity" sets upstreamHost, which is retired: nothing read it\. A request through the binding names the authority the gateway's host dials\. Remove upstreamHost \(ADR-0075 §18\)/,
  );
  const carrying = { ...parsed, routes: [{ ...parsed.routes[0], kind: { serviceBindingProxy: { ...parsed.routes[0].kind.serviceBindingProxy, upstreamHost: "notme-bot" } } }] };
  assert.throws(() => clusterToToml(carrying), /clusterToToml: route "\/identity" carries upstreamHost, which is retired/);
});

test("routes: mcp variant with durableObject + mcpProxy backends round-trips", async () => {
  const tomlIn = `
[metadata]
name    = "routes-mcp"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/mcp"
kind = "mcp"

  [[routes.mcp.backends]]
  name          = "bead"
  handlesPrefix = "bead_"
  kind          = "durableObject"
    [routes.mcp.backends.durableObject]
    binding = "BEAD_STORE"
    keyArg  = "repo"
    tools   = []

  [[routes.mcp.backends]]
  name          = "mache"
  handlesPrefix = "mache_"
  kind          = "mcpProxy"
    [routes.mcp.backends.mcpProxy]
    urlBinding      = "MACHE_MCP_URL"
    serviceBinding  = "MACHE_MCP"
    tools           = []
    dynamicTools    = true
    stripPrefix     = "mache_"
    requiresSession = true
    protocolMode    = "next"
    claims          = []
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.routes.length, 1);
  assert.equal(parsed.routes[0].path, "/mcp");
  const mcp = parsed.routes[0].kind.mcp;
  assert.ok(mcp, "mcp payload must be present");
  assert.equal(mcp.backends.length, 2);
  assert.equal(mcp.backends[0].name, "bead");
  assert.deepEqual(mcp.backends[0].kind.durableObject, {
    binding: "BEAD_STORE",
    keyArg: "repo",
    tools: [],
  });
  assert.equal(mcp.backends[1].name, "mache");
  assert.equal(mcp.backends[1].kind.mcpProxy.urlBinding, "MACHE_MCP_URL");
  assert.equal(mcp.backends[1].kind.mcpProxy.serviceBinding, "MACHE_MCP");
  assert.equal(mcp.backends[1].kind.mcpProxy.dynamicTools, true);
  assert.equal(mcp.backends[1].kind.mcpProxy.requiresSession, true);
  assert.equal(mcp.backends[1].kind.mcpProxy.protocolMode, "next");
  // The schema keeps the retired protocolModeRetired for its ordinal, at "".
  assert.equal(mcp.backends[1].kind.mcpProxy.protocolModeRetired, "");

  // The file leaves the retired key out.
  const emitted = clusterToToml(parsed);
  assert.equal(emitted.includes("protocolModeRetired"), false);
  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.routes, parsed.routes, "mcp route must round-trip identity");

  // A mode the schema's ProtocolMode does not hold is refused, the empty
  // text among them, which the proxy once read as "current" (ADR-0015,
  // amended 2026-12-23). The refusal is the schema's own.
  for (const mode of ["", "nxt", "Next"]) {
    const written = tomlIn.replace('protocolMode    = "next"', () => `protocolMode    = ${JSON.stringify(mode)}`);
    assert.notEqual(written, tomlIn);
    await assert.rejects(parseTomlToCluster(written), (err) => {
      assert.equal(
        err.message,
        "cluster schema validation failed:\n  - routes.0.kind.mcp.backends.1.kind.mcpProxy.protocolMode: " +
          ProtocolModeSchema.safeParse(mode).error.issues[0].message,
      );
      return true;
    });
  }
  // A cluster built some other way that carries a value for the retired key
  // is refused by the writer, rather than written to a file without it.
  const carried = structuredClone(parsed);
  carried.routes[0].kind.mcp.backends[1].kind.mcpProxy.protocolModeRetired = "next";
  assert.throws(() => clusterToToml(carried), {
    message: 'clusterToToml: backend "mache" carries protocolModeRetired, which is retired: the backend\'s mode is protocolMode (ADR-0015, amended 2026-12-23)',
  });
});

test("routes: tenantDispatch variant carries inline tenants table (ADR-0030 §A2)", async () => {
  // Per ADR-0030 §A2 / cloister-0f144c. Multi-tenant routing through
  // SNI or path-prefix dispatch. The TenantDispatchRoute class exists
  // (src/routes/tenant-dispatch.ts) and is referenced by
  // src/manifest/runtime.ts:215. This test pins the operator-facing
  // declaration shape end-to-end through the bidi pipeline.
  const tomlIn = `
[metadata]
name    = "routes-tenant-dispatch"
version = "0.0.1"

[[bundles]]
name                = "alice-bundle"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "alice:0.1"
  ipcSocket = "/run/alice.sock"
  httpPort  = 0
  args      = []
  env       = []

[[bundles]]
name                = "bob-bundle"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "bob:0.1"
  ipcSocket = "/run/bob.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/"
kind = "tenantDispatch"

  [[routes.tenantDispatch.tenants]]
  name       = "alice"
  mode       = "sni"
  matchValue = "alice.cluster.example"
  binding    = "T_ALICE"

  [[routes.tenantDispatch.tenants]]
  name       = "bob"
  mode       = "path-prefix"
  matchValue = "/t/bob"
  binding    = "T_BOB"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.routes.length, 1);
  assert.deepEqual(parsed.routes[0].kind, {
    tenantDispatch: {
      tenants: [
        { name: "alice", mode: "sni",         matchValue: "alice.cluster.example", binding: "T_ALICE" },
        { name: "bob",   mode: "path-prefix", matchValue: "/t/bob",                 binding: "T_BOB"   },
      ],
    },
  });

  const emitted = clusterToToml(parsed);
  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.routes, parsed.routes,
    "tenantDispatch route must round-trip identity (operator config + canonical form agree)");
});

test("routes: vaultProxy variant carries bundleIdName payload", async () => {
  const tomlIn = `
[metadata]
name    = "routes-vp"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/vault/proxy"
kind = "vaultProxy"
  [routes.vaultProxy]
  bundleIdName = "router"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.routes.length, 1);
  assert.deepEqual(parsed.routes[0].kind, { vaultProxy: { bundleIdName: "router" } });

  const emitted = clusterToToml(parsed);
  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.routes, parsed.routes, "vaultProxy route must round-trip identity");
});

test("routes: all void variants emit + parse correctly", async () => {
  // Every void Route.kind variant: a kind whose route serves where its kind
  // is mounted, beneath its declared path, and needs nothing else declared
  // (well-known discovery doc, disclosure, OCI v2/*, MCP registry, CA
  // bundle, identity bridge).
  const voidVariants = [
    "wellKnownInterlace",
    "disclosure",
    "wellKnownIdentityBridge",
    "ociRegistry",
    "wellKnownMcpRegistry",
    "caBundle",
  ];

  for (const variant of voidVariants) {
    const tomlIn = `
[metadata]
name    = "routes-void-${variant}"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[routes]]
path = "/sentinel/${variant}"
kind = "${variant}"
`;
    const parsed = await parseTomlToCluster(tomlIn);
    assert.equal(parsed.routes.length, 1, `${variant}: expected 1 route`);
    assert.deepEqual(
      parsed.routes[0].kind,
      { [variant]: null },
      `${variant}: void variant must parse to { ${variant}: null }`,
    );

    const emitted = clusterToToml(parsed);
    assert.ok(
      emitted.includes(`kind = "${variant}"`),
      `${variant}: emitted TOML must carry kind = "${variant}"`,
    );
    assert.ok(
      !emitted.includes(`[routes.${variant}]`),
      `${variant}: void variant must NOT emit a payload subtable`,
    );
    const reparsed = await parseTomlToCluster(emitted);
    assert.deepEqual(reparsed.routes, parsed.routes, `${variant}: must round-trip identity`);
  }
});

test("routes: empty routes array omits [[routes]] section from emitted TOML", async () => {
  // Same back-compat contract as the [inputs] section — pre-Phase-2
  // cluster.toml files don't gain a stray header for empty lists.
  const cluster = {
    metadata: { name: "no-routes", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: EMPTY_GATEWAY,
    inspect: EMPTY_INSPECT,
  };
  const toml = clusterToToml(cluster);
  assert.ok(!toml.includes("[[routes]]"), "empty routes[] must NOT emit a [[routes]] section");
});

test("routes: cluster.toml with no [[routes]] tables parses to empty routes array (back-compat)", async () => {
  const tomlIn = `
[metadata]
name    = "no-routes"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.deepEqual(parsed.routes, [], "missing [[routes]] → empty array");
});

test("routes: full repository fixture (health + fixed mounts + identity + mcp) round-trips byte-equal", async () => {
  // The richest fixture — every variant the ART default deployment uses.
  // If this passes, real `cluster.toml` migration in Commit 4 is safe.
  const cluster = {
    metadata: { name: "rich-routes", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [
      { path: "/health", kind: { health: null } },
      { path: "/.well-known/interlace/index.json", kind: { wellKnownInterlace: null } },
      { path: "/interlace/peers", kind: { disclosure: null } },
      { path: "/", kind: { wellKnownIdentityBridge: null } },
      { path: "/v2", kind: { ociRegistry: null } },
      { path: "/.well-known/mcp-registry", kind: { wellKnownMcpRegistry: null } },
      { path: "/interlace/ca-bundle", kind: { caBundle: null } },
      {
        path: "/identity",
        kind: {
          serviceBindingProxy: {
            binding: "NOTME",
            upstreamHost: "",
            stripPrefix: "/identity",
          },
        },
      },
      {
        path: "/mcp",
        kind: {
          mcp: {
            backends: [
              {
                name: "bead",
                handlesPrefix: "bead_",
                kind: {
                  durableObject: {
                    binding: "BEAD_STORE",
                    keyArg: "repo",
                    tools: [],
                  },
                },
              },
            ],
            attests: [
              { tool: "bead_close", beadId: "/id" },
              { tool: "bead_compact", beadId: "" },
            ],
          },
        },
      },
    ],
    gateway: EMPTY_GATEWAY,
    inspect: EMPTY_INSPECT,
  };
  const t1 = clusterToToml(cluster);
  const back = await parseTomlToCluster(t1);
  assert.deepEqual(back.routes, cluster.routes, "round-trip must preserve all routes");
  const t2 = clusterToToml(back);
  assert.equal(t2, t1, "rich-routes canonical form must be byte-stable");
});

test("routes: an mcp route that attests no tool's calls says nothing of them in emitted TOML", async () => {
  const cluster = {
    metadata: { name: "attests-none", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [
      {
        path: "/mcp",
        kind: {
          mcp: {
            backends: [
              { name: "bead", handlesPrefix: "bead_", kind: { durableObject: { binding: "BEAD_STORE", keyArg: "repo", tools: [] } } },
            ],
            attests: [],
          },
        },
      },
    ],
    gateway: EMPTY_GATEWAY,
    inspect: EMPTY_INSPECT,
  };
  const toml = clusterToToml(cluster);
  assert.deepEqual(Object.keys(parseToml(toml).routes[0].mcp), ["backends"]);
  assert.deepEqual((await parseTomlToCluster(toml)).routes, cluster.routes);
});

// ── cloister-c919d7 / ADR-0031 Phase 4a — [gateway] bidi round-trip ─────
//
// The `[gateway]` block carries operator-authored Gateway-level surface
// (metadata + actor + policy). The bidi pipeline must round-trip every
// field losslessly + drop empty fields on emission so the canonical
// form stays minimal.

test("gateway: TOML [gateway.metadata] + [gateway.actor] + [gateway.policy] roundtrip", async () => {
  const tomlIn = `
[metadata]
name    = "with-gateway"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[gateway.metadata]
name    = "cloister-test"
version = "0.0.1"

[gateway.actor]
fingerprint     = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
algorithm       = "ed25519"
pubkeyBinding   = "INTERLACE_MASTER_PUBKEY"
attestationRepo = ""
tunnelEndpoint  = ""

[gateway.policy]
maxCertLifetimeSeconds = 300
requireInterlock       = true
minAlgorithm           = "ed25519"
`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.gateway.metadata.name, "cloister-test");
  assert.equal(parsed.gateway.metadata.version, "0.0.1");
  assert.equal(parsed.gateway.actor.fingerprint, "sha256:" + "b".repeat(64));
  assert.equal(parsed.gateway.actor.algorithm, "ed25519");
  assert.equal(parsed.gateway.actor.pubkeyBinding, "INTERLACE_MASTER_PUBKEY");
  assert.equal(parsed.gateway.policy.maxCertLifetimeSeconds, 300);
  assert.equal(parsed.gateway.policy.requireInterlock, true);
  assert.equal(parsed.gateway.policy.minAlgorithm, "ed25519");
  assert.deepEqual(parsed.gateway.vaultProxyServices, []);

  // Forward → reverse leg: roundtrip preserves every populated field.
  const emitted = clusterToToml(parsed);
  assert.ok(emitted.includes("[gateway.metadata]"),  "emitted TOML must carry [gateway.metadata]");
  assert.ok(emitted.includes('name = "cloister-test"'), "metadata.name must round-trip");
  assert.ok(emitted.includes("[gateway.actor]"),     "emitted TOML must carry [gateway.actor]");
  assert.ok(emitted.includes('fingerprint = "' + "sha256:" + "b".repeat(64) + '"'));
  // A policy field that is the schema's default is left out, and reads back
  // as itself: 300 and ed25519 are the defaults cluster.capnp declares.
  // smol-toml reads a table as an object with no prototype.
  assert.deepEqual({ ...parseToml(emitted).gateway.policy }, { requireInterlock: true });

  // Empty fields (attestationRepo, tunnelEndpoint) are dropped from the
  // canonical emit so operators see only what they actually set.
  assert.ok(!emitted.includes('attestationRepo = ""'), "empty fields must NOT appear in canonical TOML");
  assert.ok(!emitted.includes('tunnelEndpoint = ""'), "empty fields must NOT appear in canonical TOML");

  // Second roundtrip is a fixed point.
  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.gateway, parsed.gateway, "gateway must round-trip identity");
});

test("gateway: vaultProxyServices roundtrip through cluster.toml", async () => {
  const tomlIn = `
[metadata]
name    = "with-vault-proxy-services"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

[[gateway.vaultProxyServices]]
name = "anthropic"
upstreamBaseUrl = "https://api.anthropic.com"
defaultAllowedSubs = ["sha256:harness:*"]
rateLimitPerMinute = 120
injection = "headerNamed"
  [gateway.vaultProxyServices.headerNamed]
  name = "x-api-key"

[[gateway.vaultProxyServices]]
name = "anthropic-compatible"
upstreamBaseUrl = "https://gw.example/anthropic"
defaultAllowedSubs = []
rateLimitPerMinute = 60
injection = "authorizationBearer"
`;

  const parsed = await parseTomlToCluster(tomlIn);
  assert.deepEqual(parsed.gateway.vaultProxyServices, [
    {
      name: "anthropic",
      upstreamBaseUrl: "https://api.anthropic.com",
      defaultAllowedSubs: ["sha256:harness:*"],
      rateLimitPerMinute: 120,
      injection: { headerNamed: { name: "x-api-key" } },
    },
    {
      name: "anthropic-compatible",
      upstreamBaseUrl: "https://gw.example/anthropic",
      defaultAllowedSubs: [],
      rateLimitPerMinute: 60,
      injection: { authorizationBearer: null },
    },
  ]);

  const emitted = clusterToToml(parsed);
  assert.ok(emitted.includes("[[gateway.vaultProxyServices]]"));
  assert.match(emitted, /defaultAllowedSubs = \[\s*\]/);
  assert.ok(emitted.includes('injection = "headerNamed"'));
  assert.ok(emitted.includes("[gateway.vaultProxyServices.headerNamed]"));
  assert.ok(emitted.includes('name = "x-api-key"'));
  assert.ok(emitted.includes('name = "anthropic-compatible"'));
  assert.ok(emitted.includes('injection = "authorizationBearer"'));

  const reparsed = await parseTomlToCluster(emitted);
  assert.deepEqual(reparsed.gateway.vaultProxyServices, parsed.gateway.vaultProxyServices);
});

test("gateway: cluster.toml with NO [gateway] table parses to all-empty default (back-compat)", async () => {
  const tomlIn = `
[metadata]
name    = "no-gateway"
version = "0.0.1"

[[bundles]]
name                = "alpha"
description         = ""
tier                = "cluster"
holdsCredential     = []
workerdServiceName  = ""
hypervisorRationale = ""
kind                = "external"
  [bundles.external]
  image     = "a:0.1"
  ipcSocket = "/run/a.sock"
  httpPort  = 0
  args      = []
  env       = []

`;
  const parsed = await parseTomlToCluster(tomlIn);
  // Schema requires the field; missing TOML block → canonical all-empty.
  assert.deepEqual(parsed.gateway, EMPTY_GATEWAY, "missing [gateway] → all-empty default");
});

test("gateway: empty Gateway object omits the [gateway] section from emitted TOML (back-compat)", () => {
  // Same contract as the [inputs] + [[routes]] empty-omit rules —
  // pre-Phase-4a cluster.toml files don't gain a stray header for
  // the all-empty back-compat default value.
  const cluster = {
    metadata: { name: "no-gateway-emit", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: EMPTY_GATEWAY,
    inspect: EMPTY_INSPECT,
  };
  const toml = clusterToToml(cluster);
  assert.ok(!toml.includes("[gateway"), "all-empty gateway must NOT emit a [gateway] section");
});

test("gateway: partial population (only metadata.name) emits only that subtable", () => {
  // Operator who sets only one field shouldn't see the other empty
  // subtables in the canonical form — drops to minimal surface.
  const cluster = {
    metadata: { name: "partial", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: {
      metadata: { name: "cloister-partial", version: "", metaNamespace: "" },
      actor: EMPTY_GATEWAY.actor,
      policy: EMPTY_GATEWAY.policy,
      vaultProxyServices: [],
      harnessTargets: [],
      // ADR-0061 — appended field; an empty gateway declares no skills.
      skills: [],
    },
  };
  const toml = clusterToToml(cluster);
  assert.ok(toml.includes("[gateway.metadata]"),  "populated metadata block must emit");
  assert.ok(toml.includes('name = "cloister-partial"'));
  assert.ok(!toml.includes("[gateway.actor]"),    "empty actor block must NOT emit");
  assert.ok(!toml.includes("[gateway.policy]"),   "empty policy block must NOT emit");
});

test("gateway: a policy field is written when it is not the schema's default, its type's zero included", async () => {
  // The writer once left out a lifetime of 0 and an empty algorithm, the
  // types' zeros, which the schema's defaults now read back as 300 and
  // ed25519 (ADR-0031, amended 2026-12-23).
  const withPolicy = (policy) => ({
    metadata: { name: "policy", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: { ...EMPTY_GATEWAY, metadata: { name: "cloister-policy", version: "0.0.1", metaNamespace: "" }, policy },
    inspect: EMPTY_INSPECT,
  });
  const zeros = { maxCertLifetimeSeconds: 0, requireInterlock: false, minAlgorithm: "" };
  const toml = clusterToToml(withPolicy(zeros));
  // smol-toml reads a table as an object with no prototype.
  assert.deepEqual({ ...parseToml(toml).gateway.policy }, { maxCertLifetimeSeconds: 0, minAlgorithm: "" });
  assert.deepEqual((await parseTomlToCluster(toml)).gateway.policy, zeros);

  // A policy whose every field is its default is left out whole.
  assert.equal(parseToml(clusterToToml(withPolicy(EMPTY_GATEWAY.policy))).gateway.policy, undefined);
});

test("gateway: canonical roundtrip is byte-equal across two emissions", async () => {
  // The load-bearing drift gate property: emit → parse → emit
  // produces identical bytes.
  const cluster = {
    metadata: { name: "bytes", version: "0.0.1" },
    bundles: [],
    wires: [],
    inputs: [],
    routes: [],
    gateway: {
      metadata: { name: "cloister-bytes", version: "0.0.1", metaNamespace: "" },
      actor: {
        fingerprint:     "sha256:" + "a".repeat(64),
        algorithm:       "ed25519",
        pubkeyBinding:   "INTERLACE_MASTER_PUBKEY",
        attestationRepo: "",
        tunnelEndpoint:  "",
      },
      policy: { maxCertLifetimeSeconds: 300, requireInterlock: true, minAlgorithm: "ed25519" },
      vaultProxyServices: [],
      harnessTargets: [],
      // ADR-0061 — appended field; an empty gateway declares no skills.
      skills: [],
    },
  };
  const t1 = clusterToToml(cluster);
  const back = await parseTomlToCluster(t1);
  const t2 = clusterToToml(back);
  assert.equal(t2, t1, "gateway canonical form must be byte-stable");
});

// ── cloister-cedcf3 Phase 1: perTenant field ────────────────────────────

test("bundles: pre-cedcf3 cluster.toml WITHOUT perTenant defaults to false (back-compat)", async () => {
  // Operators with existing cluster.toml that predates cloister-cedcf3
  // MUST NOT have to add `perTenant = false` to every bundle. The
  // unflattener defaults the field at parse time.
  const tomlIn = `
[metadata]
name = "back-compat"
version = "0.0.1"

[[bundles]]
name = "alpha"
description = ""
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
kind = "external"
  [bundles.external]
  image = "alpha:0.1"
  ipcSocket = "/run/alpha.sock"
  httpPort = 0
  args = []
  env = []

`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.bundles[0].perTenant, false, "perTenant must default to false");
});

test("bundles: explicit perTenant = true is preserved through the roundtrip", async () => {
  // ADR-0034 acceptance: per-tenant rsry sidecar declares
  // `perTenant = true`. Phase 1 of cedcf3 makes the field operator-
  // declarable; Phase 2 makes emit-compose consume it.
  const tomlIn = `
[metadata]
name = "per-tenant"
version = "0.0.1"

[[bundles]]
name = "rosary"
description = ""
tier = "cluster"
holdsCredential = []
workerdServiceName = ""
hypervisorRationale = ""
perTenant = true
kind = "external"
  [bundles.external]
  image = "rosary:0.2.0"
  ipcSocket = "/run/rosary.sock"
  httpPort = 0
  args = []
  env = []
${TENANT_PORT}${withTenant("rosary")}`;
  const parsed = await parseTomlToCluster(tomlIn);
  assert.equal(parsed.bundles[0].perTenant, true, "perTenant=true preserved through parse");

  const emitted = clusterToToml(parsed);
  assert.match(emitted, /perTenant = true/, "perTenant=true emitted into canonical TOML");

  const reparsed = await parseTomlToCluster(emitted);
  assert.equal(reparsed.bundles[0].perTenant, true, "perTenant=true survives roundtrip");
});

test("gateway.actor.fingerprint: empty opts out, malformed is rejected", async () => {
  const { assertActorFingerprint } = await import("../../lib/cluster/toml-to-cluster.mjs");
  // Empty is the documented Interlace opt-out (well-known.ts 404s on it).
  assert.equal(assertActorFingerprint(""), "");
  // A real fingerprint round-trips untouched.
  const real = "sha256:" + "a".repeat(64);
  assert.equal(assertActorFingerprint(real), real);
  // The three malformed values that were silently accepted before this gate:
  // the shipped emitter default, and two test fixtures. Each is TRUTHY, so it
  // passed well-known.ts's empty-check opt-out and would have published a
  // fabricated cluster identity on /.well-known/interlace/index.json.
  for (const bad of ["sha256:placeholder-pinned-at-deploy-time", "sha256:abc123", "sha256:test"]) {
    assert.throws(() => assertActorFingerprint(bad), /malformed/, `should reject ${bad}`);
  }
  // Shape is strict: uppercase hex and bare hex without the prefix are rejected.
  assert.throws(() => assertActorFingerprint("sha256:" + "A".repeat(64)), /malformed/);
  assert.throws(() => assertActorFingerprint("a".repeat(64)), /malformed/);
});

// ── [inputs.*] unknown-key guard (cloister-71a9f4) ────────────────────────
//
// The parser used to rebuild each input from a fixed field list, so an
// unknown key was DROPPED before the strict ClusterSchema ever saw it — and
// then erased from the operator's own cluster.toml when generation wrote it
// back in canonical form. Not ignored: deleted, evidence and all. The parser
// now refuses any key the published cluster.toml schema does not define,
// before it reads the file (cli/lib/cluster/toml-schema.mjs).

test("an unknown [inputs.*] key fails instead of being silently erased", async () => {
  // An undeclared key, appended: being rejected is the test.
  const malformed = readFileSync(resolve(REPO_ROOT, "cluster.toml"), "utf8") +
    `\n[inputs.probe]\nref = "x"\nurlBindingg = "TYPO"\n`;
  await assert.rejects(
    parseTomlToCluster(malformed),
    /cluster\.toml declares "inputs\.probe\.urlBindingg", which the cluster\.toml schema does not define/,
    "an undeclared input key must fail the build",
  );
});

test("the shipped cluster.toml passes the input-key guard", async () => {
  // Non-vacuous: proves the guard's declared-key list actually matches the
  // tree, rather than rejecting everything.
  const cluster = await parseTomlToCluster(readFileSync(resolve(REPO_ROOT, "cluster.toml"), "utf8"));
  assert.ok(cluster.inputs.length > 0, "the shipped cluster.toml declares inputs, so the guard read some");
});
