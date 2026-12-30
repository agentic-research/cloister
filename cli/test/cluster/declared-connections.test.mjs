// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Declared ports + connections (ADR-0069 §1–2) and their microvm lowering to
// confinement/v1 §6 grants (ADR-0070 §4), cloister-991e65.
//
// Run with:
//   node --test cli/test/cluster/declared-connections.test.mjs
//
// The fixture mirrors a two-bundle demo that ran live: `orders` dials `dolt`
// over art.mysql, and `orders` serves art.grpc itself. The expected `orders`
// allow[] is byte-for-byte the hand-written plan that worked on a live guest.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { lowerBridgedConnections, lowerChannels } from "../../lib/cluster/connections.mjs";
import { planArguments, planFromToml } from "../fixtures/launch-plan.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

const ADMITS = tableAdmits({
  "linux/arm64": { admitted: ["linux/arm64", "linux/arm64/v8"], overlapping: ["linux/arm64", "linux/arm64/v8"] },
});

const CH = "/tmp/cloister-host-runtime/ch";

/** The `executionMode` row, with the reason one that runs as a process gives. */
const runs = (mode) => `executionMode = "${mode}"${mode === "process" ? '\nexecutionModeRationale = "a fixture"' : ""}`;

function fixtureToml({ extraOrdersPorts = "", connections, doltMode = "microvm", ordersMode = "microvm" } = {}) {
  const conn = connections ?? `
[[connections]]
from = "orders"
name = "orders-db"
appProtocol = "art.mysql"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "mysql"
`;
  return `
[metadata]
name = "connections-fixture"
version = "0.0.1"

[[bundles]]
name = "dolt"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/example/dolt:1"
entryPoint = "/usr/local/bin/dolt"
${runs(doltMode)}

# Not cloister's defaults (two vCPUs, 1 GiB), so the plan shows they are read.
[bundles.external.limits]
cpu = "4"
memory = "2Gi"

[[bundles.ports]]
name = "mysql"
port = 3306
appProtocol = "art.mysql"
expose = "cluster"

[[bundles]]
name = "orders"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/example/orders:1"
entryPoint = "/usr/local/bin/orders"
${runs(ordersMode)}

[[bundles.ports]]
name = "grpc"
port = 50051
appProtocol = "art.grpc"
expose = "cluster"
${extraOrdersPorts}
${conn}
`;
}

