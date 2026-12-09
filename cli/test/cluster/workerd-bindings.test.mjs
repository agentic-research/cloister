// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Worker's connections written into its workerd config, as text at the
// markers and as the evaluated config the rails read (ADR-0075 §14). That the
// two agree on every cluster directory's rendered config is held by
// cli/test/cluster/gateway-config.test.mjs, which evaluates both.
//
// One config carries the Workers of one host (ADR-0089): the rows written
// are that host's, and a config two hosts claim is refused.
//
// Every config also gains the no-network Worker (ADR-0013), whatever its
// connections.
//
// An input that runs in no bundle and declares a serviceBinding is a peer that
// is not one (the LLO daemon). Its binding is written onto the host's own
// Worker the same way (ADR-0075 §17).
//
// Run with:
//   node --test cli/test/cluster/workerd-bindings.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { BINDINGS_MARKER, SERVICES_MARKER, UNWIRED_ADDRESS, configHost, emitConnectionBindings, inputBindings, withConnectionBindings } from "../../lib/cluster/workerd-bindings.mjs";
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
  '    ( name = "KEK_HELPER", service = "KEK_HELPER" ),',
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
    '    ( name = "KEK_HELPER", service = "KEK_HELPER" ),',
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
    { name: "cloister", worker: { bindings: [{ name: "KEK_HELPER", service: { name: "KEK_HELPER", props: { empty: null } } }] } },
    { name: "notme", worker: { bindings: [] } },
    { name: "KEK_HELPER", external: { address: UNWIRED_ADDRESS, http: { style: "host" } } },
  ],
};

