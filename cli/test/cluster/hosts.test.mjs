// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The host link (ADR-0089 §1 to §4): workerd is a program a placed process
// runs, a bundle of kind `workerd` is a Worker inside another bundle's
// workerd, and every reader finds "inside" through one function, `hostOf`.
//
// Four things are held here:
//   - the link itself, on both shapes a bundle is read in;
//   - what holds an edge inside a host, as the declaration says it (§4);
//   - every refusal the parser gives, by name, for a file that writes the
//     link wrongly or asks of a hosted Worker what only a process has;
//   - that nothing of an edge inside a host is a placement's: each emitter
//     writes for a cluster with a hosted Worker what it writes without one.
//     (compose is held to the same in emit-compose.test.mjs.)
//
// Run with:
//   node --test cli/test/cluster/hosts.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { emitK8sDir, lowerDir } from "../../commands/cluster.mjs";
import { planFromToml } from "../fixtures/launch-plan.mjs";
import { PLACEMENT_KINDS, checkableBundle, lowerBridgedConnections, placementFor } from "../../lib/cluster/connections.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { GATEWAY_ARGS, GATEWAY_BINDINGS, GATEWAY_PLACEMENTS, GATEWAY_WORKER } from "../../lib/cluster/gateway-host.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import {
  BINDING_PROTOCOLS,
  envRowsOf,
  gatewayValueRows,
  hostNameIn,
  hostNameOf,
  hostOf,
  hostStartProblem,
  inputHosts,
  insideHost,
  insideHostHold,
  isHosted,
  placedConnections,
  placedEnvRows,
  runsGateway,
} from "../../lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { startOrder } from "../../lib/cluster/up.mjs";
import { addressFlags, authorityOf, workerConnections } from "../../lib/cluster/worker-connections.mjs";
import { objectsIn, stringsIn, wordsOf, writtenYaml } from "../fixtures/parsed.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

// ── The fixture ──────────────────────────────────────────────────────────
//
// `edge` is a bundle whose image runs workerd, with its own Worker, `edge`.
// `tool` is a Worker inside it. `api` is another process. Each test states
// only what it varies. `gateway()` writes `edge` as the gateway's host, whose
// own Worker is the gateway's: the one host whose config `cloister cluster
// generate` renders and the rails read (ADR-0090 §2, §8).

const HEAD = `
[metadata]
name = "hosts-fixture"
version = "0.0.1"

`;

/** `[[bundles.placements]]` rows, one per `[env, kind, manifest?]`. */
const placements = (rows) => rows.map(([env, kind, manifest]) => `
[[bundles.placements]]
env = "${env}"
kind = "${kind}"${manifest ? `\nmanifest = "${manifest}"` : ""}
`).join("");

/**
 * `[[bundles.<table>.env]]` rows. A row is `[name, connection]`, bound to a
 * connection, or `[name, fields]` with the row's other keys as TOML.
 */
const envRows = (table, rows) => rows.map(([name, row]) => `
[[bundles.${table}.env]]
name = "${name}"
${row.includes("=") ? row : `connection = "${row}"`}
`).join("");

/**
 * The host: an external bundle that names its own Worker.
 *
 * @param {object} [o]
 * @param {string} [o.name]
 * @param {string} [o.worker] its own Worker's name; "" for a bundle that runs no workerd
 * @param {Array<[string, string]>} [o.env] env rows bound to connections
 * @param {Array<[string, string, string?]>} [o.placed] placement rows
 * @param {string} [o.mode] executionMode
 * @param {string} [o.extra] more TOML, in the bundle's table
 * @param {string[] | null} [o.args] what it starts workerd with; null declares none
 * @param {string} [o.tier]
 * @param {string} [o.state] the state it keeps (ADR-0078 §4); "" for none
 */