// Each bundle's image is pinned by the reference it declares (ADR-0083 §1).
// `rootfs` rows are what `runtime import --bundle` records, one per
// platform; a microvm plan runs this host's, never the sha256 image
// (cloister-991e65, cloister-1c4ef5).
const lock = {
  images: ["dolt", "orders"].map((name) => ({
    ref: `ghcr.io/example/${name}:1`,
    digest: `sha256:${"a".repeat(64)}`,
    rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"b".repeat(64)}`, image: `sha256:${"a".repeat(64)}` }],
  })),
};

/** cluster.toml text → plan, through the full parseTomlToCluster pipeline. */
function plan(toml, bundle, extra = {}) {
  return planFromToml(toml, lock, {
    rootfsInCas: () => ({ present: true, casRoot: "/cas" }), guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
    bundle,
    workspace: "/workspace",
    controlSocket: `/tmp/${bundle}.sock`,
    env: "local",
    channelDir: CH,
    ...extra,
  });
}

// ── Build-time checks (toml-to-cluster) ──────────────────────────────────

test("toml-to-cluster accepts the fixture and carries ports + connections", async () => {
  const cluster = await parseTomlToCluster(fixtureToml());
  assert.deepEqual(cluster.bundles.find((b) => b.name === "dolt").ports, [
    { name: "mysql", port: 3306, appProtocol: "art.mysql", expose: "cluster", socket: "", loopbackOnly: false },
  ]);
  assert.deepEqual(cluster.connections, [
    {
      from: "orders",
      name: "orders-db",
      appProtocol: "art.mysql",
      minStrength: "",
      // A target names a bundle's port or a Service: the Service's table is
      // there, empty, as the schema's default (ADR-0069 §1).
      targets: [{ env: "local", bundle: "dolt", port: "mysql", kubernetesService: { name: "", namespace: "", port: 0 } }],
    },
  ]);
});

test("toml-to-cluster defaults ports and connections to []", async () => {
  const cluster = await parseTomlToCluster(`
[metadata]
name = "bare"
version = "0.0.1"

[[bundles]]
name = "a"
kind = "external"
tier = "cluster"
[bundles.external]
`);
  assert.deepEqual(cluster.connections, []);
  assert.deepEqual(cluster.bundles[0].ports, []);
});

test("cluster-to-toml round-trips ports + connections, and omits them when empty", async () => {
  const cluster = await parseTomlToCluster(fixtureToml());
  const again = await parseTomlToCluster(clusterToToml(cluster));
  assert.deepEqual(again, cluster);

  const bare = await parseTomlToCluster(fixtureToml({ connections: "" }).replaceAll(/\[\[bundles\.ports\]\][^[]*/g, ""));
  const text = clusterToToml(bare);
  assert.doesNotMatch(text, /^ports\b|\[\[bundles\.ports\]\]/m);
  assert.doesNotMatch(text, /^connections\b|\[\[connections\]\]/m);
});

const refusals = [
  ["duplicate port name", { extraOrdersPorts: `
[[bundles.ports]]
name = "grpc"
port = 50052
appProtocol = "art.grpc"
expose = "cluster"
` }, /declares port name "grpc" more than once/],
  ["port 0", { extraOrdersPorts: `
[[bundles.ports]]
name = "admin"
port = 0
appProtocol = "art.http"
` }, /port "admin": port must be 1-65535/],
  ["duplicate port number", { extraOrdersPorts: `
[[bundles.ports]]
name = "grpc-alt"
port = 50051
appProtocol = "art.grpc"
` }, /declares port number 50051 twice/],
  ["bad expose", { extraOrdersPorts: `
[[bundles.ports]]
name = "admin"
port = 9000
appProtocol = "art.http"
expose = "public"
` }, /expose "public" is not one of none, cluster, edge/],
  ["bad port appProtocol", { extraOrdersPorts: `
[[bundles.ports]]
name = "admin"
port = 9000
appProtocol = "http"
` }, /port "admin": appProtocol/],
  ["port name with a dot", { extraOrdersPorts: `
[[bundles.ports]]
name = "a.b"
port = 9000
appProtocol = "art.http"
` }, /a port name contains "\."/],
  // A port's name is a container port's name in a kubernetes placement, which
  // Kubernetes holds to an IANA service name (IsValidPortName).
  ["port name of 16 characters", { extraOrdersPorts: `
[[bundles.ports]]
name = "admin-http-plain"
port = 9000
appProtocol = "art.http"
` }, /a port name is 16 characters \(at most 15\) \(got "admin-http-plain"\)\. A port's name is its container port's name in a kubernetes placement, which Kubernetes holds to an IANA service name/],
  ["port name with no letter", { extraOrdersPorts: `
[[bundles.ports]]
name = "9000"
port = 9000
appProtocol = "art.http"
` }, /a port name has no letter \(got "9000"\)/],
  ["port name with two hyphens in a row", { extraOrdersPorts: `
[[bundles.ports]]
name = "admin--http"
port = 9000
appProtocol = "art.http"
` }, /a port name has two hyphens in a row \(got "admin--http"\)/],
];
const connRefusals = [
  ["from is undeclared", `from = "nope"`, /from "nope" is not a declared bundle/],
  ["no targets", null, /declares no targets/],
  ["duplicate env", `env2`, /declares env "local" more than once/],
  ["target undeclared", `bundle = "ghost"`, /target bundle "ghost" is not declared/],
  ["target is from", `bundle = "orders"`, /is the connection's own from bundle/],
  ["unknown target port", `port = "pg"`, /declares no port named "pg"/],
  ["appProtocol mismatch", `appProtocol = "art.grpc"`, /does not match port "dolt.mysql" appProtocol "art.mysql"/],
  ["bad connection appProtocol", `appProtocol = "mysql"`, /connection "orders-db" \(from "orders"\): appProtocol/],
];

for (const [label, opts, pattern] of refusals) {
  test(`toml-to-cluster refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(fixtureToml(opts)), pattern);
  });
}

