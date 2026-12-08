// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Worker's connections written into its workerd config, as text at the
// markers and as the evaluated config the rails read (ADR-0075 §14). That the
// two agree on this repository's own config is held by
// gen/test/emit-workerd-config.test.mjs, which evaluates both.
//
// One config carries the Workers of one host (ADR-0089): the rows written
// are that host's, and a config two hosts claim is refused.
//
// Every config also gains the no-network Worker (ADR-0013), whatever its
// connections.
//
// Run with:
//   node --test cli/test/cluster/workerd-bindings.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { BINDINGS_MARKER, SERVICES_MARKER, UNWIRED_ADDRESS, configHost, emitConnectionBindings, withConnectionBindings } from "../../lib/cluster/workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "../../lib/cluster/workerd-no-network.mjs";

function bundle(name, { worker = "", env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { external: { image: `${name}:test`, args: [], env } } };
}

/** A Worker inside `host`'s workerd (ADR-0089 §3). */
function hosted(name, host, { worker = name, env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { workerd: { entryPoint: "", host, env } } };
}

function connection(from, name, to) {
  return { from, name, appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: to, port: "http" }] };
}

const CLUSTER = {
  bundles: [
    bundle("cloister-router", { worker: "cloister", env: [{ name: "MACHE_MCP", connection: "mache-bundle" }, { name: "NOTME", connection: "notme" }] }),
    bundle("mache"),
    hosted("notme-identity", "cloister-router", { worker: "notme" }),
  ],
  connections: [connection("cloister-router", "mache-bundle", "mache"), connection("cloister-router", "notme", "notme-identity")],
};

/** CLUSTER with more bundles and connections. */
const withMore = (bundles, connections = []) => ({ bundles: [...CLUSTER.bundles, ...bundles], connections: [...CLUSTER.connections, ...connections] });

const TEMPLATE = [
  "const config :Workerd.Config = (",
  "  services = [",
  '    ( name = "cloister", worker = .cloisterWorker ),',
  '    ( name = "notme", worker = .notmeWorker ),',
  `    ${SERVICES_MARKER}`,
  "  ],",
  ");",
  "const cloisterWorker :Workerd.Worker = (",
  "  bindings = [",
  '    ( name = "LSP_MCP", service = "LSP_MCP" ),',
  `      ${BINDINGS_MARKER} cloister`,
  "  ],",
  ");",
].join("\n");

