// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A Worker's connections written into its workerd config, as text at the
// markers and as the evaluated config the rails read (ADR-0075 §14). That the
// two agree on this repository's own config is held by
// gen/test/emit-workerd-config.test.mjs, which evaluates both.
//
// Run with:
//   node --test cli/test/cluster/workerd-bindings.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { BINDINGS_MARKER, SERVICES_MARKER, UNWIRED_ADDRESS, emitConnectionBindings, withConnectionBindings } from "../../lib/cluster/workerd-bindings.mjs";

function bundle(name, { worker = "", env = [] } = {}) {
  return { name, workerdServiceName: worker, kind: { external: { image: `${name}:test`, args: [], env } } };
}

function connection(from, name, to) {
  return { from, name, appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: to, port: "http" }] };
}

const CLUSTER = {
  bundles: [
    bundle("cloister-router", { worker: "cloister", env: [{ name: "MACHE_MCP", connection: "mache-bundle" }, { name: "NOTME", connection: "notme" }] }),
    bundle("mache"),
    bundle("notme-identity", { worker: "notme" }),
  ],
  connections: [connection("cloister-router", "mache-bundle", "mache"), connection("cloister-router", "notme", "notme-identity")],
};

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
    `    ( name = "MACHE_MCP", external = ( address = "${UNWIRED_ADDRESS}", http = () ) ),`,
    "  ],",
    ");",
    "const cloisterWorker :Workerd.Worker = (",
    "  bindings = [",
    '    ( name = "LSP_MCP", service = "LSP_MCP" ),',
    '      # Generated from cluster.toml (ADR-0075 §14): connection "mache-bundle".',
    '      ( name = "MACHE_MCP", service = "MACHE_MCP" ),',
    '      # Generated from cluster.toml (ADR-0075 §14): connection "notme".',
    '      ( name = "NOTME", service = "notme" ),',
    "  ],",
    ");",
  ].join("\n"));
});

test("a cluster whose Worker reads no connection leaves the markers empty", () => {
  const none = { bundles: [bundle("cloister-router", { worker: "cloister" })], connections: [] };
  const out = emitConnectionBindings(TEMPLATE, none);
  assert.doesNotMatch(out, /@cloister:connection-|Generated from/);
  assert.equal(out.split("\n").length, TEMPLATE.split("\n").length - 2);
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

const EVALUATED = {
  services: [
    { name: "cloister", worker: { bindings: [{ name: "LSP_MCP", service: { name: "LSP_MCP", props: { empty: null } } }] } },
    { name: "notme", worker: { bindings: [] } },
    { name: "LSP_MCP", external: { address: UNWIRED_ADDRESS, http: { style: "host" } } },
  ],
};

test("the evaluated config gains the same entries, and the input is left as it was", () => {
  const before = structuredClone(EVALUATED);
  const out = withConnectionBindings(EVALUATED, CLUSTER);
  assert.deepEqual(EVALUATED, before);
  assert.deepEqual(out.services.find((s) => s.name === "cloister").worker.bindings.map((b) => [b.name, b.service.name]), [
    ["LSP_MCP", "LSP_MCP"],
    ["MACHE_MCP", "MACHE_MCP"],
    ["NOTME", "notme"],
  ]);
  assert.deepEqual(out.services.filter((s) => s.external).map((s) => [s.name, s.external.address]), [
    ["LSP_MCP", UNWIRED_ADDRESS],
    ["MACHE_MCP", UNWIRED_ADDRESS],
  ]);
});

test("a Worker the config does not declare is refused, at either end", () => {
  const noGateway = { services: EVALUATED.services.filter((s) => s.name !== "cloister") };
  assert.throws(() => withConnectionBindings(noGateway, CLUSTER), /bundle "cloister-router" names workerdServiceName "cloister", and config\.capnp declares no Worker service of that name/);
  const noTarget = { services: EVALUATED.services.filter((s) => s.name !== "notme") };
  assert.throws(() => withConnectionBindings(noTarget, CLUSTER), /whose target runs inside the workerd as Worker "notme", and config\.capnp declares no Worker service of that name/);
});