function connToml(variant) {
  const head = { from: "orders", name: "orders-db", appProtocol: "art.mysql" };
  const target = { env: "local", bundle: "dolt", port: "mysql" };
  let targets = [target];
  if (variant === null) targets = [];
  else if (variant === "env2") targets = [target, target];
  else {
    const [k, v] = variant.split(" = ");
    const value = JSON.parse(v);
    if (k in head) head[k] = value;
    else target[k] = value;
  }
  const lines = ["[[connections]]", ...Object.entries(head).map(([k, v]) => `${k} = ${JSON.stringify(v)}`)];
  for (const t of targets) {
    lines.push("", "[[connections.targets]]", ...Object.entries(t).map(([k, v]) => `${k} = ${JSON.stringify(v)}`));
  }
  return lines.join("\n") + "\n";
}

for (const [label, variant, pattern] of connRefusals) {
  test(`toml-to-cluster refuses by name: connection ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(fixtureToml({ connections: connToml(variant) })), pattern);
  });
}

test("toml-to-cluster refuses a duplicate (from, name)", async () => {
  const c = connToml("appProtocol = \"art.mysql\"");
  await assert.rejects(
    parseTomlToCluster(fixtureToml({ connections: c + "\n" + c })),
    /connection "orders-db" \(from "orders"\) is declared more than once/,
  );
});

test("toml-to-cluster refuses a connection to an expose=\"none\" port", async () => {
  const toml = fixtureToml().replace('expose = "cluster"', 'expose = "none"');
  await assert.rejects(parseTomlToCluster(toml), /port "dolt.mysql" has expose "none"/);
});

// ── Emitter (cloister runtime plan) ──────────────────────────────────────

test("orders plan: bind its exposed port, then connect to dolt — the live allow[]", async () => {
  const p = await plan(fixtureToml(), "orders");
  assert.deepEqual(p.confinement.unixSocket.allow, [
    { path: `${CH}/orders.grpc.sock`, mode: "bind", guestPort: 50051 },
    { path: `${CH}/dolt.mysql.sock`, guestPort: 3306 },
  ]);
  // The connect grant carries no `mode`: the host-runtime parser defaults it
  // to "" (connect), the narrow grant.
  assert.equal("mode" in p.confinement.unixSocket.allow[1], false);
});

test("two separately emitted plans join on one socket path, with no broker", async () => {
  const toml = fixtureToml();
  const dolt = (await plan(toml, "dolt")).confinement.unixSocket.allow;
  const orders = (await plan(toml, "orders")).confinement.unixSocket.allow;
  const bind = dolt.find((g) => g.mode === "bind" && g.guestPort === 3306);
  const connect = orders.find((g) => g.mode === undefined);
  assert.ok(bind && connect);
  assert.equal(connect.path, bind.path);
  assert.equal(connect.guestPort, bind.guestPort);
  assert.deepEqual(dolt, [{ path: `${CH}/dolt.mysql.sock`, mode: "bind", guestPort: 3306 }]);
});

// ── One fixture shared with the Rust parser (S5) ──────────────────────────
//
// test/fixtures/runtime-plan/*.plan.json are the emitter's exact output for
// this fixture. rs/crates/host-runtime/tests/emitted_plan_fixtures.rs loads
// the SAME files and runs LaunchPlan validation + carried_confinement, so a
// drift between the JS emitter and the Rust parser fails a test on one side.
// Regenerate with UPDATE_FIXTURES=1 after an intended change.

const FIXTURE_OPTS = {
  workspace: "/tmp/cloister-ws",
  env: "local",
  channelDir: CH,
};
for (const bundle of ["dolt", "orders"]) {
  test(`emitted ${bundle} plan equals test/fixtures/runtime-plan/${bundle}.plan.json byte for byte`, async () => {
    const p = await planFromToml(fixtureToml(), lock, {
      ...FIXTURE_OPTS,
      rootfsInCas: () => ({ present: true, casRoot: "/cas" }), guestPlatform: () => "linux/arm64", platformAdmits: ADMITS,
      bundle,
      controlSocket: `/tmp/cloister-host-runtime/${bundle}.sock`,
    });
    const json = `${JSON.stringify(p, null, 2)}\n`;
    const url = new URL(`../../../test/fixtures/runtime-plan/${bundle}.plan.json`, import.meta.url);
    if (process.env.UPDATE_FIXTURES === "1") writeFileSync(url, json);
    assert.equal(json, readFileSync(url, "utf8"));
  });
}

test("grant order is deterministic: ports then connections, each in declaration order", async () => {
  const toml = fixtureToml({
    extraOrdersPorts: `
[[bundles.ports]]
name = "metrics"
port = 9090
appProtocol = "art.http"
expose = "none"

[[bundles.ports]]
name = "admin"
port = 9091
appProtocol = "art.http"
expose = "edge"
`,
  });
  const first = (await plan(toml, "orders")).confinement.unixSocket.allow;
  const second = (await plan(toml, "orders")).confinement.unixSocket.allow;
  assert.deepEqual(first, second);
  assert.deepEqual(first.map((g) => g.path), [
    `${CH}/orders.grpc.sock`,
    `${CH}/orders.admin.sock`, // metrics is expose="none": no channel
    `${CH}/dolt.mysql.sock`,
  ]);
});

test("a bundle with no declarations emits no unixSocket key", async () => {
  const toml = fixtureToml({ connections: "" }).replaceAll(/\[\[bundles\.ports\]\][^[]*/g, "");
  const p = await plan(toml, "orders");
  assert.equal("unixSocket" in p.confinement, false);
});

test("--env with no matching target is refused, naming the connection and env", async () => {
  await assert.rejects(
    plan(fixtureToml(), "orders", { env: "gcp" }),
    /connection "orders-db" \(from "orders"\) declares no target for env "gcp"/,
  );
});

test("a guestPort presented twice in one plan is refused, with the no-auto-shift reason", async () => {
  const toml = fixtureToml({
    extraOrdersPorts: `
[[bundles.ports]]
name = "local-mysql"
port = 3306
appProtocol = "art.mysql"
expose = "cluster"
`,
  });
  await assert.rejects(plan(toml, "orders"), /guestPort 3306 is presented by two grants[\s\S]*no workload env/);
});

test("a socket path over 103 bytes is refused, naming it", async () => {
  const long = `/tmp/${"c".repeat(90)}`;
  await assert.rejects(plan(fixtureToml(), "orders", { channelDir: long }), /over the 103-byte macOS sun_path limit: \/tmp\/c+\/orders\.grpc\.sock/);
});

// ── Endpoint rules are build-time (S1 / N1) ──────────────────────────────

// An external bundle with no placement rows that is not a microvm is placed
// `compose` (ADR-0070 §2 amendment 2026-11-19). Compose lowers its PORTS:
// `edge` is published on the host's loopback, anything else is not. What is
// refused: `runtime plan` cannot hand it a channel, and a connection that
// ends at it must be declared for the env the compose file is written for.
test("cluster:toml accepts a port on a process bundle, and runtime plan still refuses to lower it", async () => {
  const toml = fixtureToml({ ordersMode: "process", connections: "" });
  const cluster = await parseTomlToCluster(toml);
  assert.equal(cluster.bundles.find((b) => b.name === "orders").ports[0].name, "grpc");
  await assert.rejects(plan(toml, "orders"), /bundle "orders" is placed "compose" for env "local"; it is a service in the compose file `cloister cluster generate` writes, not something `runtime plan` lowers/);
});

test("cluster:toml refuses a connection whose target is a process bundle", async () => {
  const toml = fixtureToml({ doltMode: "process" }).replace('expose = "cluster"', 'expose = "none"');
  // dolt's only port is now unexposed, so the target-port check fires first;
  // keep it exposed and the port check names dolt as an endpoint instead.
  await assert.rejects(parseTomlToCluster(fixtureToml({ doltMode: "process" })), /bundle "dolt" is the target of connection "orders-db" but is placed "compose" for env "local" \(implicitly: it has executionMode "process" and no placements\), and compose lowers connections only for env "compose": give the connection a target row for env "compose"/);
  await assert.rejects(parseTomlToCluster(toml), /port "dolt.mysql" has expose "none"/);
});

test("cluster:toml refuses an outbound connection from a process bundle", async () => {
  const toml = fixtureToml({ ordersMode: "process" }).replace(
    'name = "grpc"\nport = 50051\nappProtocol = "art.grpc"\nexpose = "cluster"',
    'name = "grpc"\nport = 50051\nappProtocol = "art.grpc"\nexpose = "none"',
  );
  await assert.rejects(parseTomlToCluster(toml), /bundle "orders" is the from of connection "orders-db" but is placed "compose" for env "local"/);
});

// A bundle whose image runs workerd, and a Worker inside it (ADR-0089 §2, §3).
// The hosted Worker is declared last, so a test can append its ports.
const WORKERD_DIALLER = `
[[bundles]]
name = "edge"
kind = "external"
tier = "cluster"
workerdServiceName = "edge"

[bundles.external]
entryPoint = "/usr/local/bin/workerd"
executionMode = "microvm"

[[bundles]]
name = "edge-worker"
kind = "workerd"
tier = "cluster"
workerdServiceName = "edge-worker"

[bundles.workerd]
host = "edge"
`;

test("ADR-0069 §3: a Worker's art.mysql connection is refused at cluster:toml", async () => {
  const toml = fixtureToml({
    connections: `${WORKERD_DIALLER}
[[connections]]
from = "edge-worker"
name = "db"
appProtocol = "art.mysql"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "mysql"
`,
  });
  await assert.rejects(
    parseTomlToCluster(toml),
    /connection "db" \(from "edge-worker"\) env "local": "edge-worker" is a Worker inside "edge"'s workerd, and a Worker dials through a service binding, which carries art\.http and art\.mcp-jsonrpc, not "art\.mysql" \(ADR-0075 §14, and ADR-0069 §3 for a SQL wire\)/,
  );
});

test("N1: a port with expose = \"none\" stays allowed on any bundle, a hosted Worker included", async () => {
  const toml = fixtureToml({
    connections: `${WORKERD_DIALLER}
[[bundles.ports]]
name = "metrics"
appProtocol = "art.http"
expose = "none"
`,
  });
  const c = await parseTomlToCluster(toml);
  assert.equal(c.bundles.find((b) => b.name === "edge-worker").ports[0].expose, "none");
});

test("the emitter keeps its process refusal as defense in depth", () => {
  const bundles = [{ name: "orders", kind: "external", executionMode: "process", ports: [{ name: "grpc", port: 50051, appProtocol: "art.grpc", expose: "cluster" }] }];
  assert.throws(
    () => lowerChannels(bundles, [], { bundle: "orders", env: "local", channelDir: CH }),
    /bundle "orders" is placed "compose" for env "local"; it is a service in the compose file/,
  );
});

// ── runtime plan validates the whole file (S2) ───────────────────────────

const typos = [
  ["a typo'd port key (expsoe)", (t) => t.replace('expose = "cluster"', 'expsoe = "cluster"'), /cluster\.toml declares "bundles\[\d+\]\.ports\[\d+\]\.expsoe", which the cluster\.toml schema does not define/],
  ["a duplicate bundle name", (t) => t.replace('name = "orders"', 'name = "dolt"'), /bundle name "dolt" is declared more than once/],
  ["a string port", (t) => t.replace("port = 3306", 'port = "3306"'), /cluster schema validation failed/],
  ["a misspelled [[connection]] table", (t) => t.replace("[[connections]]", "[[connection]]").replace("[[connections.targets]]", "[[connection.targets]]"), /cluster\.toml declares "connection", which the cluster\.toml schema does not define/],
];
for (const [label, edit, pattern] of typos) {
  test(`runtime plan refuses ${label}, exactly as cluster:toml does`, async () => {
    const toml = edit(fixtureToml());
    await assert.rejects(parseTomlToCluster(toml), pattern);
    await assert.rejects(plan(toml, "orders"), pattern);
  });
}

// ── Hand-written §6 grants are refused (S2b) ─────────────────────────────

test("a §6 grant written by hand is refused by cluster:toml and by runtime plan", async () => {
  const toml = fixtureToml().replace(
    '[bundles.external]\nimage = "ghcr.io/example/orders:1"',
    '[bundles.confinement.unixSocket]\nallow = [{ path = "/tmp/x.sock", mode = "bind", guestPort = 1 }]\n\n[bundles.external]\nimage = "ghcr.io/example/orders:1"',
  );
  assert.notEqual(toml, fixtureToml(), "the fixture lost the text this test rewrites");
  const pattern = /bundle "orders" declares \[bundles\.confinement\], which is retired: .* In place of unixSocket, write the \[\[bundles\.ports\]\] and \[\[connections\]\] rows/;
  await assert.rejects(parseTomlToCluster(toml), pattern);
  await assert.rejects(plan(toml, "orders"), pattern);
});

// ── Bundle names that hold a channel end are DNS labels (S3) ─────────────

for (const [bad, why] of [["Orders", /contains "O"/], ["orders_svc", /contains "_"/], ["-orders", /starts or ends with a hyphen/]]) {
  test(`a channel-endpoint bundle named ${JSON.stringify(bad)} is refused, saying why`, async () => {
    const toml = fixtureToml().replaceAll('"orders"', () => JSON.stringify(bad));
    await assert.rejects(
      parseTomlToCluster(toml),
      new RegExp(`bundle "${bad.replace("-", "\\-")}" exposes port "grpc", so its name must be a DNS label[\\s\\S]*case-insensitive filesystem[\\s\\S]*${why.source}`),
    );
  });
}

// ── Duplicate edges (N2) ─────────────────────────────────────────────────

test("two connections reaching the same (bundle, port) in one env are a duplicate edge", async () => {
  const second = `
[[connections]]
from = "orders"
name = "orders-db-2"
appProtocol = "art.mysql"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "mysql"
`;
  await assert.rejects(
    parseTomlToCluster(fixtureToml() + second),
    /connections "orders-db" and "orders-db-2" \(from "orders"\) both reach "dolt.mysql" in env "local" — a duplicate edge/,
  );
});

test("runtime plan's --env and --channel-dir default, and --channel-dir must be canonical", () => {
  const base = ["orders", "--workspace", "/repo"];
  const opts = planArguments(base);
  assert.equal(opts.env, "local");
  assert.equal(opts.channelDir, CH);
  const set = planArguments([...base, "--env", "gcp", "--channel-dir", "/tmp/ch"]);
  assert.equal(set.env, "gcp");
  assert.equal(set.channelDir, "/tmp/ch");
  assert.throws(() => planArguments([...base, "--channel-dir", "rel/ch"]), /--channel-dir must be absolute/);
  assert.throws(() => planArguments([...base, "--channel-dir", "/tmp/../ch"]), /--channel-dir must be a canonical/);
});

test("N3: --channel-dir with a trailing slash is refused (the digest commits to the path string)", () => {
  assert.throws(
    () => planArguments(["orders", "--workspace", "/repo", "--channel-dir", "/tmp/ch/"]),
    /--channel-dir must be a canonical absolute path: from \/, with no empty, \. or \.\. segment, no trailing slash and no NUL$/,
  );
});

// ── Round-trip pruning (N4) ──────────────────────────────────────────────

test("N4: cluster-to-toml drops only empty scalars from port/connection rows, never nested values", () => {
  const text = clusterToToml({
    metadata: { name: "n4", version: "0.0.1" },
    bundles: [{
      name: "a", kind: { external: {} }, tier: "cluster",
      ports: [{ name: "p", port: 1, appProtocol: "", expose: "", future: { nested: ["x"] }, flag: true, off: false }],
    }],
    wires: [],
    connections: [{ from: "a", name: "c", appProtocol: "art.tcp", minStrength: "", targets: [{ env: "local", bundle: "b", port: "p", extra: { k: 1 } }] }],
  });
  const parsed = JSON.parse(JSON.stringify(parseToml(text))); // plain prototypes
  assert.deepEqual(parsed.bundles[0].ports[0], { flag: true, future: { nested: ["x"] }, name: "p", port: 1 });
  assert.deepEqual(parsed.connections[0], {
    appProtocol: "art.tcp", from: "a", name: "c",
    targets: [{ bundle: "b", env: "local", extra: { k: 1 }, port: "p" }],
  });
});

// ── An env row bound to a connection, in a microVM (ADR-0074 §7) ─────────────
//
// confinement/v1 §6 presents a dial grant on the guest's loopback at the
// grant's guestPort, and says the workload learns that address from its
// configuration. The launch plan carries env, so the address is written there.

/** The fixture, with dolt also serving HTTP and orders bound to it by env. */
function boundToml({ env, extraConnection = "" }) {
  const HTTP_PORT = `
[[bundles.ports]]
name = "admin"
port = 8080
appProtocol = "art.http"
expose = "cluster"
`;
  const ADMIN = `
[[connections]]
from = "orders"
name = "dolt-admin"
appProtocol = "art.http"

[[connections.targets]]
env = "local"
bundle = "dolt"
port = "admin"
`;
  const base = fixtureToml();
  const orders = base.indexOf('name = "orders"');
  const afterMode = base.indexOf('executionMode = "microvm"\n', orders) + 'executionMode = "microvm"\n'.length;
  const withEnv = base.slice(0, afterMode) + env + base.slice(afterMode);
  // dolt's second port goes straight after its first.
  const doltPortEnd = withEnv.indexOf('expose = "cluster"\n') + 'expose = "cluster"\n'.length;
  return withEnv.slice(0, doltPortEnd) + HTTP_PORT + withEnv.slice(doltPortEnd) + ADMIN + extraConnection;
}
const envRow = (fields) => `\n[[bundles.external.env]]\n${Object.entries(fields).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}\n`;

test("a connection-bound env row is the address the grant presents in the guest", async () => {
  const p = await plan(boundToml({ env: envRow({ name: "ADMIN_URL", connection: "dolt-admin", path: "/v1/status" }) + envRow({ name: "LOG_LEVEL", value: "debug" }) }), "orders");
  assert.deepEqual(p.environment, [
    { name: "ADMIN_URL", value: "http://127.0.0.1:8080/v1/status" },
    { name: "LOG_LEVEL", value: "debug" },
  ]);
  // The port in the address is the port of the grant for that connection:
  // one number, written once, so the two cannot disagree.
  const grant = p.confinement.unixSocket.allow.find((g) => g.path === `${CH}/dolt.admin.sock`);
  assert.equal(grant.guestPort, 8080);
  assert.equal(new URL(p.environment[0].value).port, String(grant.guestPort));
});

test("the address follows the grant when the target's port number changes", async () => {
  const toml = boundToml({ env: envRow({ name: "ADMIN_URL", connection: "dolt-admin" }) }).replace("port = 8080", "port = 9911");
  const p = await plan(toml, "orders");
  assert.equal(p.environment[0].value, "http://127.0.0.1:9911");
  assert.equal(p.confinement.unixSocket.allow.find((g) => g.path === `${CH}/dolt.admin.sock`).guestPort, 9911);
});

test("the bundle that only serves is given no address for a connection it does not make", async () => {
  // dolt declares no connection; a row bound to one is refused at parse time.
  const toml = boundToml({ env: "" });
  const dolt = toml.indexOf('name = "dolt"');
  const at = toml.indexOf('executionMode = "microvm"\n', dolt) + 'executionMode = "microvm"\n'.length;
  await assert.rejects(plan(toml.slice(0, at) + envRow({ name: "X", connection: "dolt-admin" }) + toml.slice(at), "dolt"), /"dolt".*"X".*connection "dolt-admin"/s);
});

test("a protocol with no URL form is refused, and says where the channel is presented", async () => {
  await assert.rejects(
    plan(boundToml({ env: envRow({ name: "DB", connection: "orders-db" }) }), "orders"),
    /bundle "orders" environment variable "DB": connection "orders-db" speaks "art\.mysql", which has no URL form here\. It is presented in the guest at 127\.0\.0\.1:3306; set the variable with a literal value/,
  );
});

test("a secret-bound env row is refused for a microVM, naming the path that exists", async () => {
  await assert.rejects(
    plan(boundToml({ env: envRow({ name: "DB_PASSWORD", secret: "orders-db" }) }), "orders"),
    {
      message:
        'bundle "orders" environment variable "DB_PASSWORD" is bound to secret "orders-db"; a launch plan carries no secret, ' +
        "and the only credential path into a microVM is the vault (confinement/v1 §5), which gives a request its credential " +
        "on the way out (ADR-0081 §2, ADR-0082). A value that is not a credential is a literal",
    },
  );
});

test("a plan with no bound row is unchanged by any of this", async () => {
  const p = await plan(fixtureToml(), "orders");
  assert.equal("environment" in p, false);
});

// ── bridged edge: microvm → kubernetes (cloister-55424e) ─────────────────

const kPlace = (kind) => [{ env: "local", kind, manifest: kind === "kubernetes" ? "db.yaml" : "" }];
function bridgeBundles(targetKind = "kubernetes") {
  return [
    { name: "app", kind: "external", executionMode: "microvm", ports: [], placements: [] },
    { name: "db", kind: "external", executionMode: targetKind === "microvm" ? "microvm" : "", placements: kPlace(targetKind),
      ports: [{ name: "sql", port: 3306, appProtocol: "art.http", expose: "cluster" }] },
  ];
}
const bridgeConn = (name = "app-db") => ({
  from: "app", name, appProtocol: "art.http", minStrength: "",
  targets: [{ env: "local", bundle: "db", port: "sql" }],
});
const bridgeOpts = (over = {}) => ({ bundle: "app", env: "local", channelDir: CH, hostPort: () => 30306, ...over });

test("lowerBridgedConnections: exact entry, appProtocol is art.tcp whatever the cluster declares", () => {
  const seen = [];
  const out = lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ hostPort: (b, p) => { seen.push([b, p]); return 30306; } }));
  assert.deepEqual(out, [{
    name: "app-db",
    appProtocol: "art.tcp",
    endpoint: { unix: `${CH}/db.sql.sock` },
    target: { tcp: { host: "127.0.0.1", port: 30306 } },
  }]);
  assert.deepEqual(seen, [["db", "sql"]]);
});

test("lowerBridgedConnections: no bridged edge returns [] and never asks for a host port", () => {
  const never = () => assert.fail("hostPort must not be called");
  assert.deepEqual(lowerBridgedConnections(bridgeBundles("microvm"), [bridgeConn()], bridgeOpts({ hostPort: never })), []);
  assert.deepEqual(lowerBridgedConnections(bridgeBundles(), [], bridgeOpts({ hostPort: never })), []);
});

const bridgedRefusals = [
  ["a connection name that is not a DNS label", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn("App_Db")], bridgeOpts()), /connection "App_Db" \(from "app"\).*DNS label.*contains "A"/],
  ["an endpoint path over the limit", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ channelDir: `/${"x".repeat(100)}` })), /connection "app-db" \(from "app"\): endpoint path is \d+ bytes, over the 103-byte limit/],
  ["a path with a non-printable character", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ channelDir: "/tmp/é" })), /endpoint path contains a character outside printable ASCII/],
  ["a path with a double quote", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ channelDir: '/tmp/a"b' })), /endpoint path contains "\\""/],
  ["a path with a backslash", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ channelDir: "/tmp/a\\b" })), /endpoint path contains "\\\\"/],
  ["a host port of 0", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ hostPort: () => 0 })), /host port for "db.sql" must be an integer 1-65535 \(got 0\)/],
  ["a host port over 65535", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ hostPort: () => 65536 })), /1-65535 \(got 65536\)/],
  ["a non-integer host port", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn()], bridgeOpts({ hostPort: () => "30306" })), /1-65535 \(got "30306"\)/],
  ["two connections with the same name", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn(), bridgeConn()], bridgeOpts()), /two bridged connections from "app" are named "app-db"/],
  ["two connections sharing an endpoint path", () => lowerBridgedConnections(bridgeBundles(), [bridgeConn("a"), bridgeConn("b")], bridgeOpts()), /connection "b" \(from "app"\): two bridged connections from "app" share the endpoint path/],
];
for (const [label, run, re] of bridgedRefusals) {
  test(`lowerBridgedConnections refuses ${label}`, () => assert.throws(run, re));
}

test("lowerChannels: a kubernetes target yields a connect grant with the declared guestPort", () => {
  assert.deepEqual(
    lowerChannels(bridgeBundles(), [bridgeConn()], { bundle: "app", env: "local", channelDir: CH }).grants,
    [{ path: `${CH}/db.sql.sock`, guestPort: 3306 }],
  );
});

test("lowerChannels still refuses kubernetes → microvm and a cloudRun target", () => {
  const reverse = [
    { name: "app", kind: "external", executionMode: "", ports: [], placements: kPlace("kubernetes") },
    { name: "db", kind: "external", executionMode: "microvm", placements: [],
      ports: [{ name: "sql", port: 3306, appProtocol: "art.http", expose: "cluster" }] },
  ];
  assert.throws(
    () => lowerChannels(reverse, [bridgeConn()], { bundle: "app", env: "local", channelDir: CH }),
    /bundle "app" is placed "kubernetes"/,
  );
  const cloud = bridgeBundles();
  cloud[1].placements = kPlace("cloudRun");
  assert.throws(
    () => lowerChannels(cloud, [bridgeConn()], { bundle: "app", env: "local", channelDir: CH }),
    /"db" is placed "cloudRun", which is not lowered yet/,
  );
});