test("each marker is replaced, at its indent, with the cluster's services and bindings", () => {
  const out = emitConnectionBindings(TEMPLATE, CLUSTER);
  assert.equal(out, [
    "const config :Workerd.Config = (",
    "  services = [",
    '    ( name = "cloister", worker = .cloisterWorker ),',
    '    ( name = "notme", worker = .notmeWorker ),',
    '    # Generated from cluster.toml (ADR-0075 §14): bundle "cloister-router", connection "mache-bundle".',
    `    ( name = "cloister.MACHE_MCP", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
    ...noNetworkServiceLines("    "),
    "  ],",
    ");",
    "const cloisterWorker :Workerd.Worker = (",
    "  bindings = [",
    '    ( name = "LSP_MCP", service = "LSP_MCP" ),',
    '      # Generated from cluster.toml (ADR-0075 §14): connection "mache-bundle".',
    '      ( name = "MACHE_MCP", service = "cloister.MACHE_MCP" ),',
    '      # Generated from cluster.toml (ADR-0075 §14): connection "notme".',
    '      ( name = "NOTME", service = "notme" ),',
    "  ],",
    ");",
  ].join("\n"));
});

test("a cluster whose Worker reads no connection gains the no-network Worker, and nothing else", () => {
  const none = { bundles: [bundle("cloister-router", { worker: "cloister" })], connections: [] };
  const out = emitConnectionBindings(TEMPLATE, none).split("\n");
  // The services marker's line is the entry's lines, and the bindings marker's is gone.
  const lines = TEMPLATE.split("\n");
  const at = lines.findIndex((l) => l.trim() === SERVICES_MARKER);
  assert.deepEqual(out, [
    ...lines.slice(0, at),
    ...noNetworkServiceLines("    "),
    ...lines.slice(at + 1).filter((l) => !l.includes(BINDINGS_MARKER)),
  ]);
  assert.doesNotMatch(out.join("\n"), /@cloister:connection-|Generated from/);
});

test("the markers are refused, by name, where they cannot say where the entries go", () => {
  const without = (marker) => TEMPLATE.split("\n").filter((l) => !l.includes(marker)).join("\n");
  assert.throws(() => emitConnectionBindings(without(SERVICES_MARKER), CLUSTER), /config\.capnp has 0 "# @cloister:connection-services" line\(s\), and needs one/);
  assert.throws(() => emitConnectionBindings(`${TEMPLATE}\n${SERVICES_MARKER}`, CLUSTER), /has 2 "# @cloister:connection-services" line\(s\)/);
  assert.throws(() => emitConnectionBindings(without(BINDINGS_MARKER), CLUSTER), /bundle "cloister-router" reads connection "mache-bundle" as "MACHE_MCP" on Worker "cloister", and config\.capnp has no "# @cloister:connection-bindings cloister" line/);
  assert.throws(() => emitConnectionBindings(`${TEMPLATE}\n${BINDINGS_MARKER}`, CLUSTER), /line 14: "# @cloister:connection-bindings" names no Worker/);
  assert.throws(() => emitConnectionBindings(`${TEMPLATE}\n${BINDINGS_MARKER} cloister`, CLUSTER), /marks the bindings of Worker "cloister" twice, at lines 11 and 14/);
  assert.throws(() => emitConnectionBindings(`${TEMPLATE}\n${BINDINGS_MARKER} ghost`, CLUSTER), /marks the bindings of Worker "ghost", and no bundle in cluster\.toml has workerdServiceName "ghost"/);
});

// The no-network Worker's entry, as the caller of withConnectionBindings gives
// it: whatever `capnp eval` prints for it. That module adds what it is given.
const NO_NETWORK = { name: NO_NETWORK_SERVICE, worker: { globalOutbound: { name: NO_NETWORK_SERVICE } } };

const EVALUATED = {
  services: [
    { name: "cloister", worker: { bindings: [{ name: "LSP_MCP", service: { name: "LSP_MCP", props: { empty: null } } }] } },
    { name: "notme", worker: { bindings: [] } },
    { name: "LSP_MCP", external: { address: UNWIRED_ADDRESS, http: { style: "host" } } },
  ],
};

test("the evaluated config gains the same entries, and the input is left as it was", () => {
  const before = structuredClone(EVALUATED);
  const out = withConnectionBindings(EVALUATED, CLUSTER, NO_NETWORK);
  assert.deepEqual(EVALUATED, before);
  assert.deepEqual(out.services.find((s) => s.name === "cloister").worker.bindings.map((b) => [b.name, b.service.name]), [
    ["LSP_MCP", "LSP_MCP"],
    ["MACHE_MCP", "cloister.MACHE_MCP"],
    ["NOTME", "notme"],
  ]);
  // The generated external service is named for the Worker and the binding,
  // and the one config.capnp declares by hand keeps its own name.
  assert.deepEqual(out.services.filter((s) => s.external).map((s) => [s.name, s.external.address]), [
    ["LSP_MCP", UNWIRED_ADDRESS],
    ["cloister.MACHE_MCP", UNWIRED_ADDRESS],
  ]);
  // The no-network Worker is the last service, as the text has it.
  assert.equal(out.services.at(-1), NO_NETWORK);
  assert.equal(out.services.filter((s) => s.name === NO_NETWORK_SERVICE).length, 1);
});

test("the evaluated config is not built without the no-network Worker's entry", () => {
  assert.throws(() => withConnectionBindings(EVALUATED, CLUSTER), /withConnectionBindings needs the no-network Worker's service entry, evaluated, and was given undefined/);
  assert.throws(() => withConnectionBindings(EVALUATED, CLUSTER, { name: "other", worker: {} }), /and was given "other"/);
  assert.throws(() => withConnectionBindings(EVALUATED, CLUSTER, { name: NO_NETWORK_SERVICE }), /needs the no-network Worker's service entry/);
});

test("a hosted Worker's rows are written at its own marker, and bound to a Worker of its host", () => {
  const cluster = withMore(
    [hosted("tool", "cloister-router", { env: [{ name: "SIGNER", connection: "signer" }] })],
    [connection("tool", "signer", "notme-identity")],
  );
  const template = [TEMPLATE, "const toolWorker :Workerd.Worker = (", "  bindings = [", `    ${BINDINGS_MARKER} tool`, "  ],", ");"].join("\n");
  const out = emitConnectionBindings(template, cluster).split("\n");
  assert.deepEqual(out.slice(-6), [
    "const toolWorker :Workerd.Worker = (",
    "  bindings = [",
    '    # Generated from cluster.toml (ADR-0075 §14): connection "signer".',
    '    ( name = "SIGNER", service = "notme" ),',
    "  ],",
    ");",
  ]);
  // No external service: the edge does not leave the process.
  assert.equal(out.filter((line) => line.includes("external =")).length, 1);
  assert.throws(() => emitConnectionBindings(TEMPLATE, cluster), /bundle "tool" reads connection "signer" as "SIGNER" on Worker "tool", and config\.capnp has no "# @cloister:connection-bindings tool" line/);

  const evaluated = { services: [...EVALUATED.services, { name: "tool", worker: { bindings: [] } }] };
  const tool = withConnectionBindings(evaluated, cluster, NO_NETWORK).services.find((s) => s.name === "tool");
  assert.deepEqual(tool.worker.bindings.map((b) => [b.name, b.service.name]), [["SIGNER", "notme"]]);
  assert.throws(() => withConnectionBindings(EVALUATED, cluster, NO_NETWORK), /bundle "tool" names workerdServiceName "tool", and config\.capnp declares no Worker service of that name/);
});

// Another bundle whose image runs workerd is another process, with a config
// of its own. Its rows are not this config's.
test("the rows of another host are not written into this config", () => {
  const cluster = withMore(
    [bundle("edge", { worker: "edge", env: [{ name: "MACHE", connection: "mache" }] })],
    [connection("edge", "mache", "mache")],
  );
  assert.equal(configHost(cluster, ["cloister", "notme"]), "cloister-router");
  assert.equal(emitConnectionBindings(TEMPLATE, cluster), emitConnectionBindings(TEMPLATE, CLUSTER));
  assert.deepEqual(withConnectionBindings(EVALUATED, cluster, NO_NETWORK), withConnectionBindings(EVALUATED, CLUSTER, NO_NETWORK));
});

test("a config no bundle claims a Worker of holds every row, and refuses each by name", () => {
  assert.equal(configHost(CLUSTER, ["other"]), null);
  assert.equal(configHost(CLUSTER, []), null);
  const other = { services: [{ name: "other", worker: { bindings: [] } }] };
  assert.throws(() => withConnectionBindings(other, CLUSTER, NO_NETWORK), /bundle "cloister-router" names workerdServiceName "cloister", and config\.capnp declares no Worker service of that name/);
});

// A Worker's name is private to its host (ADR-0089 §2), so two hosts may
// each name one "cloister". Which host this config is for is then declared
// nowhere, and it is refused: no host is picked.
test("a config whose Workers two hosts claim is refused, naming each claim", () => {
  const cluster = withMore([bundle("edge", { worker: "cloister" })]);
  const refusal = /config\.capnp's Workers are claimed in 2 hosts: "cloister-router" claims "cloister" \(bundle "cloister-router"\), "notme" \(bundle "notme-identity"\); "edge" claims "cloister" \(bundle "edge"\)\. One config is one process.*\(ADR-0089, "Not decided here"\)/;
  assert.throws(() => configHost(cluster, ["cloister", "notme"]), refusal);
  assert.throws(() => withConnectionBindings(EVALUATED, cluster, NO_NETWORK), refusal);
  assert.throws(() => emitConnectionBindings(TEMPLATE, cluster), /config\.capnp's Workers are claimed in 2 hosts: "cloister-router" claims "cloister" \(bundle "cloister-router"\); "edge" claims "cloister" \(bundle "edge"\)/);
});

test("a Worker the config does not declare is refused, at either end", () => {
  const noGateway = { services: EVALUATED.services.filter((s) => s.name !== "cloister") };
  assert.throws(() => withConnectionBindings(noGateway, CLUSTER, NO_NETWORK), /bundle "cloister-router" names workerdServiceName "cloister", and config\.capnp declares no Worker service of that name/);
  const noTarget = { services: EVALUATED.services.filter((s) => s.name !== "notme") };
  assert.throws(() => withConnectionBindings(noTarget, CLUSTER, NO_NETWORK), /whose target runs inside the workerd as Worker "notme", and config\.capnp declares no Worker service of that name/);
});