function host({ name = "edge", worker = name, env = [], placed = [], mode = "", extra = "", args = ["serve", "/etc/workerd/config.capnp"], tier = "cluster", state = "" } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "${tier}"${worker === "" ? "" : `\nworkerdServiceName = "${worker}"`}
${extra}
[bundles.external]
image = "example.com/${name}:1"
entryPoint = "/usr/local/bin/workerd"${args === null ? "" : `\nargs = ${JSON.stringify(args)}`}${mode === "" ? "" : `\nexecutionMode = "${mode}"`}${state === "" ? "" : `\nstate = "${state}"`}
${envRows("external", env)}
[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"
${placements(placed)}`;
}

/**
 * `edge` as the gateway's host: its own Worker is the gateway's, it starts the
 * image's command, and it keeps the gateway's state. The parser places it on
 * compose only, the placement that gives it its config (ADR-0090 §4).
 */
const gateway = (o = {}) => host({ worker: GATEWAY_WORKER, args: [...GATEWAY_ARGS], state: "edge", ...o });

/**
 * A Worker inside `inside`'s workerd.
 *
 * @param {object} [o]
 * @param {string} [o.name]
 * @param {string | null} [o.worker] null writes no workerdServiceName
 * @param {string | null} [o.inside] null writes no host
 * @param {Array<[string, string]>} [o.env]
 * @param {string} [o.port] the `[[bundles.ports]]` text; "" for none
 * @param {string} [o.table] more keys under `[bundles.workerd]`
 * @param {string} [o.extra] more TOML, in the bundle's table
 * @param {string} [o.after] more TOML, after the bundle's ports
 * @param {string} [o.tier]
 */
const FETCH_PORT = `
[[bundles.ports]]
name = "fetch"
appProtocol = "art.http"
expose = "cluster"
`;
function hosted({ name = "tool", worker = name, inside = "edge", env = [], port = FETCH_PORT, table = "", extra = "", after = "", tier = "cluster" } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "workerd"
tier = "${tier}"${worker === null ? "" : `\nworkerdServiceName = "${worker}"`}
${extra}
[bundles.workerd]${inside === null ? "" : `\nhost = "${inside}"`}
${table}${envRows("workerd", env)}${port}${after}`;
}

/** An ordinary process, serving HTTP on 9000 and a SQL wire on 3306. */
function api({ name = "api", placed = [], mode = "", env = [] } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/${name}:1"
entryPoint = "/bin/${name}"${mode === "" ? "" : `\nexecutionMode = "${mode}"`}
${envRows("external", env)}
[[bundles.ports]]
name = "http"
port = 9000
appProtocol = "art.http"
expose = "cluster"

[[bundles.ports]]
name = "sql"
port = 3306
appProtocol = "art.mysql"
expose = "cluster"
${placements(placed)}`;
}

/** One `[[connections]]` row with one target per `[env, bundle, port]`. */
function connection(from, name, targets, { appProtocol = "art.http", minStrength = "" } = {}) {
  return `
[[connections]]
from = "${from}"
name = "${name}"
appProtocol = "${appProtocol}"${minStrength === "" ? "" : `\nminStrength = "${minStrength}"`}
${targets.map(([env, bundle, port]) => `
[[connections.targets]]
env = "${env}"
bundle = "${bundle}"
port = "${port}"
`).join("")}`;
}

const parse = (...parts) => parseTomlToCluster([HEAD, ...parts].join(""));

/** `text` as the literal a refusal is matched by: every character means itself. */
const literal = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

/** The edge both ways inside `edge`'s workerd, in `env`. */
const BOTH_WAYS = (env) => connection("edge", "tool", [[env, "tool", "fetch"]]) + connection("tool", "edge", [[env, "edge", "http"]]);

// ── The link, on both shapes ─────────────────────────────────────────────

test("hostOf: a bundle runs in its own process, and a hosted Worker in the bundle it names", async () => {
  const cluster = await parse(host(), hosted(), api());
  for (const shape of [cluster.bundles, cluster.bundles.map(checkableBundle)]) {
    const byName = new Map(shape.map((b) => [b.name, b]));
    const [edge, tool, other] = shape;
    assert.deepEqual([isHosted(edge), isHosted(tool), isHosted(other)], [false, true, false]);
    assert.deepEqual([hostNameOf(edge), hostNameOf(tool), hostNameOf(other)], ["", "edge", ""]);
    assert.equal(hostOf(edge, byName), edge);
    assert.equal(hostOf(tool, byName), edge);
    assert.equal(hostOf(other, byName), other);
    assert.deepEqual(shape.map((b) => hostNameIn(b, byName)), ["edge", "edge", "api"]);
    assert.equal(hostOf(undefined, byName), null);
  }
});

test("hostOf is exact: a Worker whose host is not declared has none, and nothing stands in for it", () => {
  // Handed to a reader without the parser's refusal in front of it.
  const stray = { name: "tool", workerdServiceName: "tool", kind: { workerd: { entryPoint: "", host: "nowhere", env: [] } } };
  const unnamed = { name: "bare", workerdServiceName: "bare", kind: { workerd: {} } };
  // A bundle that happens to carry the Worker's own name is not its host.
  const namesake = { name: "tool-host", workerdServiceName: "tool", kind: { external: { env: [] } } };
  const byName = new Map([stray, unnamed, namesake].map((b) => [b.name, b]));
  assert.equal(hostOf(stray, byName), null);
  assert.equal(hostOf(unnamed, byName), null);
  assert.throws(() => hostNameIn(stray, byName), literal('bundle "tool" names host "nowhere", which is not a declared bundle (ADR-0089 §3)'));
  assert.throws(() => hostNameIn(unnamed, byName), literal('bundle "bare" names host "", which is not a declared bundle (ADR-0089 §3)'));
  // With no host, no edge of it is inside one, so nothing drops it unseen.
  const c = { from: "tool", name: "x", targets: [{ env: "local", bundle: "tool-host", port: "http" }] };
  assert.equal(insideHost(c, byName), false);
  assert.deepEqual(placedConnections({ bundles: [stray, unnamed, namesake], connections: [c] }), [c]);
});

test("envRowsOf reads a bundle's rows where its kind keeps them", async () => {
  const cluster = await parse(host({ env: [["TOOL", "tool"]] }), hosted({ env: [["EDGE", "edge"]] }), BOTH_WAYS("compose"));
  const [edge, tool] = cluster.bundles;
  assert.deepEqual(envRowsOf(edge).map((r) => [r.name, r.connection]), [["TOOL", "tool"]]);
  assert.deepEqual(envRowsOf(tool).map((r) => [r.name, r.connection]), [["EDGE", "edge"]]);
  assert.deepEqual(envRowsOf(undefined), []);
});

test("insideHost, placedConnections, placedEnvRows: an edge inside a host is no placement's, and a Worker reads no variable but the gateway's values", async () => {
  const cluster = await parse(
    host({ env: [["TOOL", "tool"], ["API", "api"]] }),
    hosted({ env: [["EDGE", "edge"]] }),
    api(),
    BOTH_WAYS("compose"),
    connection("edge", "api", [["compose", "api", "http"]]),
  );
  const byName = new Map(cluster.bundles.map((b) => [b.name, b]));
  assert.deepEqual(cluster.connections.map((c) => [c.from, c.name, insideHost(c, byName)]), [
    ["edge", "tool", true],
    ["tool", "edge", true],
    ["edge", "api", false],
  ]);
  for (const bundles of [cluster.bundles, cluster.bundles.map(checkableBundle)]) {
    assert.deepEqual(placedConnections({ bundles, connections: cluster.connections }).map((c) => c.name), ["api"]);
  }
  // Each row of a bundle that names a Worker is a binding, which the
  // placement gives on workerd's command line, never as a variable
  // (ADR-0075 §14): the one that leaves the host as much as the one inside it.
  for (const b of cluster.bundles) assert.deepEqual(placedEnvRows(b), [], b.name);
  // A cluster with no hosted Worker loses no connection.
  const plain = await parse(host({ env: [["API", "api"]] }), api(), connection("edge", "api", [["compose", "api", "http"]]));
  assert.deepEqual(placedConnections(plain), plain.connections);
  // A process that names no Worker keeps every row as a variable.
  const process = await parse(host({ worker: "", env: [["API", "api"], ["LEVEL", 'value = "debug"']] }), api(), connection("edge", "api", [["compose", "api", "http"]]));
  assert.deepEqual(placedEnvRows(process.bundles[0]).map((r) => r.name), ["API", "LEVEL"]);
  // The gateway's host keeps its configuration values, a literal and a
  // secret alike, which its config takes from its environment (ADR-0090 §5),
  // and no binding.
  const values = [["API", "api"], ["LEVEL", 'value = "debug"'], ["KEY", 'secret = "edge-key"']];
  const gw = await parse(gateway({ env: values }), api(), connection("edge", "api", [["compose", "api", "http"]]));
  assert.deepEqual(placedEnvRows(gw.bundles[0]).map((r) => r.name), ["LEVEL", "KEY"]);
  assert.deepEqual(gatewayValueRows(gw.bundles[0]).map((r) => r.name), ["LEVEL", "KEY"]);
  assert.deepEqual(gatewayValueRows(process.bundles[0]), [], "a process is no gateway's host");
  assert.deepEqual(gatewayValueRows(cluster.bundles[0]), [], "nor is a host whose own Worker is another");
});

test("two bundles that each name a Worker are two workerds: only a shared host is inside", async () => {
  // The reading ADR-0089 retires took any bundle that named a Worker to be
  // inside the gateway's workerd.
  const cluster = await parse(
    host({ env: [["OTHER", "other"]] }),
    host({ name: "other" }),
    connection("edge", "other", [["compose", "other", "http"]]),
  );
  const byName = new Map(cluster.bundles.map((b) => [b.name, b]));
  assert.equal(insideHost(cluster.connections[0], byName), false);
  assert.deepEqual(placedConnections(cluster), cluster.connections);
});

// ── §1: workerd is not a placement ───────────────────────────────────────

test("a placement row of kind workerd is refused, and says what to place (ADR-0089 §1)", async () => {
  assert.ok(!PLACEMENT_KINDS.includes("workerd"));
  await assert.rejects(
    parse(host({ placed: [["prod", "workerd"]] })),
    literal(
      'bundle "edge" placement env "prod": "workerd" is not a placement. workerd is a program that a placed process runs, ' +
        "so place the bundle whose image runs it (microvm, compose, kubernetes, knative or cloudRun), and name its Worker in workerdServiceName. " +
        'A Worker inside another bundle\'s workerd is a bundle of kind "workerd" that names its host, and has no placement row (ADR-0089 §1)',
    ),
  );
});

// ── §2, §3: the link is written once, and refused by name when it is wrong ──

test("a host and a Worker inside it parse, and the Worker runs where its host is placed", async () => {
  const cluster = await parse(host({ mode: "microvm", placed: [["prod", "kubernetes", "edge.yaml"], ["local", "microvm"]] }), hosted());
  const [edge, tool] = cluster.bundles.map(checkableBundle);
  assert.deepEqual(cluster.bundles[1].kind, { workerd: { entryPoint: "", host: "edge", env: [] } });
  assert.deepEqual(cluster.bundles[1].ports, [{ name: "fetch", port: 0, socket: "", appProtocol: "art.http", expose: "cluster", loopbackOnly: false }]);
  // The Worker has no placement of its own in any environment.
  assert.deepEqual(["prod", "local", "elsewhere"].map((env) => placementFor(tool, env)), [null, null, null]);
  assert.deepEqual(["prod", "local", "elsewhere"].map((env) => placementFor(edge, env)), ["kubernetes", "microvm", null]);
});

const LINK_REFUSALS = [
  [
    "entryPoint, which is retired",
    () => parse(host(), hosted({ table: 'entryPoint = "src/tool.ts"\n' })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and sets entryPoint, which is retired: nothing read it. ' +
      "A Worker's code is declared where workerd reads it, in its host's workerd config. Remove entryPoint (ADR-0089 §3)",
  ],
  [
    "no host",
    () => parse(host(), hosted({ inside: null })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and names no host. ' +
      'Name the bundle whose workerd it runs in: [bundles.workerd] host = "<bundle>" (ADR-0089 §3)',
  ],
  [
    "no Worker",
    () => parse(host(), hosted({ worker: null })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and names no Worker. ' +
      'Set workerdServiceName to its service\'s name in the workerd config of "edge" (ADR-0089 §3)',
  ],
  [
    "itself as its host",
    () => parse(host(), hosted({ inside: "tool" })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and its host "tool" is the bundle itself (ADR-0089 §3)',
  ],
  [
    "a host that is not declared",
    () => parse(host(), hosted({ inside: "edg" })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and its host "edg" is not a declared bundle (declared: edge, tool) (ADR-0089 §3)',
  ],
  [
    "a host that is itself a Worker",
    () => parse(host(), hosted(), hosted({ name: "inner", inside: "tool" })),
    'bundle "inner" has kind "workerd", a Worker inside another bundle\'s workerd, and its host "tool" is itself a Worker, inside "edge". ' +
      "Name the bundle that runs the workerd (ADR-0089 §3)",
  ],
  [
    "a host that runs no workerd",
    () => parse(host({ worker: "" }), hosted()),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and its host "edge" names no Worker of its own, ' +
      'so nothing says its image runs workerd. Set workerdServiceName on "edge" (ADR-0089 §3)',
  ],
  [
    "a placement row",
    () => parse(host(), hosted({ after: placements([["prod", "compose"]]) })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and declares a placement row. ' +
      'It runs wherever its host is placed, and "edge" is the process: declare it there (ADR-0089 §3)',
  ],
  [
    "perTenant",
    () => parse(host(), hosted({ extra: "perTenant = true\n" })),
    'bundle "tool" has kind "workerd", a Worker inside another bundle\'s workerd, and declares perTenant. ' +
      'Its host is what runs once per tenant, and "edge" is the process: declare it there (ADR-0089 §3)',
  ],
  [
    "a Worker name another bundle of the same host has",
    () => parse(host(), hosted(), hosted({ name: "tool-two", worker: "tool" })),
    'bundles "tool" and "tool-two" both name the Worker "tool" in the workerd of "edge". ' +
      "A workerd config has one service of a name: give each bundle its own (ADR-0089 §2)",
  ],
  [
    "its host's own Worker name",
    () => parse(host(), hosted({ worker: "edge" })),
    'bundles "edge" and "tool" both name the Worker "edge" in the workerd of "edge". ' +
      "A workerd config has one service of a name: give each bundle its own (ADR-0089 §2)",
  ],
];

for (const [what, run, message] of LINK_REFUSALS) {
  test(`a hosted Worker that declares ${what} is refused by name (ADR-0089 §2, §3)`, async () => {
    await assert.rejects(run(), literal(message));
  });
}

test("a Worker's name is private to its host: two hosts may each have one of a name", async () => {
  const cluster = await parse(
    host(),
    hosted(),
    host({ name: "edge-b", worker: "edge" }),
    hosted({ name: "tool-b", worker: "tool", inside: "edge-b" }),
  );
  assert.deepEqual(cluster.bundles.map((b) => [b.name, b.workerdServiceName]), [["edge", "edge"], ["tool", "tool"], ["edge-b", "edge"], ["tool-b", "tool"]]);
});

test("a hosted Worker declares no limits: they are its host's, and the schema has nowhere to write them", async () => {
  // Limits live under [bundles.external.limits]. A kind-workerd bundle has
  // no such table, and the parser refuses any key the schema does not define:
  // a process's limits, image and execution mode among them.
  const undefinedKey = (path) =>
    literal(`cluster.toml declares "${path}", which the cluster.toml schema does not define (schema/cluster.toml.schema.json); refusing rather than dropping it`);
  await assert.rejects(parse(host(), hosted({ after: '\n[bundles.workerd.limits]\ncpu = "1"\n' })), undefinedKey("bundles[1].workerd.limits"));
  await assert.rejects(parse(host(), hosted({ table: 'image = "example.com/tool:1"\n' })), undefinedKey("bundles[1].workerd.image"));
  await assert.rejects(parse(host(), hosted({ table: 'executionMode = "microvm"\n' })), undefinedKey("bundles[1].workerd.executionMode"));
  // The table of a kind the bundle is not.
  await assert.rejects(
    parse(host(), hosted({ after: '\n[bundles.external.limits]\ncpu = "1"\n' })),
    literal('bundles[1].external is the table of kind = "external", and bundles[1].kind is "workerd": remove the table, or set kind = "external"'),
  );
});

// ── §3: a hosted Worker's env rows are bindings ─────────────────────────

const ROW_REFUSALS = [
  [
    "a literal",
    ["LEVEL", 'value = "debug"'],
    'bundle "tool" (the Worker "tool" in "edge"\'s workerd) declares env row "LEVEL" bound to no connection. A Worker reads the ' +
      "bindings its workerd config declares, and the one a row writes there is a service binding to a connection. Only the " +
      "gateway's config takes a value from its host's environment, the one cloister renders, so nothing would read this row. " +
      "Bind it to a connection, or remove it (ADR-0075 §14, ADR-0090 §5)",
  ],
  [
    "a secret",
    ["KEY", 'secret = "tool-key"'],
    'bundle "tool" (the Worker "tool" in "edge"\'s workerd) declares env row "KEY" bound to no connection.',
  ],
  [
    "an address kept in a secret",
    ["EDGE", 'connection = "edge"\nsecret = "edge-url"'],
    'bundle "tool" (the Worker "tool" in "edge"\'s workerd) reads connection "edge" as "EDGE", with its address kept in secret "edge-url". ' +
      "A Worker's binding takes its address from the placement that runs it, and cloister never reads a secret, so no placement can give it.",
  ],
  [
    "a path",
    ["EDGE", 'connection = "edge"\npath = "/v1"'],
    'bundle "tool" (the Worker "tool" in "edge"\'s workerd) reads connection "edge" as "EDGE" with path "/v1" appended. ' +
      "A binding reaches a Worker, or an address that is a host and port or a socket, with nowhere for a path",
  ],
  [
    "a name that is no identifier",
    ["EDGE-URL", "edge"],
    'bundle "tool" (the Worker "tool" in "edge"\'s workerd) reads connection "edge" as "EDGE-URL": a binding is read as env.<name>, ' +
      'and character "-" at 4 is not a letter, digit or underscore (ADR-0075 §14)',
  ],
];

for (const [what, row, message] of ROW_REFUSALS) {
  test(`a hosted Worker's env row that is ${what} is refused when the file is read (ADR-0089 §3)`, async () => {
    // It is no process, so a row of it that is not a binding is read by
    // nothing in any placement. Before, only the commands that write a
    // workerd config said so, and a cluster placed elsewhere kept the row.
    await assert.rejects(parse(host(), hosted({ env: [row] }), connection("tool", "edge", [["compose", "edge", "http"]])), literal(message));
  });
}

