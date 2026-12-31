// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { planArguments, planFromToml } from "../fixtures/launch-plan.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
// The kubernetes driver's reader, handed over as the root hands it to `runtime plan`.
import { nodePortReader } from "../../lib/cluster/emit-k8s.mjs";
import { editYaml } from "../fixtures/parsed.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

const ADMITS = tableAdmits({
  "linux/arm64": { admitted: ["linux/arm64", "linux/arm64/v8"], overlapping: ["linux/arm64", "linux/arm64/v8"] },
});

// buildLaunchPlan takes a VALIDATED cluster (cloister-991e65: runtime plan
// parses cluster.toml through parseTomlToCluster first), so the fixture is
// TOML run through that pipeline rather than a hand-built object.
//
// The listener is a declared port: a microvm bundle's only channels are §6
// grants derived from its ports and connections. Its args name the port's
// address, which the plan writes as the guest's loopback, where the runner
// presents the port (ADR-0078 §5).
const CLUSTER_TOML = `
[metadata]
name = "plan-fixture"
version = "0.0.1"

[[bundles]]
name = "mache"
kind = "external"
tier = "cluster"

[bundles.external]
entryPoint = "/usr/bin/mache"
executionMode = "microvm"
args = ["serve", "--http", "\${CLOISTER_ADDR_mcp}", "/workspace"]

[[bundles.ports]]
name = "mcp"
port = 7532
appProtocol = "art.http"
expose = "cluster"

# The bundle declares no image: it runs the one its input names, which runs in
# the bundle of its name, pinned at [inputs.mache.oci] (ADR-0038, ADR-0083 §1).
[inputs.mache]
ref = "github://agentic-research/mache/server.json@a585418c2eb11d32e2b166091716645c731bbcdc"
version = "0.17.0"
`;
const cluster = await parseTomlToCluster(CLUSTER_TOML);