test("the evaluated config gains the same entries, and the input is left as it was", () => {
  const before = structuredClone(EVALUATED);
  const out = withConnectionBindings(EVALUATED, CLUSTER, NO_NETWORK);
  assert.deepEqual(EVALUATED, before);
  assert.deepEqual(out.services.find((s) => s.name === "cloister").worker.bindings.map((b) => [b.name, b.service.name]), [
    ["KEK_HELPER", "KEK_HELPER"],
    ["MACHE_MCP", "cloister.MACHE_MCP"],
    ["NOTME", "notme"],
  ]);
  // The generated external service is named for the Worker and the binding,
  // and the one config.capnp declares by hand keeps its own name.
  assert.deepEqual(out.services.filter((s) => s.external).map((s) => [s.name, s.external.address]), [
    ["KEK_HELPER", UNWIRED_ADDRESS],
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

/** CLUSTER with inputs. */
const withInputs = (inputs, cluster = CLUSTER) => ({ ...cluster, inputs });

test("an input that runs in no bundle gets its binding on the host's own Worker, named like a connection's", () => {
  const cluster = withInputs([{ name: "llo", serviceBinding: "LSP_MCP" }]);
  assert.deepEqual(inputBindings(cluster, ["cloister", "notme"]), [
    { inputs: ["llo"], worker: "cloister", host: "cloister-router", name: "LSP_MCP", service: "cloister.LSP_MCP" },
  ]);
  const out = emitConnectionBindings(TEMPLATE, cluster).split("\n");
  const services = out.indexOf('    ( name = "cloister.MACHE_MCP", external = ( address = "127.0.0.1:0", http = () ) ),');
  // After the connections' services, before the no-network Worker.
  assert.deepEqual(out.slice(services + 1, services + 3), [
    '    # Generated from cluster.toml (ADR-0075 §14): input "llo", serviceBinding "LSP_MCP".',
    `    ( name = "cloister.LSP_MCP", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
  ]);
  assert.equal(out[services + 3], noNetworkServiceLines("    ")[0]);
  const bindings = out.indexOf('      ( name = "NOTME", service = "notme" ),');
  assert.deepEqual(out.slice(bindings + 1, bindings + 3), [
    '      # Generated from cluster.toml (ADR-0075 §14): input "llo", serviceBinding "LSP_MCP".',
    '      ( name = "LSP_MCP", service = "cloister.LSP_MCP" ),',
  ]);

  // The rails read the same entries, in the same order.
  const config = withConnectionBindings(EVALUATED, cluster, NO_NETWORK);
  assert.deepEqual(config.services.find((s) => s.name === "cloister").worker.bindings.map((b) => [b.name, b.service.name]), [
    ["KEK_HELPER", "KEK_HELPER"],
    ["MACHE_MCP", "cloister.MACHE_MCP"],
    ["NOTME", "notme"],
    ["LSP_MCP", "cloister.LSP_MCP"],
  ]);
  assert.deepEqual(config.services.filter((s) => s.external).map((s) => s.name), ["KEK_HELPER", "cloister.MACHE_MCP", "cloister.LSP_MCP"]);
  assert.equal(config.services.at(-1), NO_NETWORK);
});

test("an input reached through a connection, or one that runs in a bundle, gets no binding of its own", () => {
  // A connection binds the name already.
  assert.deepEqual(inputBindings(withInputs([{ name: "elsewhere", serviceBinding: "MACHE_MCP" }]), ["cloister"]), []);
  // An input of a bundle's name runs in that bundle, and is reached through a
  // connection to it; with none, Inv 16 refuses the name, which nothing binds.
  assert.deepEqual(inputBindings(withInputs([{ name: "mache", serviceBinding: "MACHE" }]), ["cloister"]), []);
  // So does one whose host is a bundle.
  assert.deepEqual(inputBindings(withInputs([{ name: "tool", serviceBinding: "TOOL", tenancy: { host: "mache" } }]), ["cloister"]), []);
  // With no host for the config, no Worker serves the routes the input's backend is in.
  assert.deepEqual(inputBindings(withInputs([{ name: "llo", serviceBinding: "LSP_MCP" }]), ["other"]), []);
  // An input that declares none gets none.
  assert.deepEqual(inputBindings(withInputs([{ name: "llo", serviceBinding: "" }, { name: "x" }]), ["cloister"]), []);
});

test("inputs that declare one binding share it, and a name a binding cannot have is refused", () => {
  const two = withInputs([{ name: "llo", serviceBinding: "LSP_MCP" }, { name: "llo-2", serviceBinding: "LSP_MCP" }]);
  assert.deepEqual(inputBindings(two, ["cloister"]), [
    { inputs: ["llo", "llo-2"], worker: "cloister", host: "cloister-router", name: "LSP_MCP", service: "cloister.LSP_MCP" },
  ]);
  assert.match(emitConnectionBindings(TEMPLATE, two), /# Generated from cluster\.toml \(ADR-0075 §14\): inputs "llo", "llo-2", serviceBinding "LSP_MCP"\./);
  assert.equal(emitConnectionBindings(TEMPLATE, two).split("\n").filter((l) => l.includes('name = "cloister.LSP_MCP"')).length, 1);

  const bad = withInputs([{ name: "llo", serviceBinding: "LSP-MCP" }]);
  const refusal = /input "llo" declares serviceBinding "LSP-MCP", which runs in no bundle and so is written onto Worker "cloister" in "cloister-router"'s workerd: a binding is read as env\.<name>, and character "-" at 3 is not a letter, digit or underscore/;
  assert.throws(() => inputBindings(bad, ["cloister"]), refusal);
  assert.throws(() => emitConnectionBindings(TEMPLATE, bad), refusal);
  assert.throws(() => withConnectionBindings(EVALUATED, bad, NO_NETWORK), refusal);
});

test("an input's external service may not take the name of a Worker in the same workerd", () => {
  const cluster = withInputs([{ name: "llo", serviceBinding: "LSP_MCP" }], withMore([hosted("odd", "cloister-router", { worker: "cloister.LSP_MCP" })]));
  assert.throws(() => inputBindings(cluster, ["cloister"]), /through an external service named "cloister\.LSP_MCP", and bundle "odd" is the Worker of that name in the same workerd/);
});

test("an input's binding needs the marker of the host's own Worker", () => {
  const cluster = withInputs([{ name: "llo", serviceBinding: "LSP_MCP" }], { bundles: [bundle("cloister-router", { worker: "cloister" })], connections: [] });
  const noMarker = TEMPLATE.replace(`${BINDINGS_MARKER} cloister`, `${BINDINGS_MARKER} notme`);
  const withNotme = { ...cluster, bundles: [...cluster.bundles, hosted("notme-identity", "cloister-router", { worker: "notme" })] };
  assert.throws(() => emitConnectionBindings(noMarker, withNotme), /input "llo" declares serviceBinding "LSP_MCP", which is written onto Worker "cloister", and config\.capnp has no "# @cloister:connection-bindings cloister" line/);
});