test("a host's own row that is no binding is refused when the file is read, as a hosted Worker's is (ADR-0075 §14)", async () => {
  // A bundle that names a Worker has its rows read as that Worker's
  // bindings, and every placement gives their addresses on workerd's command
  // line, so a literal on it is read by nothing in any placement. Before,
  // the commands that write a workerd config refused it, and `cluster lower`
  // and `runtime plan` wrote it as a variable workerd never reads.
  await assert.rejects(
    parse(host({ env: [["LEVEL", 'value = "debug"']] }), hosted()),
    literal('bundle "edge" (the Worker "edge" in "edge"\'s workerd) declares env row "LEVEL" bound to no connection.'),
  );
  // The parser's reading is the function every placement reads the bindings through.
  const cluster = await parse(host({ env: [["API", "api"]] }), hosted(), api(), connection("edge", "api", [["compose", "api", "http"]]));
  assert.deepEqual(workerConnections(cluster).map((r) => [r.bundle, r.name, r.service, r.external]), [["edge", "API", "edge.API", true]]);
});

test("no placement of a host reads its Worker's binding from a secret (ADR-0075 §14)", async () => {
  const placed = (secrets) => parse(
    host({ env: [["API", "api"]], placed: [["local", "kubernetes", "edge.yaml"]] }) + secrets,
    api({ placed: [["local", "kubernetes", "api.yaml"]] }),
    connection("edge", "api", [["local", "api", "http"]]),
  );
  await placed("");
  await assert.rejects(
    placed('\n[[bundles.placements.secrets]]\nvariable = "API"\nsecret = "api-url"\n'),
    literal(
      'bundle "edge" placement env "local": secrets row for variable "API": env API is a binding of the Worker "edge", which takes ' +
        "its address from the placement that runs it, so no secret can hold it (ADR-0075 §14)",
    ),
  );
});

test("a host with a binding that leaves its workerd declares the command it starts workerd with", async () => {
  // Every placement appends the binding's address to the host's args, and
  // a placement's arguments replace the image's command, so a host with none
  // would start with nothing but the address flags.
  await assert.rejects(
    parse(host({ env: [["API", "api"]], args: null }), api(), connection("edge", "api", [["compose", "api", "http"]])),
    literal('bundle "edge" runs workerd, and binding "edge.API" leaves it, so every placement gives the address on workerd\'s command line, after the bundle\'s args.'),
  );
  // A binding inside it is given no address, so a host whose bindings all
  // stay inside declares no command of its own.
  await parse(host({ env: [["TOOL", "tool"]], args: null }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]]));
});

test("a Worker whose binding leaves its workerd is named without \"=\", which ends the service's name in workerd's flag", async () => {
  // workerd reads --external-addr=<service>=<address> up to its first "=".
  await assert.rejects(
    parse(host({ worker: "edge=1", env: [["API", "api"]] }), api(), connection("edge", "api", [["compose", "api", "http"]])),
    literal('bundle "edge" (the Worker "edge=1" in "edge"\'s workerd) reads connection "api" as "API", which leaves its host'),
  );
  // A Worker whose bindings all stay inside its host is given no address.
  await parse(host({ worker: "edge=1", env: [["TOOL", "tool"]] }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]]));
});

// ── §3: a hosted Worker's port is its default entrypoint ────────────────

const PORT_REFUSALS = [
  [
    "a number",
    '\n[[bundles.ports]]\nname = "fetch"\nport = 8787\nappProtocol = "art.http"\nexpose = "cluster"\n',
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener, so its port takes no number and no socket: ' +
      "it is the Worker's default entrypoint, reached through a service binding (ADR-0089 §3)",
  ],
  [
    "a socket",
    '\n[[bundles.ports]]\nname = "fetch"\nsocket = "/run/tool/tool.sock"\nappProtocol = "art.http"\nexpose = "cluster"\n',
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener, so its port takes no number and no socket',
  ],
  [
    "two ports",
    `${FETCH_PORT}\n[[bundles.ports]]\nname = "admin"\nappProtocol = "art.http"\nexpose = "cluster"\n`,
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener. ' +
      "It has one default entrypoint, so it declares one port, and it declares 2 (ADR-0089 §3)",
  ],
  [
    "a port served on loopback alone",
    `${FETCH_PORT}loopbackOnly = true\n`,
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener, so it serves its port on no address, ' +
      "and loopbackOnly says nothing of it (ADR-0089 §3)",
  ],
  [
    "a port exposed at the edge",
    '\n[[bundles.ports]]\nname = "fetch"\nappProtocol = "art.http"\nexpose = "edge"\n',
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener, so nothing publishes its port on the host\'s loopback. ' +
      'Expose it "cluster", and reach it from a Worker of the same host (ADR-0089 §3)',
  ],
  [
    "a port a binding does not carry",
    '\n[[bundles.ports]]\nname = "fetch"\nappProtocol = "art.grpc"\nexpose = "cluster"\n',
    'bundle "tool" port "fetch": "tool" is a Worker inside "edge"\'s workerd and has no listener, so its port is reached through a service binding, ' +
      'which carries art.http and art.mcp-jsonrpc, not "art.grpc" (ADR-0089 §3)',
  ],
];

for (const [what, port, message] of PORT_REFUSALS) {
  test(`a hosted Worker that declares ${what} is refused by name (ADR-0089 §3)`, async () => {
    await assert.rejects(parse(host(), hosted({ port })), literal(message));
  });
}

test("a hosted Worker's port speaks what a binding carries, and may be declared and not exposed", async () => {
  assert.deepEqual([...BINDING_PROTOCOLS], ["art.http", "art.mcp-jsonrpc"]);
  for (const appProtocol of BINDING_PROTOCOLS) {
    const cluster = await parse(host(), hosted({ port: `\n[[bundles.ports]]\nname = "fetch"\nappProtocol = "${appProtocol}"\nexpose = "cluster"\n` }));
    assert.equal(cluster.bundles[1].ports[0].appProtocol, appProtocol);
  }
  const none = await parse(host(), hosted({ port: "" }));
  assert.deepEqual(none.bundles[1].ports, []);
});

// ── §3, §4: a hosted Worker as a connection end ──────────────────────────

test("an edge inside a host is declared as any connection, both ways, and bound to an env row", async () => {
  const cluster = await parse(host({ env: [["TOOL", "tool"]] }), hosted({ env: [["EDGE", "edge"]] }), BOTH_WAYS("compose"));
  assert.deepEqual(cluster.connections.map((c) => [c.from, c.targets[0].bundle, c.targets[0].port]), [["edge", "tool", "fetch"], ["tool", "edge", "http"]]);
  // Between two Workers the host runs for other bundles, too.
  const peers = await parse(host(), hosted({ env: [["SIGNER", "signer"]] }), hosted({ name: "signer" }), connection("tool", "signer", [["compose", "signer", "fetch"]]));
  assert.equal(insideHost(peers.connections[0], new Map(peers.bundles.map((b) => [b.name, b]))), true);
});

// What `insideHostHold` says of the fixture's two edges: to the Worker the
// gateway's host runs for `tool`, and to the host's own.
const HELD = 'the workerd config `cloister cluster generate` renders for "edge" from this declaration, which every placement of "edge" gives it to serve, names "tool"\'s Worker only where a connection declared to it is bound, and no socket serves it (lint:bundle-isolation Inv 19 holds the rendered config). "edge" starts workerd with nothing that opens another way in. So a Worker with no connection to "tool" has no path to it. A caller that relays requests extends this to whoever can reach it, which is that caller\'s own edge';
// In a host whose own Worker is not the gateway's: nothing renders its config.
const UNRENDERED = 'nothing renders "edge"\'s workerd config. `cloister cluster generate` renders one, for the host whose own Worker is the gateway\'s, "cloister" (ADR-0090 §2), and a second host\'s is not decided yet (ADR-0090, "Not decided here")';
const ELSEWHERE = `${UNRENDERED}. So no config cloister writes carries this binding, and no rail reads what names "tool"'s Worker in the one "edge" serves`;
const OWN = '"edge"\'s own Worker is the one its sockets serve, so whoever reaches a port of "edge" reaches it: this binding adds a caller and holds none back';
const UNREAD = (problem) => `${problem}. What the process opens beside its config is then not known (workerd's --debug-port, for one, reaches every service in it), so nothing shows the binding is the only way to "tool"`;
const DEBUG_PORT = ["serve", "--debug-port=127.0.0.1:9229", "/etc/workerd/config.capnp"];

test("hostStartProblem reads one command line, and names anything else as not read", () => {
  const start = (args) => hostStartProblem({ name: "edge", kind: { external: { args } } });
  for (const args of [
    ["serve", "/etc/workerd/config.capnp"],
    ["serve", "--experimental", "/etc/workerd/config.capnp"],
    ["serve", "/etc/workerd/config.capnp", "--experimental"],
    // An import path names where the config's imports are found (ADR-0090 §1).
    ["serve", "--experimental", "-I/usr/share", "/etc/cloister/config.capnp"],
    ["serve", "--import-path=/usr/share", "-Idist", "c.capnp"],
  ]) assert.equal(start(args), null, args.join(" "));
  // The checkable shape, which the parser's checks read.
  assert.equal(hostStartProblem({ name: "edge", kind: "external", args: ["serve", "c.capnp"] }), null);
  assert.equal(hostStartProblem({ name: "edge", kind: "external", args: [] }), '"edge" declares no args, so the command line its image starts workerd with is not declared');

  const notRead = (option) => `"edge" starts workerd with ${JSON.stringify(option)}, an option not read here`;
  for (const [args, problem] of [
    [[], '"edge" declares no args, so the command line its image starts workerd with is not declared'],
    [["compile", "c.capnp"], '"edge" starts workerd with "compile" first, and the command read here is "serve"'],
    // What opens the process beside its config, and what moves a listener.
    [DEBUG_PORT, notRead("--debug-port=127.0.0.1:9229")],
    [["serve", "--inspector-addr=0.0.0.0:9229", "c.capnp"], notRead("--inspector-addr=0.0.0.0:9229")],
    [["serve", "-i0.0.0.0:9229", "c.capnp"], notRead("-i0.0.0.0:9229")],
    [["serve", "--socket-addr=http=*:9999", "c.capnp"], notRead("--socket-addr=http=*:9999")],
    [["serve", "--socket-fd=http=3", "c.capnp"], notRead("--socket-fd=http=3")],
    // What it does not know is not read either, whatever it does.
    [["serve", "--verbose", "c.capnp"], notRead("--verbose")],
    [["serve", "--external-addr=PEER=10.0.0.1:80", "c.capnp"], notRead("--external-addr=PEER=10.0.0.1:80")],
    [["serve", "--", "c.capnp"], notRead("--")],
    // An import path given apart from its directory: the directory would be
    // read as the config file.
    [["serve", "-I", "/usr/share", "c.capnp"], notRead("-I")],
    [["serve", "--import-path", "/usr/share", "c.capnp"], notRead("--import-path")],
    // The config file, once: a second name would be a constant in it.
    [["serve", "--experimental"], '"edge" starts workerd with 0 arguments that are not options, and one is read: its config file'],
    [["serve", "c.capnp", "other"], '"edge" starts workerd with 2 arguments that are not options ("c.capnp", "other"), and one is read: its config file'],
  ]) assert.equal(start(args), problem, args.join(" "));
});