const lock = {
  inputs: {
    mache: {
      oci: {
        identifier: "ghcr.io/agentic-research/mache",
        version: "v0.17.0",
        digest: `sha256:${"8".repeat(64)}`,
        rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"9".repeat(64)}`, image: `sha256:${"8".repeat(64)}` }],
      },
    },
  },
};
const inCas = () => ({ present: true, casRoot: "/cas" });

test("buildLaunchPlan lowers the declared port to a §6 grant, and the locked artifact", () => {
  const plan = buildLaunchPlan(cluster, lock, {
    bundle: "mache",
    workspace: "/Users/operator/src",
    controlSocket: "/tmp/cloister/mache.sock",
    env: "local",
    channelDir: "/tmp/cloister-host-runtime/ch",
    rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
  });

  assert.deepEqual(plan, {
    schema: "cloister/host-runtime/v1",
    bundle: "mache",
    mode: "microvm",
    artifact: {
      image: "ghcr.io/agentic-research/mache",
      // A microvm plan runs the imported rootfs, not the image digest.
      digest: `blake3-256:${"9".repeat(64)}`,
      entrypoint: "/usr/bin/mache",
      args: ["serve", "--http", "127.0.0.1:7532", "/workspace"],
    },
    // Nothing is granted but the one channel the port declares (ADR-0078 §9):
    // the workload listens on the guest's 127.0.0.1:7532, and only this socket
    // reaches it.
    confinement: {
      fs: { allow: [] },
      network: { allowHosts: [] },
      port: { bind: 0, address: "" },
      credentialSource: "",
      unixSocket: { allow: [{ path: "/tmp/cloister-host-runtime/ch/mache.mcp.sock", mode: "bind", guestPort: 7532 }] },
    },
    workspace: "/Users/operator/src",
    controlSocket: "/tmp/cloister/mache.sock",
  });
});

test("buildLaunchPlan refuses a mutable OCI tag", () => {
  // The row `cluster resolve` writes when an operator accepts a tag the
  // registry did not resolve (mutableTagReason): no digest, and why.
  const mutable = structuredClone(lock);
  delete mutable.inputs.mache.oci.digest;
  mutable.inputs.mache.oci.unresolved = "unauthorized";
  assert.throws(
    () => buildLaunchPlan(cluster, mutable, {
      bundle: "mache",
      workspace: "/workspace",
      controlSocket: "/tmp/mache.sock",
    }),
    /^Error: bundle "mache"'s image \S+ is pinned by its tag, not by a digest: \[inputs\.mache\.oci\] records why it has none \(unresolved = "unauthorized"\), and an image is run and imported by its digest alone/,
  );
  // A row with no digest that does not say why is no row a writer writes.
  delete mutable.inputs.mache.oci.unresolved;
  assert.throws(
    () => buildLaunchPlan(cluster, mutable, { bundle: "mache", workspace: "/workspace", controlSocket: "/tmp/mache.sock" }),
    { message: /\n {2}- \[inputs\.mache\.oci\]: it records no digest, and not why: a row with no digest says why, as unresolved\n/ },
  );
});

test("buildLaunchPlan refuses missing operator entrypoint instead of guessing", () => {
  const missing = structuredClone(cluster);
  missing.bundles[0].kind.external.entryPoint = "";
  assert.throws(
    () => buildLaunchPlan(missing, lock, {
      bundle: "mache",
      workspace: "/workspace",
      controlSocket: "/tmp/mache.sock",
    }),
    /entryPoint/,
  );
});

// The parser takes a bundle that declares no mode, since one that a compose
// file or a pod runs needs none (ADR-0025, amended 2026-12-28).
test("a bundle that declares no executionMode is given no launch plan", async () => {
  const declared = CLUSTER_TOML.replace('executionMode = "microvm"\n', "");
  assert.equal((await parseTomlToCluster(declared)).bundles[0].kind.external.executionMode, "");
  await assert.rejects(planFromToml(declared, lock, planOptions), {
    message: 'bundle "mache" requires executionMode = "microvm" or "process"',
  });
});

test("runtime plan requires explicit bundle and absolute workspace", () => {
  assert.deepEqual(
    planArguments([
      "mache",
      "--workspace", "/repo",
      "--control-socket", "/tmp/mache.sock",
      "--output", "/tmp/plan.json",
    ]),
    {
      bundle: "mache",
      workspace: "/repo",
      controlSocket: "/tmp/mache.sock",
      output: "/tmp/plan.json",
      env: "local",
      channelDir: "/tmp/cloister-host-runtime/ch",
      dir: ".",
    },
  );
  assert.throws(() => planArguments(["mache", "--workspace", "relative"]), /--workspace must be absolute$/);
  assert.throws(
    () => planArguments(["mache", "--workspace", "/repo/../secret"]),
    /--workspace must be a canonical absolute path: /,
  );
});

test("buildLaunchPlan rejects non-canonical guest paths instead of normalizing policy", () => {
  const ambiguous = structuredClone(cluster);
  ambiguous.bundles[0].kind.external.entryPoint = "/usr/bin/../bin/mache";
  assert.throws(
    () => buildLaunchPlan(ambiguous, lock, {
      bundle: "mache",
      workspace: "/workspace",
      controlSocket: "/tmp/mache.sock",
    }),
    /canonical/,
  );
});

test("the declared Mache tenant declares its workspace, and reads it where every placement gives it", () => {
  const declared = parseToml(readFileSync(new URL("../../../cluster.toml", import.meta.url), "utf8"));
  const mache = declared.bundles.find((bundle) => bundle.name === "mache");
  assert.equal(mache.external.entryPoint, "/usr/local/bin/mache");
  // ADR-0078: the workspace is a declared need, given at /work in every
  // placement, and the listener's address is its port's, which each placement
  // gives (§5), so no argument changes with the placement.
  assert.equal(mache.external.workspace, "write");
  assert.deepEqual(
    mache.external.args,
    ["serve", "--http", "${CLOISTER_ADDR_mcp}", "--path", "/work"],
  );
});

test("planFromToml is the cluster.toml entry point and applies the full schema", async () => {
  const plan = await planFromToml(CLUSTER_TOML, lock, {
    bundle: "mache", workspace: "/workspace", controlSocket: "/tmp/mache.sock", rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
  });
  assert.equal(plan.bundle, "mache");
  await assert.rejects(
    planFromToml(CLUSTER_TOML.replace("entryPoint", "entryPiont"), lock, {
      bundle: "mache", workspace: "/workspace", controlSocket: "/tmp/mache.sock", rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
    }),
    /cluster\.toml declares "bundles\[\d+\]\.external\.entryPiont", which the cluster\.toml schema does not define/,
  );
});

test("a bundle that needs root has it in a guest, whose kernel is its own, and is refused as a process of the host's (ADR-0078 §11)", async () => {
  const options = { bundle: "mache", workspace: "/workspace", controlSocket: "/tmp/mache.sock", rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: ADMITS };
  const needing = CLUSTER_TOML.replace("[bundles.external]\n", "[bundles.external]\nneedsRoot = true\n");
  assert.notEqual(needing, CLUSTER_TOML);
  // Root is what a guest's program is: the plan gives it nothing, and takes nothing away.
  assert.deepEqual(await planFromToml(needing, lock, options), await planFromToml(CLUSTER_TOML, lock, options));
  await assert.rejects(
    planFromToml(needing.replace('executionMode = "microvm"', 'executionMode = "process"\nexecutionModeRationale = "a fixture"'), lock, options),
    new Error(
      'bundle "mache" declares needsRoot = true, and a process the host runtime starts runs as whoever started it. ' +
        "Refusing rather than starting it without root (ADR-0078 §11)",
    ),
  );
});

// cloister-2af426: a bundle's declared environment reaches the plan.
const planOptions = {
  bundle: "mache",
  workspace: "/workspace",
  controlSocket: "/tmp/mache.sock",
  rootfsInCas: inCas,
  guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
};
function withEnv(env) {
  const c = structuredClone(cluster);
  c.bundles[0].kind.external.env = env;
  return c;
}

test("buildLaunchPlan emits declared environment in declaration order", () => {
  const plan = buildLaunchPlan(
    withEnv([{ name: "ZED", value: "1" }, { name: "LISTEN", value: "${CLOISTER_ADDR_mcp}" }, { name: "ALPHA", value: "two words" }]),
    lock,
    planOptions,
  );
  // LISTEN names the port's address, as the args above do (ADR-0078 §5).
  assert.deepEqual(plan.environment, [
    { name: "ZED", value: "1" },
    { name: "LISTEN", value: "127.0.0.1:7532" },
    { name: "ALPHA", value: "two words" },
  ]);
});

test("buildLaunchPlan emits no environment key for a bundle that declares none", () => {
  for (const env of [undefined, []]) {
    const plan = buildLaunchPlan(withEnv(env), lock, planOptions);
    assert.equal("environment" in plan, false);
  }
});

// What no process can be given (a NUL, an "=" in a name, a row with no name,
// a name declared twice) is refused where it is declared, for every placement,
// this one included: cli/test/cluster/start.test.mjs.

// A shape other than { name, value } rows used to be coerced to an empty list
// by the TOML layer, so the plan carried no environment and nothing said so.
test("planFromToml refuses an env that is not { name, value } rows, never dropping it", async () => {
  const secret = "s3cret-value";
  const withExternal = (line) => CLUSTER_TOML.replace('executionMode = "microvm"', () => `executionMode = "microvm"\n${line}`);
  const withTail = (tail) => CLUSTER_TOML.replace("[[bundles.ports]]", () => `${tail}\n[[bundles.ports]]`);
  const cases = [
    ["a KEY = value table", withTail(`[bundles.external.env]\nGREETING = "${secret}"\n`), /env must be a list of \{ name, value \} rows/],
    ["a string", withExternal(`env = "GREETING=${secret}"`), /env must be a list of \{ name, value \} rows/],
    ["a list of strings", withExternal(`env = ["GREETING=${secret}"]`), /env entry 0 is not a \{ name, value \} row/],
    ["a list of dates", withExternal("env = [1979-05-27]"), /env entry 0 is not a \{ name, value \} row/],
    ["a numeric value", withTail(`[[bundles.external.env]]\nname = "PORT"\nvalue = 8080\n`), /env "PORT": value must be a string/],
    ["a non-string name", withTail(`[[bundles.external.env]]\nname = 7\nvalue = "${secret}"\n`), /env entry 0: name must be a string/],
  ];
  for (const [label, toml, pattern] of cases) {
    await assert.rejects(planFromToml(toml, lock, planOptions), (err) => {
      assert.match(err.message, /bundle "mache"/, label);
      assert.match(err.message, pattern, label);
      assert.ok(!err.message.includes(secret), `${label}: message leaked the value`);
      return true;
    }, label);
  }
  const plan = await planFromToml(
    withTail(`[[bundles.external.env]]\nname = "GREETING"\nvalue = "hi"\n\n[[bundles.external.env]]\nname = "EMPTY"\n`),
    lock,
    planOptions,
  );
  assert.deepEqual(plan.environment, [{ name: "GREETING", value: "hi" }, { name: "EMPTY", value: "" }]);
});

// ── a bridged microvm → kubernetes edge (cloister-55424e) ─────────────────

const BRIDGE_TOML = `
[metadata]
name = "p"
version = "0.0.1"

[[bundles]]
name = "mache"
kind = "external"
tier = "cluster"

[bundles.external]
entryPoint = "/usr/bin/mache"
executionMode = "microvm"

[[bundles]]
name = "db"
kind = "external"
tier = "cluster"

[bundles.external]
image = "x/db"
entryPoint = "/usr/bin/db"
executionMode = "microvm"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "db.yaml"

[[bundles.ports]]
name = "sql"
port = 3306
appProtocol = "art.mysql"
expose = "cluster"

# A bridged edge is "none" (ADR-0070 §3): the connection asks for no minimum.
[[connections]]
from = "mache"
name = "mache-db"
appProtocol = "art.mysql"

[[connections.targets]]
env = "local"
bundle = "db"
port = "sql"

[inputs.mache]
ref = "github://agentic-research/mache/server.json@a585418c2eb11d32e2b166091716645c731bbcdc"
version = "0.17.0"
`;
const DB_MANIFEST = "apiVersion: v1\nkind: Service\nmetadata:\n  name: db\nspec:\n  type: NodePort\n  selector:\n    app: db\n  ports:\n    - name: sql\n      port: 3306\n      nodePort: 30306\n      appProtocol: art.mysql\n";
const bridgeOptions = {
  bundle: "mache", workspace: "/workspace", controlSocket: "/tmp/m.sock", env: "local", channelDir: "/tmp/ch",
  rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: tableAdmits({ "linux/arm64": { admitted: ["linux/arm64"], overlapping: ["linux/arm64"] } }),
};

test("a plan with a bridged connection carries connections and the §6 grant for the SAME path", async () => {
  const p = await planFromToml(BRIDGE_TOML, lock, { ...bridgeOptions, readManifest: () => DB_MANIFEST, nodePortReader });
  assert.deepEqual(p.connections, [
    { name: "mache-db", appProtocol: "art.tcp", endpoint: { unix: "/tmp/ch/db.sql.sock" }, target: { tcp: { host: "127.0.0.1", port: 30306 } } },
  ]);
  const grant = p.confinement.unixSocket.allow.find((g) => g.guestPort === 3306);
  assert.deepEqual(grant, { path: "/tmp/ch/db.sql.sock", guestPort: 3306 });
  assert.equal(p.connections[0].endpoint.unix, grant.path, "the broker serves the path the guest is granted");
  assert.deepEqual(Object.keys(p).slice(0, 6), ["schema", "bundle", "mode", "artifact", "confinement", "connections"]);
});

test("a plan whose bridged connection finds no node port says which Service is to state one, as cluster k8s does", async () => {
  const inside = editYaml(DB_MANIFEST, ([service]) => { delete service.spec.type; delete service.spec.ports[0].nodePort; });
  await assert.rejects(
    planFromToml(BRIDGE_TOML, lock, { ...bridgeOptions, readManifest: () => inside, nodePortReader }),
    new Error(
      'bundle "db" manifest db.yaml: a microvm bundle dials port "sql" of bundle "db" at a node port on this host, and no Service states one for it: Service "db" has type "ClusterIP". ' +
        "Cloister reads the port from the operator's manifest and does not choose it: state a `nodePort` on that port of Service \"db\", with `type: NodePort`",
    ),
  );
});

test("a bridged connection with no node-port reader is refused by name, never a guessed port", async () => {
  const refused = /a bridged connection to "db" is dialled at its Service's node port, which only the kubernetes placement reads, and this caller gave no reader for it\. Run `cloister runtime plan`/;
  await assert.rejects(planFromToml(BRIDGE_TOML, lock, bridgeOptions), refused);
  await assert.rejects(planFromToml(BRIDGE_TOML, lock, { ...bridgeOptions, readManifest: () => DB_MANIFEST }), refused);
});

test("a plan without a bridged connection has no connections key", () => {
  const p = buildLaunchPlan(cluster, lock, {
    bundle: "mache", workspace: "/w", controlSocket: "/tmp/m.sock",
    rootfsInCas: inCas, guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
  });
  assert.equal("connections" in p, false);
});