test("insideHostHold: capability to a Worker the gateway's host runs for another bundle, none to its own, none in a host whose config nothing renders, none when its command line is not read", async () => {
  const cluster = await parse(gateway(), hosted());
  const [edge, tool] = cluster.bundles;
  assert.deepEqual(insideHostHold(edge, tool), { strength: "capability", why: HELD });
  assert.deepEqual(insideHostHold(edge, edge), { strength: "none", why: OWN });
  // Both shapes say the same.
  assert.deepEqual(insideHostHold(checkableBundle(edge), checkableBundle(tool)), { strength: "capability", why: HELD });
  assert.deepEqual(insideHostHold(checkableBundle(edge), checkableBundle(edge)), { strength: "none", why: OWN });
  assert.deepEqual([edge, checkableBundle(edge), tool, checkableBundle(tool)].map(runsGateway), [true, true, false, false]);

  // A host whose own Worker is not the gateway's: no config cloister renders
  // carries the binding, and no rail reads the one the host serves.
  const [other] = (await parse(host(), hosted())).bundles;
  assert.deepEqual([runsGateway(other), runsGateway(checkableBundle(other))], [false, false]);
  assert.deepEqual(insideHostHold(other, tool), { strength: "none", why: ELSEWHERE });
  assert.deepEqual(insideHostHold(checkableBundle(other), checkableBundle(tool)), { strength: "none", why: ELSEWHERE });
  assert.deepEqual(insideHostHold(other, other), { strength: "none", why: OWN });

  const [open] = (await parse(host({ args: DEBUG_PORT }), hosted())).bundles;
  const unread = { strength: "none", why: UNREAD('"edge" starts workerd with "--debug-port=127.0.0.1:9229", an option not read here') };
  assert.deepEqual(insideHostHold(open, tool), unread);
  assert.deepEqual(insideHostHold(checkableBundle(open), checkableBundle(tool)), unread);
  // Its own Worker is none for the reason that does not depend on the command line.
  assert.deepEqual(insideHostHold(open, open), { strength: "none", why: OWN });
});

test("an edge inside a host is held to its minStrength when the file is read, by what the declaration says holds it", async () => {
  // To a Worker the gateway's host runs for another bundle: every minimum is
  // met.
  for (const minStrength of ["none", "policy", "capability"]) {
    const cluster = await parse(gateway(), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]], { minStrength }));
    assert.equal(cluster.connections[0].minStrength, minStrength);
  }
  const refusal = (from, to, why, minStrength = "policy") =>
    `: minStrength "${minStrength}" is not met — "${from}" and "${to}" run in one workerd, "edge"'s, and the edge between them is "none": ${why} (ADR-0089 §4)`;
  // In a host whose config nothing renders: none, wherever the host is
  // placed, so any minimum above it is refused.
  for (const [env, placement] of [["compose", {}], ["local", { mode: "microvm" }], ["prod", { placed: [["prod", "kubernetes", "edge.yaml"]] }]]) {
    await assert.rejects(
      parse(host(placement), hosted(), connection("edge", "tool", [[env, "tool", "fetch"]], { minStrength: "capability" })),
      literal(`connection "tool" (from "edge") env "${env}"${refusal("edge", "tool", ELSEWHERE, "capability")}`),
    );
  }

  // To the host's own Worker: none, so any minimum above it is refused. A
  // microVM's capability is about the process's edges, and this one is inside.
  await assert.rejects(
    parse(host({ mode: "microvm" }), hosted(), connection("tool", "edge", [["local", "edge", "http"]], { minStrength: "policy" })),
    literal(`connection "edge" (from "tool") env "local"${refusal("tool", "edge", OWN)}`),
  );
  assert.equal((await parse(host(), hosted(), connection("tool", "edge", [["compose", "edge", "http"]], { minStrength: "none" }))).connections[0].minStrength, "none");

  // A host whose command line is not read: none, to any Worker in it.
  await assert.rejects(
    parse(host({ args: DEBUG_PORT }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]], { minStrength: "policy" })),
    literal(`connection "tool" (from "edge") env "compose"${refusal("edge", "tool", UNREAD('"edge" starts workerd with "--debug-port=127.0.0.1:9229", an option not read here'))}`),
  );
  await assert.rejects(
    parse(host({ args: null }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]], { minStrength: "policy" })),
    literal(refusal("edge", "tool", UNREAD('"edge" declares no args, so the command line its image starts workerd with is not declared'))),
  );
  // With no minimum the file parses, and the graph says what holds the edge.
  await parse(host({ args: DEBUG_PORT }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]]));
});

test("an edge inside a host targets one bundle: the binding is in a config that is one for every environment", async () => {
  await assert.rejects(
    parse(host(), hosted(), api(), connection("edge", "tool", [["compose", "tool", "fetch"], ["prod", "api", "http"]])),
    literal(
      'connection "tool" (from "edge") targets "tool", which runs in the same workerd as "edge" (host "edge"), and also "api". ' +
        "The binding is in the host's workerd config, which is one for every environment, so a connection inside a host targets one bundle (ADR-0089 §4)",
    ),
  );
  // The same bundle in two environments is one target.
  const cluster = await parse(
    host({ mode: "microvm", placed: [["prod", "kubernetes", "edge.yaml"], ["local", "microvm"]] }),
    hosted(),
    connection("edge", "tool", [["prod", "tool", "fetch"], ["local", "tool", "fetch"]]),
  );
  assert.deepEqual(cluster.connections[0].targets.map((t) => t.env), ["prod", "local"]);
});

test("an edge inside a host exists where the host is placed, and is refused for an environment it is not in", async () => {
  await assert.rejects(
    parse(host({ placed: [["prod", "kubernetes", "edge.yaml"]] }), hosted(), connection("edge", "tool", [["staging", "tool", "fetch"]])),
    literal('connection "tool" (from "edge") env "staging": "edge" and "tool" run inside "edge", which has no placement for env "staging", so the edge does not exist there'),
  );
});

test("an edge inside a host, and any edge from a Worker, speaks what a service binding carries", async () => {
  // Inside: the target's port has to speak it first, so the port is refused.
  // The connection's own refusal is reached from a host with a SQL port.
  await assert.rejects(
    parse(
      host() + '\n[[bundles.ports]]\nname = "sql"\nport = 3306\nappProtocol = "art.mysql"\nexpose = "cluster"\n',
      hosted(),
      connection("tool", "db", [["compose", "edge", "sql"]], { appProtocol: "art.mysql" }),
    ),
    literal(
      'connection "db" (from "tool") env "compose": "tool" and "edge" run in one workerd, "edge"\'s, so the edge is a service binding, ' +
        'which carries art.http and art.mcp-jsonrpc, not "art.mysql" (ADR-0075 §14, and ADR-0069 §3 for a SQL wire)',
    ),
  );
  // Out of the host: the Worker's side of the rule (ADR-0069 §3).
  await assert.rejects(
    parse(host(), hosted(), api(), connection("tool", "db", [["compose", "api", "sql"]], { appProtocol: "art.mysql" })),
    literal(
      'connection "db" (from "tool") env "compose": "tool" is a Worker inside "edge"\'s workerd, and a Worker dials through a service binding, ' +
        'which carries art.http and art.mcp-jsonrpc, not "art.mysql" (ADR-0075 §14, and ADR-0069 §3 for a SQL wire)',
    ),
  );
});

test("a hosted Worker is reached only from inside its host: a caller outside is told to target the host", async () => {
  await assert.rejects(
    parse(host(), hosted(), api(), connection("api", "tool", [["compose", "tool", "fetch"]])),
    literal(
      'connection "tool" (from "api") env "compose": "tool" is a Worker inside "edge"\'s workerd, and "api" runs outside it. ' +
        'A hosted Worker has no listener, so it is reached only from inside its host: target "edge", whose ports are what a caller outside dials (ADR-0089 §4)',
    ),
  );
  // A Worker of another host is outside too, and is told whose it is inside.
  await assert.rejects(
    parse(host(), hosted(), host({ name: "edge-b" }), hosted({ name: "tool-b", inside: "edge-b" }), connection("tool-b", "tool", [["compose", "tool", "fetch"]])),
    literal(
      'connection "tool" (from "tool-b") env "compose": "tool" is a Worker inside "edge"\'s workerd, and "tool-b" runs inside "edge-b"\'s. ' +
        'A hosted Worker has no listener, so it is reached only from inside its host: target "edge"',
    ),
  );
});

test("a hosted Worker's connection out of its host is its host's process's, and the host is the end placed", async () => {
  // To another process, and to another host's: the host's process dials each
  // (ADR-0089 §4, "Ends in two hosts"), and the Worker names the edge.
  const out = await parse(host(), hosted({ env: [["API", "api"]] }), api(), connection("tool", "api", [["compose", "api", "http"]]));
  assert.deepEqual(out.connections.map((c) => [c.from, c.name]), [["tool", "api"]]);
  await parse(host(), hosted({ env: [["EDGE_B", "edge-b"]] }), host({ name: "edge-b" }), connection("tool", "edge-b", [["compose", "edge-b", "http"]]));
  // The host is the end placed in each environment the edge names.
  await assert.rejects(
    parse(
      host({ placed: [["prod", "kubernetes", "edge.yaml"]] }),
      hosted(),
      api({ placed: [["prod", "kubernetes", "api.yaml"], ["staging", "kubernetes", "api.yaml"]] }),
      connection("tool", "api", [["staging", "api", "http"]]),
    ),
    literal('bundle "edge" runs the Worker "tool", which is the from of connection "api", but has no placement for env "staging"'),
  );
});

// ── §4: the graph reads the edge through the host ────────────────────────

test("cluster graph: an edge inside a host is a service binding where the host is placed, capability to a Worker the gateway's host runs and none to its own", async () => {
  const cluster = await parse(
    gateway({ env: [["TOOL", "tool"]] }),
    hosted({ env: [["EDGE", "edge"]] }),
    connection("edge", "tool", [["compose", "tool", "fetch"]], { minStrength: "capability" }),
    connection("tool", "edge", [["compose", "edge", "http"]]),
  );
  const graph = clusterGraph(cluster, "compose");
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.carrier, e.strength, e.minStrength, e.meetsMinimum, e.why]), [
    ["edge", "tool", 'inside "edge"\'s workerd (compose), a service binding to the Worker "tool"', "capability", "capability", true, HELD],
    ["tool", "edge", `inside "edge"'s workerd (compose), a service binding to the Worker "${GATEWAY_WORKER}"`, "none", "none", true, OWN],
  ]);
  assert.deepEqual(graph.counts, { none: 1, policy: 0, capability: 1 });
  const text = renderGraph(graph);
  assert.ok(text.includes('edge → tool   [capability]   connection "tool"'), text);
  assert.ok(text.includes(`  held by: ${HELD}`), text);
  assert.ok(text.includes('tool → edge   [none]   connection "edge"'), text);
  assert.ok(text.includes(`  held by: ${OWN}`), text);

  // A host whose config nothing renders. The binding is named under each
  // placement of the host, and nothing holds it in any: no rail reads the
  // config it would be in.
  const elsewhere = await parse(
    host({ mode: "microvm", placed: [["prod", "kubernetes", "edge.yaml"], ["local", "microvm"]], env: [["TOOL", "tool"]] }),
    hosted({ env: [["EDGE", "edge"]] }),
    connection("edge", "tool", [["prod", "tool", "fetch"], ["local", "tool", "fetch"]]),
    connection("tool", "edge", [["prod", "edge", "http"]]),
  );
  const prod = clusterGraph(elsewhere, "prod");
  assert.deepEqual(prod.edges.map((e) => [e.from, e.to, e.carrier, e.strength, e.why]), [
    ["edge", "tool", 'inside "edge"\'s workerd (kubernetes), a service binding to the Worker "tool"', "none", ELSEWHERE],
    ["tool", "edge", 'inside "edge"\'s workerd (kubernetes), a service binding to the Worker "edge"', "none", OWN],
  ]);
  const local = clusterGraph(elsewhere, "local");
  assert.deepEqual(local.edges.map((e) => [e.carrier, e.strength, e.why]), [['inside "edge"\'s workerd (microvm), a service binding to the Worker "tool"', "none", ELSEWHERE]]);
  assert.deepEqual(local.elsewhere, [{ from: "tool", name: "edge", envs: ["prod"] }]);
});

test("cluster graph: an edge inside a host whose command line is not read is none, and says what was not read", async () => {
  const cluster = await parse(host({ args: DEBUG_PORT }), hosted(), connection("edge", "tool", [["compose", "tool", "fetch"]]));
  assert.deepEqual(clusterGraph(cluster, "compose").edges.map((e) => [e.strength, e.why]), [
    ["none", UNREAD('"edge" starts workerd with "--debug-port=127.0.0.1:9229", an option not read here')],
  ]);
});

test("cluster graph: handed an edge inside a host that is not placed, it credits nothing and says why", () => {
  // The parser refuses this file; the graph does not lean on that.
  const edge = { name: "edge", tier: "cluster", workerdServiceName: "edge", kind: { external: { env: [], executionMode: "" } }, ports: [], placements: [{ env: "prod", kind: "kubernetes", manifest: "edge.yaml" }] };
  const tool = { name: "tool", tier: "cluster", workerdServiceName: "tool", kind: { workerd: { entryPoint: "", host: "edge", env: [] } }, ports: [{ name: "fetch", port: 0, socket: "", appProtocol: "art.http", expose: "cluster" }] };
  const cluster = { bundles: [edge, tool], connections: [{ from: "edge", name: "tool", appProtocol: "art.http", minStrength: "", targets: [{ env: "staging", bundle: "tool", port: "fetch" }] }] };
  assert.deepEqual(clusterGraph(cluster, "staging").edges.map((e) => [e.carrier, e.strength, e.why]), [[
    'inside "edge"\'s workerd (unplaced), a service binding to the Worker "tool"',
    "none",
    '"edge" has no placement in this environment, so the workerd the edge is inside does not run here',
  ]]);
});

// ── §4: nothing of an edge inside a host is a placement's ────────────────
//
// For each placement: the cluster with a Worker inside `edge` and the edge
// both ways, and the cluster without them. What the placement writes for the
// processes is the same.

/** The two clusters, with `edge` and `api` placed by `placed`. */
function pair({ edgePlaced, apiPlaced, env, edgeMode = "", apiMode = "" }) {
  const out = connection("edge", "api", [[env, "api", "http"]]);
  return {
    with: [
      HEAD,
      host({ placed: edgePlaced, mode: edgeMode, env: [["TOOL", "tool"], ["API", "api"]] }),
      hosted({ env: [["EDGE", "edge"]] }),
      api({ placed: apiPlaced, mode: apiMode }),
      BOTH_WAYS(env),
      out,
    ].join(""),
    without: [HEAD, host({ placed: edgePlaced, mode: edgeMode, env: [["API", "api"]] }), api({ placed: apiPlaced, mode: apiMode }), out].join(""),
  };
}

function inDir(toml, run) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-hosts-"));
  writeFileSync(join(dir, "cluster.toml"), toml);
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** What the host's lowered file says in its header of its row bound to the edge inside it: the one thing the Worker adds. */
const INSIDE_SECTION = ["Nothing written here:", '  - binding TOOL: connection "tool" stays inside this bundle\'s workerd, so it is a service binding in its workerd config'];

/** `lines` without the one run of them that is `section`: a section that is not there once is refused. */
function withoutSection(lines, section) {
  const at = lines.flatMap((_, i) => (section.every((line, j) => lines[i + j] === line) ? [i] : []));
  assert.equal(at.length, 1, `expected ${JSON.stringify(section)} once in:\n${lines.join("\n")}`);
  return [...lines.slice(0, at[0]), ...lines.slice(at[0] + section.length)];
}

for (const kind of ["kubernetes", "knative"]) {
  test(`cluster lower (${kind}): the host's workload is the one written without the Worker, and the header names the binding`, async () => {
    const both = pair({ env: "prod", edgePlaced: [["prod", kind, "edge.yaml"]], apiPlaced: [["prod", "kubernetes", "api.yaml"]] });
    const lowered = {};
    for (const [which, toml] of Object.entries(both)) {
      await inDir(toml, async (dir) => {
        const { written } = await lowerDir({ root: dir, env: "prod" });
        // The hosted Worker is no workload: nothing is written for it.
        assert.deepEqual(written, ["edge.yaml", "api.yaml"], which);
        lowered[which] = Object.fromEntries(written.map((file) => [file, readFileSync(join(dir, file), "utf8")]));
      });
    }
    // api's file is the same to the byte: the Worker is not among its callers.
    assert.equal(lowered.with["api.yaml"], lowered.without["api.yaml"]);
    // The host's differs by one section of its header, which says where the row went.
    const [host, hostWithout] = [lowered.with["edge.yaml"], lowered.without["edge.yaml"]].map(writtenYaml);
    assert.deepEqual({ ...host, header: withoutSection(host.header, INSIDE_SECTION) }, hostWithout);
    assert.equal(stringsIn(host.documents).some((s) => s === "TOOL" || s === "EDGE"), false);
    // The binding that leaves the host is given to workerd after its args, at
    // the address of the connection's target, and no variable holds it
    // (ADR-0075 §14). Before, it was a variable, which workerd never reads.
    const [container] = host.documents[0].spec.template.spec.containers;
    assert.deepEqual(container.args, ["serve", "/etc/workerd/config.capnp", "--external-addr=edge.API=api.api.svc.cluster.local:9000"]);
    assert.equal(container.env, undefined);
  });
}

test("cluster k8s: no policy admits a Worker inside the pod, and what it writes is what it writes without one", async () => {
  const both = pair({ env: "prod", edgePlaced: [["prod", "kubernetes", "edge.yaml"]], apiPlaced: [["prod", "kubernetes", "api.yaml"]] });
  const emitted = {};
  for (const [which, toml] of Object.entries(both)) {
    await inDir(toml, async (dir) => {
      await lowerDir({ root: dir, env: "prod" });
      const out = join(dir, "k8s");
      const written = await emitK8sDir({ root: dir, env: "prod", out });
      emitted[which] = {
        files: Object.fromEntries(written.files.map((f) => [f, readFileSync(join(out, f), "utf8")])),
        references: written.references,
        unreferenced: written.unreferenced,
      };
    });
  }
  // A namespace, the lowered workload, its policies and its quota for each process, and nothing for the Worker.
  const FILES = ["edge", "api"].flatMap((name) => ["00-namespace", `10-${name}`, "20-networkpolicy", "20-resourcequota"].map((file) => `${name}/${file}.yaml`));
  assert.deepEqual(Object.keys(emitted.with.files), FILES);
  assert.deepEqual(Object.keys(emitted.without.files), FILES);
  // The host's workload is carried as `cluster lower` wrote it, header
  // included, and every other file is the same to the byte.
  const HOST_FILE = "edge/10-edge.yaml";
  const { [HOST_FILE]: hostText, ...rest } = emitted.with.files;
  const { [HOST_FILE]: hostTextWithout, ...restWithout } = emitted.without.files;
  assert.deepEqual(rest, restWithout);
  const [host, hostWithout] = [hostText, hostTextWithout].map(writtenYaml);
  assert.deepEqual({ ...host, header: withoutSection(host.header, INSIDE_SECTION) }, hostWithout);
  // The host's policies admit no caller but its own pods: the Worker that calls it is in one.
  assert.deepEqual(objectsIn(emitted.with.files["edge/20-networkpolicy.yaml"]).map((o) => [o.metadata.name, o.spec.policyTypes, o.spec.ingress]), [
    ["cloister-default-deny-ingress", ["Ingress"], [{ from: [{ podSelector: {} }] }]],
    ["cloister-admits-edge", ["Ingress"], undefined],
    ["cloister-calls-edge", ["Egress"], undefined],
  ]);
  // The one address the host's container holds is its connection to `api`,
  // in the flag after its args.
  assert.deepEqual(emitted.with.references.map((r) => [r.bundle, r.where, r.to, r.connections]), [["edge", "args", "api", ["api"]]]);
  assert.deepEqual(emitted.with.references, emitted.without.references);
  assert.deepEqual([emitted.with.unreferenced, emitted.without.unreferenced], [[], []]);
  // Nothing else names the Worker, as a caller or as a target, in a header or a document.
  for (const [file, text] of Object.entries(rest)) assert.equal(wordsOf(writtenYaml(text)).some((s) => /\btool\b/.test(s)), false, file);
});

const ADMITS = tableAdmits({
  "linux/arm64": { admitted: ["linux/arm64", "linux/arm64/v8"], overlapping: ["linux/arm64", "linux/arm64/v8"] },
});
// Each bundle declares example.com/<name>:1, an image that names a registry,
// pinned in [[images]] by that reference (ADR-0083 §1).
const lock = {
  images: ["edge", "api"].map((name) => ({
    ref: `example.com/${name}:1`,
    digest: `sha256:${"a".repeat(64)}`,
    rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"b".repeat(64)}`, image: `sha256:${"a".repeat(64)}` }],
  })),
};
const plan = (toml, bundle) => planFromToml(toml, lock, {
  rootfsInCas: () => ({ present: true, casRoot: "/cas" }),
  guestPlatform: () => "linux/arm64",
  platformAdmits: ADMITS,
  bundle,
  workspace: "/workspace",
  controlSocket: `/tmp/${bundle}.sock`,
  env: "local",
  channelDir: "/tmp/cloister-host-runtime/ch",
});

test("runtime plan (microvm): the host's plan is the one written without the Worker, and a Worker has no plan", async () => {
  const both = pair({ env: "local", edgePlaced: [], apiPlaced: [], edgeMode: "microvm", apiMode: "microvm" });
  for (const bundle of ["edge", "api"]) {
    assert.deepEqual(await plan(both.with, bundle), await plan(both.without, bundle), bundle);
  }
  // No grant presents the binding inside the host, and no variable holds a
  // binding: the one that leaves it is given to workerd on its command line,
  // at the guest port its grant presents (ADR-0075 §14).
  const edge = await plan(both.with, "edge");
  assert.equal(edge.environment, undefined);
  assert.deepEqual(edge.artifact.args, ["serve", "/etc/workerd/config.capnp", "--external-addr=edge.API=127.0.0.1:9000"]);
  assert.deepEqual(edge.confinement.unixSocket.allow.filter((g) => g.mode !== "bind").map((g) => g.guestPort), [9000]);
  assert.equal(JSON.stringify(edge).includes("tool"), false);
  await assert.rejects(plan(both.with, "tool"), literal('bundle "tool" is not an external bundle'));
});

test("cluster up: a Worker is not started, starts no ordering, and is listed with the bundle it runs in", async () => {
  const both = pair({ env: "local", edgePlaced: [], apiPlaced: [], edgeMode: "microvm", apiMode: "microvm" });
  const withWorker = startOrder(await parseTomlToCluster(both.with), "local");
  const without = startOrder(await parseTomlToCluster(both.without), "local");
  assert.deepEqual(withWorker.order, ["api", "edge"]);
  assert.deepEqual(withWorker.order, without.order);
  assert.deepEqual(without.skipped, []);
  assert.deepEqual(withWorker.skipped, [{ name: "tool", reason: 'a Worker inside "edge"\'s workerd; it runs where "edge" does' }]);
  // The edge both ways inside the host would be a cycle between two processes.
  // It is none: neither end of it is started on its own.
  const cycle = await parse(host({ mode: "microvm" }), hosted(), BOTH_WAYS("local"));
  assert.deepEqual(startOrder(cycle, "local").order, ["edge"]);
});

// ── §4, "Ends in two hosts": a Worker's edge out of its host ─────────────
//
// For each placement: cluster A, where the Worker `tool` inside `edge`
// declares the connection to `api`, and cluster B, where `edge` declares it.
// `edge`'s process dials it in both, so what a placement writes for A is what
// it writes for B, but for the names that say who declared the edge: the
// Worker's binding, the policy named for the connection, and the words that
// say whose it is.

/** The two clusters, with `edge` and `api` placed by `placed`. */
function outPair({ edgePlaced, apiPlaced, env, edgeMode = "", apiMode = "", runsGateway = false }) {
  const reach = (from) => connection(from, "api", [[env, "api", "http"]]);
  const edge = runsGateway ? gateway : host;
  return {
    worker: [HEAD, edge({ placed: edgePlaced, mode: edgeMode }), hosted({ env: [["API", "api"]] }), api({ placed: apiPlaced, mode: apiMode }), reach("tool")].join(""),
    host: [HEAD, edge({ placed: edgePlaced, mode: edgeMode, env: [["API", "api"]] }), hosted(), api({ placed: apiPlaced, mode: apiMode }), reach("edge")].join(""),
  };
}

/**
 * What a placement writes for cluster A, as data, with each name that says
 * the Worker declared the edge replaced by what it writes for B, in every
 * string, key or value. Each must be written: a name A does not write is not
 * a difference the comparison holds.
 */
function asHostDeclared(written, names) {
  const found = new Set();
  const replaced = (value) => {
    if (typeof value === "string") {
      let out = value;
      for (const [worker, host] of names) {
        if (out.includes(worker)) found.add(worker);
        out = out.replaceAll(worker, () => host);
      }
      return out;
    }
    if (Array.isArray(value)) return value.map(replaced);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [replaced(k), replaced(v)]));
    return value;
  };
  const out = replaced(written);
  for (const [worker] of names) assert.ok(found.has(worker), `expected ${JSON.stringify(worker)} in:\n${JSON.stringify(written, null, 2)}`);
  return out;
}
/** The binding is the Worker's, and its external service is named for it. */
const BINDING = ["tool.API", "edge.API"];
/** The target's workload lists each caller by the process that dials. */
const CALLER = ["edge (for tool, a Worker inside it).", "edge."];
/** The target's policy says whose connection each of its rules admits. */
const POLICY = ['connection "api" from "tool"', 'connection "api" from "edge"'];

test("compose: a Worker's edge out of its host is its host's, and only the binding's name says whose", async () => {
  const both = outPair({ env: "compose", edgePlaced: [], apiPlaced: [] });
  const emitted = {};
  for (const [which, toml] of Object.entries(both)) {
    const warnings = [];
    emitted[which] = { yaml: emitCompose(await parseTomlToCluster(toml), new Map(), { warn: (m) => warnings.push(m) }), warnings };
  }
  assert.deepEqual(asHostDeclared(writtenYaml(emitted.worker.yaml), [BINDING]), writtenYaml(emitted.host.yaml));
  assert.deepEqual(emitted.worker.warnings, emitted.host.warnings);
  // The host's container is on the network to the target, and is given the address.
  const { edge } = objectsIn(emitted.worker.yaml)[0].services;
  assert.deepEqual([edge.command, edge.networks], [["serve", "/etc/workerd/config.capnp", "--external-addr=tool.API=api:9000"], ["inside.edge.api"]]);
});

// The gateway names, in each request through a binding that leaves its host,
// the authority of the address the host dials that binding at, and answers to
// the name the host has on its placement's network. The placement gives the
// host each as a variable (ADR-0075 §18). The parser places the gateway's host
// only where it is given its config (GATEWAY_PLACEMENTS, ADR-0090 §4). Each of
// those placements starts it here, so one added to the list fails these tests
// until it is started below. `dialled` is the URL the placement gives the
// bundle "caller" to reach it by, over the connection "gateway".
const GATEWAY_STARTS = {
  compose: async (toml) => {
    const { edge, caller } = objectsIn(emitCompose(await parseTomlToCluster(toml), new Map(), { warn: () => {} }))[0].services;
    const variables = (service) => Object.fromEntries((service?.environment ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
    return { args: edge.command, environment: variables(edge), dialled: variables(caller).GATEWAY_URL };
  },
  kubernetes: (toml) => inDir(toml, async (dir) => {
    const { written } = await lowerDir({ root: dir, env: "kubernetes" });
    const started = Object.fromEntries(written.map((file) => [file, objectsIn(readFileSync(join(dir, file), "utf8")).find(({ kind }) => kind === "Deployment").spec.template.spec.containers[0]]));
    const variables = (container) => Object.fromEntries((container?.env ?? []).map(({ name, value }) => [name, value]));
    return { args: started["edge.yaml"].args, environment: variables(started["edge.yaml"]), dialled: variables(started["caller.yaml"]).GATEWAY_URL };
  }),
};

/** The placement row of bundle `name` by `kind`, in an environment of that name. */
const placedBy = (kind, name) => [[kind, kind, ...(kind === "compose" ? [] : [`${name}.yaml`])]];

test("each placement that starts the gateway's host gives it the name a connection declared into it is dialled by (ADR-0075 §18)", async () => {
  assert.deepEqual(Object.keys(GATEWAY_STARTS), [...GATEWAY_PLACEMENTS]);
  for (const kind of GATEWAY_PLACEMENTS) {
    const caller = api({ name: "caller", placed: placedBy(kind, "caller"), env: [["GATEWAY_URL", "gateway"]] });
    const toml = [HEAD, gateway({ placed: placedBy(kind, "edge") }), caller, connection("caller", "gateway", [[kind, "edge", "http"]])].join("");
    const { environment, dialled } = await GATEWAY_STARTS[kind](toml);
    assert.equal(environment[GATEWAY_BINDINGS.names], new URL(dialled).hostname, kind);
  }
});

test("each placement that starts the gateway's host gives it the authority of the address of each binding that leaves it (ADR-0075 §18)", async () => {
  assert.deepEqual(Object.keys(GATEWAY_STARTS), [...GATEWAY_PLACEMENTS]);
  for (const kind of GATEWAY_PLACEMENTS) {
    const toml = [HEAD, gateway({ env: [["API", "api"]], placed: placedBy(kind, "edge") }), api({ placed: placedBy(kind, "api") }), connection("edge", "api", [[kind, "api", "http"]])].join("");
    const { args, environment } = await GATEWAY_STARTS[kind](toml);
    const flags = addressFlags(args);
    assert.deepEqual(flags.map((f) => f.service), [`${GATEWAY_WORKER}.API`], kind);
    assert.deepEqual(JSON.parse(environment[GATEWAY_BINDINGS.authorities]), { API: authorityOf(flags[0].address) }, kind);
  }
});

for (const kind of ["kubernetes", "knative"]) {
  test(`cluster lower (${kind}): a Worker's edge out of its host is written into its host's workload, by the Worker's binding`, async () => {
    const both = outPair({ env: "prod", edgePlaced: [["prod", kind, "edge.yaml"]], apiPlaced: [["prod", "kubernetes", "api.yaml"]] });
    const lowered = {};
    for (const [which, toml] of Object.entries(both)) {
      await inDir(toml, async (dir) => {
        const { written } = await lowerDir({ root: dir, env: "prod" });
        assert.deepEqual(written, ["edge.yaml", "api.yaml"], which);
        lowered[which] = Object.fromEntries(written.map((file) => [file, readFileSync(join(dir, file), "utf8")]));
      });
    }
    assert.deepEqual(asHostDeclared(writtenYaml(lowered.worker["edge.yaml"]), [BINDING]), writtenYaml(lowered.host["edge.yaml"]));
    assert.deepEqual(asHostDeclared(writtenYaml(lowered.worker["api.yaml"]), [CALLER]), writtenYaml(lowered.host["api.yaml"]));
    const [container] = objectsIn(lowered.worker["edge.yaml"])[0].spec.template.spec.containers;
    assert.deepEqual(container.args, ["serve", "/etc/workerd/config.capnp", "--external-addr=tool.API=api.api.svc.cluster.local:9000"]);
  });
}

test("cluster k8s: a Worker's edge out of its host admits its host's pods, by a rule that names the connection", async () => {
  const both = outPair({ env: "prod", edgePlaced: [["prod", "kubernetes", "edge.yaml"]], apiPlaced: [["prod", "kubernetes", "api.yaml"]] });
  const emitted = {};
  for (const [which, toml] of Object.entries(both)) {
    await inDir(toml, async (dir) => {
      await lowerDir({ root: dir, env: "prod" });
      const out = join(dir, "k8s");
      const written = await emitK8sDir({ root: dir, env: "prod", out });
      emitted[which] = { files: Object.fromEntries(written.files.map((f) => [f, readFileSync(join(out, f), "utf8")])), references: written.references, unreferenced: written.unreferenced };
    });
  }
  const all = (files) => Object.fromEntries(Object.entries(files).map(([file, text]) => [file, writtenYaml(text)]));
  assert.deepEqual(Object.keys(emitted.worker.files), Object.keys(emitted.host.files));
  assert.deepEqual(asHostDeclared(all(emitted.worker.files), [BINDING, CALLER, POLICY]), all(emitted.host.files));
  // The policy admits the pods of its host, which runs the Worker, at the port
  // the edge reaches.
  const allow = objectsIn(emitted.worker.files["api/20-networkpolicy.yaml"]).find((o) => o.metadata.name === "cloister-admits-api");
  assert.deepEqual(allow.spec.ingress, [{
    from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "edge" } }, podSelector: {} }],
    ports: [{ protocol: "TCP", port: 9000 }],
  }]);
  // The address the host's container holds is the Worker's connection's, and says so.
  assert.deepEqual(emitted.worker.references.map((r) => [r.bundle, r.where, r.to, r.connections, r.worker]), [["edge", "args", "api", ["api"], "tool"]]);
  assert.deepEqual(emitted.worker.references.map(({ worker, ...r }) => r), emitted.host.references);
  assert.deepEqual([emitted.worker.unreferenced, emitted.host.unreferenced], [[], []]);
});

test("runtime plan (microvm): a Worker's edge out of its host is granted to its host's guest, at the port its flag gives", async () => {
  const both = outPair({ env: "local", edgePlaced: [], apiPlaced: [], edgeMode: "microvm", apiMode: "microvm" });
  // Each plan as JSON carries it to the runtime.
  const asJson = async (toml, bundle) => JSON.parse(JSON.stringify(await plan(toml, bundle)));
  assert.deepEqual(asHostDeclared(await asJson(both.worker, "edge"), [BINDING]), await asJson(both.host, "edge"));
  assert.deepEqual(await plan(both.worker, "api"), await plan(both.host, "api"));
  const edge = await plan(both.worker, "edge");
  assert.deepEqual(edge.artifact.args, ["serve", "/etc/workerd/config.capnp", "--external-addr=tool.API=127.0.0.1:9000"]);
  assert.deepEqual(edge.confinement.unixSocket.allow.filter((g) => g.mode !== "bind").map((g) => g.guestPort), [9000]);
  await assert.rejects(plan(both.worker, "tool"), literal('bundle "tool" is not an external bundle'));
});

test("runtime plan (microvm): a host and a Worker inside it that reach one port share its grant, and each binding is given that port", async () => {
  const toml = [
    HEAD,
    host({ mode: "microvm", env: [["API", "api"]] }),
    hosted({ env: [["API", "api"]] }),
    api({ mode: "microvm" }),
    connection("edge", "api", [["local", "api", "http"]]),
    connection("tool", "api", [["local", "api", "http"]]),
  ].join("");
  const edge = await plan(toml, "edge");
  assert.deepEqual(edge.artifact.args, ["serve", "/etc/workerd/config.capnp", "--external-addr=edge.API=127.0.0.1:9000", "--external-addr=tool.API=127.0.0.1:9000"]);
  assert.deepEqual(edge.confinement.unixSocket.allow.filter((g) => g.mode !== "bind").map((g) => g.guestPort), [9000]);
});

/**
 * What the graph adds for the process that dials, when it runs another Worker
 * than the one that declares the edge: in the gateway's host, whose config
 * the rails read, what holds it there; in any other, that nothing does.
 */
const LEAVING = {
  worker: '"edge"\'s process dials it for the Worker "tool". In the config `cloister cluster generate` renders for "edge", only "tool"\'s binding names the external service ' +
    'the edge leaves through (Inv 16), and "edge"\'s own Worker, in the same process, is cluster-tier, with no way out of its isolate but its own bindings (Inv 1, Inv 17). ' +
    'So the process carries the edge for "tool" alone (ADR-0089 §4)',
  host: '"edge"\'s process dials it for its own Worker. In the config `cloister cluster generate` renders for "edge", only "edge"\'s binding names the external service ' +
    'the edge leaves through (Inv 16), and the Worker "tool", in the same process, is cluster-tier, with no way out of its isolate but its own bindings (Inv 1, Inv 17). ' +
    'So the process carries the edge for "edge" alone (ADR-0089 §4)',
};
const UNRENDERED_OUT = {
  worker: `"edge"'s process dials it for the Worker "tool", and runs "edge"'s own Worker too, and ${UNRENDERED}. Inv 16, Inv 1 and Inv 17 read the gateway's host's config, ` +
    'and no rail reads what the Workers in "edge" reach, so nothing shows the process carries the edge for "tool" alone (ADR-0089 §4)',
  host: `"edge"'s process dials it for its own Worker, and runs the Worker "tool" too, and ${UNRENDERED}. Inv 16, Inv 1 and Inv 17 read the gateway's host's config, ` +
    'and no rail reads what the Workers in "edge" reach, so nothing shows the process carries the edge for "edge" alone (ADR-0089 §4)',
};

test("cluster graph: a Worker's edge out of its host is its host's, carried through the host, and says what holds it inside the process", async () => {
  // The gateway's host is placed on compose only (ADR-0090 §4), and the rails
  // read its config. Any other host's is none, in every placement.
  for (const [env, edgePlaced, apiPlaced, mode, runsGateway, strength, said] of [
    ["compose", [], [], "", true, "capability", LEAVING],
    ["compose", [], [], "", false, "none", UNRENDERED_OUT],
    ["prod", [["prod", "kubernetes", "edge.yaml"]], [["prod", "kubernetes", "api.yaml"]], "", false, "none", UNRENDERED_OUT],
    ["local", [], [], "microvm", false, "none", UNRENDERED_OUT],
  ]) {
    const both = outPair({ env, edgePlaced, apiPlaced, edgeMode: mode, apiMode: mode, runsGateway });
    const [byWorker] = clusterGraph(await parseTomlToCluster(both.worker), env).edges;
    const [byHost] = clusterGraph(await parseTomlToCluster(both.host), env).edges;
    assert.deepEqual([byWorker.from, byHost.from, byWorker.strength, byHost.strength], ["tool", "edge", strength, strength], env);
    assert.equal(byWorker.carrier, byHost.carrier.replace(/^(\w+)/, '$1 (through "edge")'), env);
    // What the placement holds is the same sentence; what the process holds names who it dials for.
    for (const [which, e] of [["worker", byWorker], ["host", byHost]]) assert.ok(e.why.endsWith(`. ${said[which]}`), `${env} ${which}: ${e.why}`);
    assert.equal(byWorker.why.slice(0, -said.worker.length), byHost.why.slice(0, -said.host.length), env);
  }
});

test("cluster up: a Worker's edge out of its host starts its host after the target, as the host's own edge does", async () => {
  const both = outPair({ env: "local", edgePlaced: [], apiPlaced: [], edgeMode: "microvm", apiMode: "microvm" });
  const byWorker = startOrder(await parseTomlToCluster(both.worker), "local");
  assert.deepEqual(byWorker, startOrder(await parseTomlToCluster(both.host), "local"));
  assert.deepEqual(byWorker.order, ["api", "edge"]);
});

test("a host and a Worker inside it may not both be bridged under one name or to one endpoint: LLO's broker names each entry once", async () => {
  const bridged = (workerConnection) => parse(
    host({ mode: "microvm", env: [["API", "api"]] }),
    hosted({ env: [["API", workerConnection]] }),
    api({ placed: [["local", "kubernetes", "api.yaml"]] }),
    connection("edge", "api", [["local", "api", "http"]]),
    connection("tool", workerConnection, [["local", "api", "http"]]),
  );
  const lower = async (workerConnection) => {
    const cluster = await bridged(workerConnection);
    return () => lowerBridgedConnections(cluster.bundles.map(checkableBundle), cluster.connections, { bundle: "edge", env: "local", channelDir: "/tmp/ch", hostPort: () => 30900 });
  };
  assert.throws(
    await lower("api"),
    literal('connection "api" (from "tool", a Worker inside "edge") and connection "api" (from "edge") are both bridged: "edge"\'s process dials both, and LLO\'s broker names each entry once, after its connection. Rename one of them'),
  );
  assert.throws(
    await lower("api-b"),
    /^Error: connection "api-b" \(from "tool", a Worker inside "edge"\) and connection "api" \(from "edge"\) both reach "api\.http" bridged: "edge"'s process dials both, and LLO's broker listens on each endpoint once \(\/tmp\/ch\/\S+\), and an entry is named after one connection\. One connection of the process may reach it$/,
  );
});

// ── What the process that dials holds (ADR-0089 §4, amended 2026-12-08) ──

const RATIONALE = 'hypervisorRationale = "mediates trust for the Workers it runs"';

test("an edge out of a host is none when another Worker in its process is not cluster-tier, and its minStrength is refused when the file is read", async () => {
  const placed = [["prod", "kubernetes", "edge.yaml"]];
  const target = api({ placed: [["prod", "kubernetes", "api.yaml"]] });
  const reach = (from, minStrength = "") => connection(from, "api", [["prod", "api", "http"]], { minStrength });
  const NETWORK_POLICY = "a NetworkPolicy on the target admits the declared callers and refuses the rest";
  // The Worker's edge, from a host whose own Worker is hypervisor-tier.
  const OPEN = '"edge"\'s process dials it for the Worker "tool", and "edge"\'s own Worker is hypervisor-tier. No rail holds a Worker that is not cluster-tier to no way ' +
    'out of its isolate (Inv 1 and Inv 17 hold a cluster-tier Worker\'s): it can reach what the process reaches, so nothing shows the process carries the edge for "tool" alone (ADR-0089 §4)';
  const open = [host({ placed, tier: "hypervisor", extra: RATIONALE }), hosted({ env: [["API", "api"]] }), target];
  const [edge] = clusterGraph(await parse(...open, reach("tool")), "prod").edges;
  assert.deepEqual([edge.strength, edge.why], ["none", `${NETWORK_POLICY}. ${OPEN}`]);
  await assert.rejects(parse(...open, reach("tool", "policy")), literal(`connection "api" (from "tool") env "prod": minStrength "policy" is not met — the edge's strength is "none": ${OPEN}`));
  // The host's own edge is its own Worker's: that Worker's tier is the
  // declared caller's, and caps nothing. In the gateway's host, whose config
  // the rails read, the edge keeps the placement's strength.
  const own = await parse(gateway({ tier: "hypervisor", extra: RATIONALE, env: [["API", "api"]] }), hosted(), api(), connection("edge", "api", [["compose", "api", "http"]], { minStrength: "capability" }));
  const [ownEdge] = clusterGraph(own, "compose").edges;
  assert.deepEqual([ownEdge.strength, ownEdge.why.endsWith(`. ${LEAVING.host}`)], ["capability", true], ownEdge.why);
  // In a host whose config nothing renders, no rail reads what the other Worker reaches.
  const elsewhere = [host({ placed, tier: "hypervisor", extra: RATIONALE, env: [["API", "api"]] }), hosted(), target];
  assert.deepEqual(clusterGraph(await parse(...elsewhere, reach("edge")), "prod").edges.map((e) => [e.strength, e.why]), [["none", `${NETWORK_POLICY}. ${UNRENDERED_OUT.host}`]]);
  await assert.rejects(parse(...elsewhere, reach("edge", "policy")), literal(`connection "api" (from "edge") env "prod": minStrength "policy" is not met — the edge's strength is "none": ${UNRENDERED_OUT.host}`));
  // A Worker of another tier inside the host caps the host's own edge as well.
  await assert.rejects(
    parse(host({ placed, env: [["API", "api"]] }), hosted({ tier: "hypervisor", extra: RATIONALE }), target, reach("edge", "policy")),
    literal('the edge\'s strength is "none": "edge"\'s process dials it for its own Worker, and the Worker "tool" is hypervisor-tier.'),
  );
});

test("an edge out of a host whose command line is not read is none: --debug-port reaches every service in the process", async () => {
  const UNREAD_OUT = '"edge"\'s process dials it for its own Worker, and "edge" starts workerd with "--debug-port=127.0.0.1:9229", an option not read here. ' +
    "What the process opens beside its config is then not known (workerd's --debug-port, for one, reaches every service in it, the one this edge leaves through among them), " +
    'so nothing shows the process carries the edge for "edge" alone (ADR-0089 §4)';
  const declare = (minStrength) => parse(host({ args: DEBUG_PORT, env: [["API", "api"]] }), api(), connection("edge", "api", [["compose", "api", "http"]], { minStrength }));
  const [edge] = clusterGraph(await declare(""), "compose").edges;
  assert.equal(edge.strength, "none");
  assert.ok(edge.why.endsWith(`. ${UNREAD_OUT}`), edge.why);
  // compose's own edges are held when the file is lowered; this one is a fact of the declaration, so it is refused when it is read.
  await assert.rejects(declare("capability"), literal(`minStrength "capability" is not met — the edge's strength is "none": ${UNREAD_OUT}`));
});

// ── §5: where an input runs ──────────────────────────────────────────────
//
// An input runs in the bundle its `tenancy.host` names, or else in the
// bundle of its own name; with neither, outside the cluster. One function
// reads it (`inputHosts`), for the parser, compose and lint Inv 7 and 10.

/** An `[inputs.<name>]` table, with `tenancy` keys when given. */
function input(name, tenancy = "") {
  return `
[inputs.${name}]
ref = "github://example/${name}/server.json@0000000000000000000000000000000000000000"
version = "0.1.0"
${tenancy === "" ? "" : `
[inputs.${name}.tenancy]
${tenancy}
`}`;
}

test("an input runs in the bundle its host names, or the bundle of its name, and otherwise outside the cluster (ADR-0089 §5)", async () => {
  const cluster = await parse(host(), api(), input("api"), input("named", 'host = "edge"'), input("elsewhere"));
  const { hosts, byHost, problems } = inputHosts(cluster.inputs, cluster.bundles);
  assert.deepEqual(problems, []);
  assert.deepEqual([...hosts], [["api", "api"], ["named", "edge"]]);
  assert.deepEqual([...byHost], [["api", ["api"]], ["edge", ["named"]]]);
  // A declared host wins over the bundle of the input's name.
  const moved = await parse(host(), api(), input("api", 'host = "edge"'));
  assert.deepEqual([...inputHosts(moved.inputs, moved.bundles).hosts], [["api", "edge"]]);
});

test("an input that names no host is not placed on a hypervisor-tier bundle, whichever is declared first (ADR-0089 §5, amended 2026-12-08)", async () => {
  // The four readers each fell back to the first hypervisor-tier bundle, so
  // the input's host turned on the order of [[bundles]] tables.
  const gateway = host({ tier: "hypervisor", extra: RATIONALE });
  const other = host({ name: "edge-b", tier: "hypervisor", extra: RATIONALE });
  for (const order of [[gateway, other], [other, gateway]]) {
    const cluster = await parse(...order, input("elsewhere"));
    const { hosts, problems } = inputHosts(cluster.inputs, cluster.bundles);
    assert.deepEqual(problems, []);
    assert.deepEqual([...hosts], []);
  }
});

test("inputs that share a host run in one bundle, and sharesHostWith is read as written", async () => {
  const cluster = await parse(host(), input("a", 'host = "edge"\nsharesHostWith = ["b"]'), input("b", 'host = "edge"'));
  assert.deepEqual(inputHosts(cluster.inputs, cluster.bundles).problems, []);
  assert.deepEqual(cluster.inputs.map((i) => [i.name, i.tenancy.host, i.tenancy.sharesHostWith]), [["a", "edge", ["b"]], ["b", "edge", []]]);
});

const INPUT_REFUSALS = [
  [
    "the retired workerdId",
    () => parse(host(), input("a", 'workerdId = "edge"')),
    '[inputs.a.tenancy] sets workerdId, which is retired: it named the bundle the input runs in, and that bundle need not run workerd. Write host = "edge" (ADR-0089 §5)',
  ],
  [
    "the retired sharesWorkerdWith",
    () => parse(host(), input("a", 'host = "edge"\nsharesWorkerdWith = ["b"]'), input("b", 'host = "edge"')),
    '[inputs.a.tenancy] sets sharesWorkerdWith, which is retired. Write sharesHostWith = ["b"] (ADR-0089 §5)',
  ],
  [
    "a host that is no bundle",
    () => parse(host(), input("a", 'host = "edg"')),
    '[inputs.a.tenancy] host = "edg", which is not a declared bundle (declared: edge). Name the bundle the input runs in, or remove host when it runs outside the cluster (ADR-0089 §5)',
  ],
  [
    "itself as a co-tenant",
    () => parse(host(), input("a", 'host = "edge"\nsharesHostWith = ["a"]')),
    "[inputs.a.tenancy] sharesHostWith names the input itself (ADR-0089 §5)",
  ],
  [
    "a co-tenant that is no input",
    () => parse(host(), input("a", 'host = "edge"\nsharesHostWith = ["c"]')),
    '[inputs.a.tenancy] sharesHostWith names "c", which is not an input (declared: a) (ADR-0089 §5)',
  ],
  [
    "a co-tenant that runs in another bundle",
    () => parse(host(), api(), input("a", 'host = "edge"\nsharesHostWith = ["api"]'), input("api")),
    '[inputs.a.tenancy] sharesHostWith names "api", but "a" runs in "edge" and "api" runs in "api". Inputs that share a host run in one bundle: give both the same host (ADR-0089 §5)',
  ],
  [
    "a co-tenant when it runs in no bundle",
    () => parse(host(), input("a", 'sharesHostWith = ["b"]'), input("b", 'host = "edge"')),
    '[inputs.a.tenancy] sharesHostWith names "b", but "a" runs in no bundle of the cluster and "b" runs in "edge". Inputs that share a host run in one bundle: give both the same host (ADR-0089 §5)',
  ],
  [
    "a trusted tier when it runs in no bundle",
    () => parse(host(), input("a", "trustedTier = true")),
    '[inputs.a.tenancy] trustedTier = true, and "a" runs in no bundle of the cluster. An input\'s tier is its host\'s: name the hypervisor-tier bundle it runs in as its host, or remove trustedTier (ADR-0030 §A5)',
  ],
  [
    "a trusted tier when its host is of the cluster tier",
    () => parse(host(), input("a", 'host = "edge"\ntrustedTier = true')),
    '[inputs.a.tenancy] trustedTier = true, and "a" runs in "edge", which is of the cluster tier. An input\'s tier is its host\'s: name the hypervisor-tier bundle it runs in as its host, or remove trustedTier (ADR-0030 §A5)',
  ],
  [
    "no trusted tier when its host is of the hypervisor tier",
    () => parse(host({ tier: "hypervisor", extra: RATIONALE }), input("a", 'host = "edge"')),
    '"a" runs in "edge", which is of the hypervisor tier, and [inputs.a.tenancy] does not say so. An input\'s tier is its host\'s: write trustedTier = true, or run the input in a cluster-tier bundle (ADR-0030 §A5)',
  ],
  [
    "no tenancy when the bundle of its name is of the hypervisor tier",
    () => parse(host({ tier: "hypervisor", extra: RATIONALE }), input("edge")),
    '"edge" runs in "edge", which is of the hypervisor tier, and [inputs.edge.tenancy] does not say so. An input\'s tier is its host\'s: write trustedTier = true, or run the input in a cluster-tier bundle (ADR-0030 §A5)',
  ],
];

for (const [what, run, message] of INPUT_REFUSALS) {
  test(`an input that declares ${what} is refused by name (ADR-0089 §5)`, async () => {
    await assert.rejects(run(), literal(message));
  });
}

test("an input that runs in a hypervisor-tier bundle says so, and one whose host is refused is named for that alone", async () => {
  const trusted = await parse(host({ tier: "hypervisor", extra: RATIONALE }), input("a", 'host = "edge"\ntrustedTier = true'));
  assert.deepEqual(inputHosts(trusted.inputs, trusted.bundles).problems, []);
  const { problems } = inputHosts([{ name: "a", tenancy: { host: "edg", trustedTier: true } }], trusted.bundles);
  assert.deepEqual(problems.map((p) => p.slice(0, 32)), ['[inputs.a.tenancy] host = "edg",'], problems.join("\n"));
});

test("sharesHostWith places no input, so none is carried into a hypervisor-tier bundle by naming one that runs there (cloister-93132f)", async () => {
  // Until ADR-0089 §5's amendment (2026-12-08) an input that named no host was
  // placed where the one it named ran, past the check of its tier.
  await assert.rejects(
    parse(host({ tier: "hypervisor", extra: RATIONALE }), input("notme", 'host = "edge"\ntrustedTier = true'), input("tool", 'sharesHostWith = ["notme"]')),
    (error) => {
      assert.ok(error.message.includes('[inputs.tool.tenancy] sharesHostWith names "notme", but "tool" runs in no bundle of the cluster and "notme" runs in "edge"'), error.message);
      assert.ok(!error.message.includes('"tool" runs in "edge"'), error.message);
      return true;
    },
  );
});

test("a tenancy key the schema does not define is refused, not dropped", async () => {
  await assert.rejects(parse(host(), input("a", 'hots = "edge"')), /cluster\.toml declares .*hots.*which the cluster\.toml schema does not define/);
});
