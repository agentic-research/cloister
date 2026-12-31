// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's code and its cluster's config (ADR-0090 §1, §2, §6), each
// written from config.capnp, the template of the gateway's Worker
// (cli/lib/cluster/gateway-config.mjs).
//
// The build writes code.capnp, the image's: the Worker's code as constants.
// Evaluated, it holds the modules beside it and the template's own fields of
// the Worker's code, and the template's digest.
//
// `cloister cluster generate` renders gateway/config.capnp for one cluster:
// the template, with the cluster's connections written at its markers
// (workerd-bindings.mjs), the declaration and the two digests on the
// gateway's Worker, and a socket for each port of its host. Evaluated with
// the image's code, it is the config the host serves, and the one
// lint:bundle-isolation reads for that cluster directory (ADR-0090 §8).
//
// The built Worker is found by the marker its modules list holds, never by
// its place in the text, and a template the render cannot read is refused
// by name.
//
// The graph (ADR-0089 §4): what `cloister cluster graph` says of a host's
// edges, inside it and out of it, is held to what `cloister cluster generate`
// writes for the same declaration, its gateway config and its compose file.
// The last test has lint:bundle-isolation read that declaration, and runs the
// pinned workerd on the config generate rendered from it.
//
// Run with:
//   node --test cli/test/cluster/gateway-config.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { listRecipes } from "../../commands/init.mjs";
import { generateClusterArtifacts, renderGateway } from "../../lib/cluster/generate.mjs";
import {
  BUILT_MODULES_MARKER,
  CODE_IMPORT,
  GATEWAY_BINDINGS,
  GATEWAY_CONFIG_FILE,
  HELPER_TOKEN_BINDING,
  KEY_SOURCE_BINDING,
  WORKER_MODULE,
  codeCapnp,
  declaredServiceNames,
  keySourceHelperScheme,
  keySourceVariable,
  renderGatewayConfig,
  templateCode,
  templateDigest,
} from "../../lib/cluster/gateway-config.mjs";
import { GATEWAY_ARGS, GATEWAY_CONFIG, GATEWAY_FILES, GATEWAY_IMPORT_PATH, GATEWAY_MOUNT, GATEWAY_WORKER, gatewayHost } from "../../lib/cluster/gateway-host.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { BINDING_PROTOCOLS } from "../../lib/cluster/hosts.mjs";
import { callsOutside } from "../../lib/cluster/outside.mjs";
import { parseTomlToCluster, renderClusterTs } from "../../lib/cluster/toml-to-cluster.mjs";
import { hostStart } from "../../lib/cluster/worker-connections.mjs";
import { BINDINGS_MARKER, SERVICES_MARKER } from "../../lib/cluster/workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, capnpString, noNetworkServiceValue } from "../../lib/cluster/workerd-no-network.mjs";
import { envReads } from "../../../lint/lib/env-reads.mjs";
import { IMPLICIT_SERVICE, IMPLICIT_SERVICE_TEXT, evalCheckoutConfig, evalConstant, evalGatewayConfig, evalWorkerdConfig, evalWorkerdValue } from "../../../lint/lib/workerd-config.mjs";
import { HELD, OUTBOUND_PROBE, TARGET_BODY, WORKERD_VERSION, compatibilityDate, get, getJson, sandbox, startWorkerd, stopWorkerd, target } from "../../../lint/lib/workerd-run.mjs";
import { SECRET_BINDINGS } from "../../../src/core-env.ts";
import { HELPER_SCHEMES } from "../../../vault/src/kek-source.ts";
import { bundleIn, editToml } from "../fixtures/parsed.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RAIL = join(REPO, "lint", "bundle-isolation.mjs");
const TEMPLATE = readFileSync(join(REPO, "config.capnp"), "utf8");
/** The declaration a config embeds, gateway/gateway.json, of the cluster directory `where`. */
const declarationIn = (where) => JSON.parse(readFileSync(join(REPO, where, "gateway", GATEWAY_FILES.declaration), "utf8"));
/** A declaration that names no binding the render writes, for a config whose declaration a test does not read. */
const NO_NAMES = Object.freeze({});

/** The smallest valid wasm module, its magic number and version, which workerd compiles. */
const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/** The no-network Worker's entry as `capnp eval` prints it: what the emitter writes into every config (ADR-0013). */
const NO_NETWORK = evalWorkerdValue(REPO, "Service", noNetworkServiceValue());

/** The modules of the Worker service `name` in an evaluated config. */
const modulesOf = (config, name) => config.services.find((s) => s.name === name).worker.modules;

/** Where code.capnp lies under an import path, as `CODE_IMPORT` names it. */
const codeFile = (importPath) => join(importPath, ...CODE_IMPORT.split("/").filter((part) => part !== ""));

/**
 * Write the image's code for `template` under `importPath`, as the build lays
 * it out: code.capnp beside the Worker's module and each wasm module.
 */
function writeCode(importPath, template, { worker = "/* the Worker's module */", wasm = ["stub.wasm"] } = {}) {
  const file = codeFile(importPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(dirname(file), WORKER_MODULE.file), worker);
  for (const name of wasm) writeFileSync(join(dirname(file), name), WASM);
  writeFileSync(file, codeCapnp(template, wasm));
  return file;
}

/** Write a rendered config into `dir`'s gateway/, beside the declaration it embeds. */
function writeRendered(dir, text, declaration = "{}\n") {
  mkdirSync(join(dir, "gateway"), { recursive: true });
  writeFileSync(join(dir, GATEWAY_CONFIG_FILE), text);
  writeFileSync(join(dir, "gateway", GATEWAY_FILES.declaration), declaration);
  return join(dir, GATEWAY_CONFIG_FILE);
}

// ── The build: code.capnp (§1) ─────────────────────────────────────────────

/**
 * code.capnp's constants, as a Worker takes them: capnp prints JSON only for
 * a struct, so they are read as the fields of one, the way a rendered config
 * reads them, with the digest as a text binding's.
 */
function codeAsWorker(dir) {
  const file = join(dir, "read.capnp");
  writeFileSync(
    file,
    `using Workerd = import "/workerd/workerd.capnp";
using Code = import ${capnpString(CODE_IMPORT)};

const worker :Workerd.Worker = (
  modules = Code.modules,
  compatibilityDate = Code.compatibilityDate,
  compatibilityFlags = Code.compatibilityFlags,
  durableObjectNamespaces = Code.durableObjectNamespaces,
  bindings = [ ( name = "DIGEST", text = Code.templateDigest ) ],
);
`,
  );
  return evalConstant(file, "worker", REPO, [dir]);
}

test("code.capnp holds the modules beside it, the template's fields of the Worker's code, and the template's digest", () => {
  const dir = sandbox("gateway-code-");
  try {
    writeCode(dir, TEMPLATE, { worker: "export default {};\n", wasm: ["a.wasm", "b.wasm"] });
    const code = codeAsWorker(dir);
    assert.deepEqual(code.modules.map((m) => m.name), [WORKER_MODULE.name, "a.wasm", "b.wasm"]);
    assert.equal(code.modules[0].esModule, "export default {};\n");
    assert.ok(code.modules.slice(1).every((m) => "wasm" in m), "a wasm module is not embedded as wasm");

    // Each field of the code is the template's own, as capnp evaluates it.
    const worker = evalCheckoutConfig(REPO).services.find((s) => s.name === GATEWAY_WORKER).worker;
    for (const field of ["compatibilityDate", "compatibilityFlags", "durableObjectNamespaces"]) {
      assert.deepEqual(code[field], worker[field], field);
    }
    assert.deepEqual(code.bindings, [{ name: "DIGEST", text: templateDigest(TEMPLATE) }]);
    assert.match(templateDigest(TEMPLATE), /^sha256:[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the template's digest is of every byte, a comment's too", () => {
  assert.notEqual(templateDigest(`${TEMPLATE}# a comment\n`), templateDigest(TEMPLATE));
  assert.equal(templateDigest(TEMPLATE), templateDigest(String(TEMPLATE)));
});

test("templateCode reads the built Worker's name and the text of each field of its code", () => {
  const code = templateCode(TEMPLATE);
  assert.equal(code.worker, GATEWAY_WORKER);
  assert.equal(JSON.parse(code.compatibilityDate), evalCheckoutConfig(REPO).services.find((s) => s.name === GATEWAY_WORKER).worker.compatibilityDate);
});

// ── The render, on the declarations this repository ships (§2) ─────────────

const DECLARATIONS = [".", ...readdirSync(join(REPO, "recipes"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
  .map((d) => join("recipes", d.name))];

for (const where of DECLARATIONS) {
  test(`the rendered config carries the declaration, the two digests and a socket for each port: ${where === "." ? "this repository's cluster.toml" : where}`, async () => {
    const cluster = await parseTomlToCluster(readFileSync(join(REPO, where, "cluster.toml"), "utf8"));
    const dir = sandbox("gateway-render-");
    try {
      const declaration = readFileSync(join(REPO, where, "gateway", GATEWAY_FILES.declaration), "utf8");
      const rendered = evalGatewayConfig(writeRendered(dir, renderGatewayConfig(TEMPLATE, cluster, JSON.parse(declaration)), declaration), REPO);

      // The declaration, and the digests of the template it was rendered
      // with and of the one the code was built with: one template here.
      const bindings = rendered.services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
      const named = (name) => bindings.filter((b) => b.name === name);
      assert.deepEqual(named(GATEWAY_BINDINGS.declaration), [{ name: GATEWAY_BINDINGS.declaration, json: declaration }]);
      assert.deepEqual(named(GATEWAY_BINDINGS.rendered), [{ name: GATEWAY_BINDINGS.rendered, text: templateDigest(TEMPLATE) }]);
      assert.deepEqual(named(GATEWAY_BINDINGS.built), [{ name: GATEWAY_BINDINGS.built, text: templateDigest(TEMPLATE) }]);
      // What the placement gives the host, the config takes from its environment.
      for (const name of [GATEWAY_BINDINGS.authorities, GATEWAY_BINDINGS.names]) assert.deepEqual(named(name), [{ name, fromEnvironment: name }]);

      // A socket for each port the host declares, serving its own Worker.
      const host = cluster.bundles.find((b) => b.workerdServiceName === GATEWAY_WORKER && !b.kind?.workerd);
      const expected = host.ports.map((p) =>
        evalWorkerdValue(REPO, "Socket", `( name = ${capnpString(p.name)}, address = ${capnpString(p.socket ? `unix:${p.socket}` : `*:${p.port}`)}, http = (), service = ${capnpString(GATEWAY_WORKER)} )`),
      );
      assert.ok(expected.length > 0, "the host declares no port, so no socket was compared");
      assert.deepEqual(rendered.sockets, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("each cluster directory's committed gateway config is what its cluster.toml renders", async () => {
  // `cluster:toml:check-drift` and `recipes:check` hold the same through the
  // CLI; this reads the files the host run and compose serve.
  for (const where of DECLARATIONS) {
    const cluster = await parseTomlToCluster(readFileSync(join(REPO, where, "cluster.toml"), "utf8"));
    assert.equal(readFileSync(join(REPO, where, GATEWAY_CONFIG_FILE), "utf8"), renderGatewayConfig(TEMPLATE, cluster, declarationIn(where)), where);
  }
});

test("each cluster directory's gateway config sends what the gateway requests with no binding outside the cluster only where its host declares that it calls hosts there (ADR-0078 §10)", async () => {
  const sent = [];
  for (const where of DECLARATIONS) {
    const host = gatewayHost(await parseTomlToCluster(readFileSync(join(REPO, where, "cluster.toml"), "utf8")));
    const { worker } = evalGatewayConfig(join(REPO, where, GATEWAY_CONFIG_FILE), REPO).services.find((s) => s.name === GATEWAY_WORKER);
    assert.equal(worker.globalOutbound.name, callsOutside(host) ? IMPLICIT_SERVICE : NO_NETWORK_SERVICE, where);
    sent.push(worker.globalOutbound.name);
  }
  assert.deepEqual([...new Set(sent)].sort(), [IMPLICIT_SERVICE, NO_NETWORK_SERVICE], "both kinds were read");
});

test("a config rendered from one template and code built from another carry different digests, which the gateway compares when it starts (§6)", async () => {
  const cluster = await parseTomlToCluster(readFileSync(join(REPO, "cluster.toml"), "utf8"));
  const dir = sandbox("gateway-digests-");
  try {
    const edited = `${TEMPLATE}# an edit after the image was built\n`;
    writeCode(join(dir, "code"), TEMPLATE);
    const rendered = evalWorkerdConfig(writeRendered(dir, renderGatewayConfig(edited, cluster, declarationIn("."))), REPO, [join(dir, "code")]);
    const bindings = rendered.services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
    const text = (name) => bindings.find((b) => b.name === name).text;
    assert.equal(text(GATEWAY_BINDINGS.rendered), templateDigest(edited));
    assert.equal(text(GATEWAY_BINDINGS.built), templateDigest(TEMPLATE));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── The built Worker is the one its marker says ────────────────────────────

/** A gateway host with one port and one connection, to a peer read as PEER, and the state the gateway keeps. */
const GATEWAY_CLUSTER = `[metadata]
name = "gateway-config-test"
version = "0.1.0"

[[bundles]]
description = "gateway"
hypervisorRationale = "test gateway"
kind = "external"
name = "gateway"
tier = "hypervisor"
workerdServiceName = "${GATEWAY_WORKER}"

[bundles.external]
args = ${JSON.stringify(GATEWAY_ARGS)}
image = "cloister:test"
state = "gateway-store"

[[bundles.external.env]]
name = "PEER"
connection = "peer"

[[bundles.ports]]
name = "http"
port = 8787
appProtocol = "art.http"
expose = "edge"

[[bundles]]
description = "peer"
kind = "external"
name = "peer"
tier = "cluster"

[bundles.external]
image = "peer:test"

[[bundles.ports]]
name = "http"
port = 9000
appProtocol = "art.http"
expose = "cluster"

[[connections]]
from = "gateway"
name = "peer"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "peer"
port = "http"
`;

// Another Worker is written before the one the image builds, and the text
// says `modules = [` in a comment and in a string before either. None of
// those is the list of the image's code: the marked one is.
const OTHER_MODULE = "export default {};";
const BASE = `using Workerd = import "/workerd/workerd.capnp";

# A comment may say modules = [ and is no list.
const otherWorker :Workerd.Worker = (
  compatibilityDate = "${compatibilityDate}",
  modules = [
    ( name = "other.js", esModule = ${JSON.stringify(OTHER_MODULE)} ),
  ],
  bindings = [
    ( name = "NOTE", text = "modules = [ is text here" ),
  ],
);

const cloisterWorker :Workerd.Worker = (
  compatibilityDate = "${compatibilityDate}",
  compatibilityFlags = [],
  modules = [
    ${BUILT_MODULES_MARKER}
    ( name = "worker", esModule = embed "dist/cloister/index.js" ),
  ],
  bindings = [
    ${BINDINGS_MARKER} ${GATEWAY_WORKER}
  ],
  durableObjectNamespaces = [],
  globalOutbound = "",
);

const config :Workerd.Config = (
  services = [
    ( name = "other", worker = .otherWorker ),
    ( name = "${GATEWAY_WORKER}", worker = .cloisterWorker ),
    ${SERVICES_MARKER}
  ],
  sockets = [],
);
`;

test("the image's code goes into the Worker whose modules list holds the marker, wherever it is, and into no other", async () => {
  const dir = sandbox("gateway-marked-");
  try {
    writeCode(join(dir, "code"), BASE, { worker: "/* built */" });
    const text = renderGatewayConfig(BASE, await parseTomlToCluster(GATEWAY_CLUSTER), NO_NAMES);
    const rendered = evalWorkerdConfig(writeRendered(dir, text), REPO, [join(dir, "code")]);
    assert.deepEqual(modulesOf(rendered, GATEWAY_WORKER).map((m) => m.name), ["worker", "stub.wasm"]);
    assert.equal(modulesOf(rendered, GATEWAY_WORKER)[0].esModule, "/* built */");
    assert.deepEqual(modulesOf(rendered, "other"), [{ name: "other.js", esModule: OTHER_MODULE }]);
    // The no-network Worker is written after, as workerd-no-network.mjs writes it.
    assert.deepEqual(rendered.services.filter((s) => s.name === NO_NETWORK_SERVICE), [NO_NETWORK]);
    assert.doesNotMatch(text, /@cloister:/, "a marker survived into the rendered config");
    // The connection: an unwired external service named for the Worker and
    // the row, and a binding of the row's name to it.
    assert.match(text, /# Generated from cluster\.toml \(ADR-0075 §14\): bundle "gateway", connection "peer"\.\n\s*\( name = "cloister\.PEER", external = \( address = "127\.0\.0\.1:0", http = \(\) \) \),/);
    assert.match(text, /# Generated from cluster\.toml \(ADR-0075 §14\): connection "peer"\.\n\s*\( name = "PEER", service = "cloister\.PEER" \),/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── What the render refuses, by name ───────────────────────────────────────

/** `BASE` with `from` replaced by `to`, once. */
function base(from, to) {
  assert.equal(BASE.split(from).length, 2, `the test template holds ${JSON.stringify(from)} once`);
  return BASE.replace(from, () => to);
}

const MARKER_LINE = `    ${BUILT_MODULES_MARKER}\n`;

test("a template whose built Worker cannot be read stops the build and the render, naming why", async () => {
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  const cases = [
    ["no marker", base(MARKER_LINE, ""), /config\.capnp has 0 "# @cloister:built-modules" line\(s\), and needs one, inside the `modules = \[ \.\.\. \]` list of the Worker the image builds/],
    ["two markers", base(`    ( name = "other.js"`, `${MARKER_LINE}    ( name = "other.js"`), /config\.capnp has 2 "# @cloister:built-modules" line\(s\)/],
    ["a marker in a bindings list", base(MARKER_LINE, "").replace(`  bindings = [\n    ${BINDINGS_MARKER}`, () => `  bindings = [\n${MARKER_LINE}    ${BINDINGS_MARKER}`), /config\.capnp line \d+: "# @cloister:built-modules" is inside no `modules = \[ \.\.\. \]` list/],
    ["a field of the code left out", base("  compatibilityFlags = [],\n", ""), /sets "compatibilityFlags" 0 times, and must set it once: it is a field of the gateway's code, which the image carries \(ADR-0090 §1\)/],
    ["a field of the code set twice", base("  durableObjectNamespaces = [],\n", "  durableObjectNamespaces = [],\n  durableObjectNamespaces = [],\n"), /sets "durableObjectNamespaces" 2 times/],
    ["no way out for the render to write", base('  globalOutbound = "",\n', ""), /sets "globalOutbound" 0 times, and must set it once: the render writes there where the gateway's requests go when they name no binding \(ADR-0078 §10\)/],
    ["no bindings marker", base(`    ${BINDINGS_MARKER} ${GATEWAY_WORKER}\n`, ""), /hold 0 "# @cloister:connection-bindings <worker>" line\(s\), and need one that names the Worker/],
  ];
  for (const [label, template, message] of cases) {
    assert.throws(() => codeCapnp(template, []), message, `${label}: the build`);
    assert.throws(() => renderGatewayConfig(template, cluster, NO_NAMES), message, `${label}: the render`);
  }
});

test("a template the render cannot write the gateway's config from is refused, naming why", async () => {
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  const cases = [
    ["a built Worker of another name", base(`    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`, `    ${BINDINGS_MARKER} edge`), /config\.capnp's built Worker is "edge", and the gateway's Worker is "cloister"/],
    ["a binding the render writes", base(`( name = "NOTE", text =`, `( name = "${GATEWAY_BINDINGS.declaration}", text =`), /config\.capnp line \d+ names "CLOISTER_GATEWAY", a binding the render writes onto the gateway's Worker/],
    ["an embed outside the built Worker's modules", base(`esModule = ${JSON.stringify(OTHER_MODULE)}`, `esModule = embed "other.js"`), /config\.capnp line \d+ embeds a file, and only the built Worker's modules may/],
    ["no services marker", base(`    ${SERVICES_MARKER}\n`, ""), /config\.capnp has 0 "# @cloister:connection-services" line\(s\)/],
    ["no sockets", base("  sockets = [],\n", ""), /sets "sockets" 0 times/],
    ["a way out written in the template", base('  globalOutbound = "",', `  globalOutbound = "other",`), /config\.capnp line \d+ sets the gateway's Worker's globalOutbound to "other", and the render writes it, from whether the gateway's host declares that it calls hosts outside the cluster\. Leave it "" \(ADR-0078 §10\)/],
    ["a socket written in the template", base("  sockets = [],", `  sockets = [ ( name = "http", address = "*:8787", http = (), service = "${GATEWAY_WORKER}" ) ],`), /config\.capnp line \d+ writes a socket, and the render writes the sockets list: one socket for each port the gateway's host declares/],
    ["two schema imports", base(`using Workerd = import "/workerd/workerd.capnp";\n`, `using Workerd = import "/workerd/workerd.capnp";\nusing Workerd = import "/workerd/workerd.capnp";\n`), /config\.capnp has 2 `using Workerd = import "\/workerd\/workerd\.capnp";` line\(s\)/],
  ];
  for (const [label, template, message] of cases) assert.throws(() => renderGatewayConfig(template, cluster, NO_NAMES), message, label);
  // A comment may name a binding the render writes.
  assert.doesNotThrow(() => renderGatewayConfig(base("# A comment may say modules", `# ${GATEWAY_BINDINGS.declaration} is the render's. A comment may say modules`), cluster, NO_NAMES));
});

test("a cluster whose gateway host its config cannot serve is refused, naming the bundle and the port", async () => {
  const parsed = await parseTomlToCluster(GATEWAY_CLUSTER);
  const withHost = (change) => ({ ...parsed, bundles: parsed.bundles.map((b) => (b.name === "gateway" ? change(structuredClone(b)) : b)) });
  const cases = [
    ["no gateway host", { ...parsed, bundles: parsed.bundles.filter((b) => b.name !== "gateway") }, /no bundle runs the gateway: none names its own Worker "cloister"/],
    ["no port", withHost((b) => ({ ...b, ports: [] })), /bundle "gateway" runs the gateway and declares no port, so its config would serve nothing/],
    ["a port no workerd socket speaks", withHost((b) => ({ ...b, ports: [{ ...b.ports[0], appProtocol: "art.grpc" }] })), /its port "http" speaks "art\.grpc"\. Its config serves each port with a workerd socket, which speaks HTTP\/1\.1/],
    ["a port with neither a number nor a socket", withHost((b) => ({ ...b, ports: [{ ...b.ports[0], port: 0 }] })), /its port "http" has no number and no socket/],
  ];
  for (const [label, cluster, message] of cases) assert.throws(() => renderGatewayConfig(BASE, cluster, NO_NAMES), message, label);
});

// ── Configuration values: the host's environment (§5) ──────────────────────

/** `BASE` with the gateway's Worker taking LEVEL and KEY from its environment. */
const ENVIRONMENT_BASE = base(
  `  bindings = [\n    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`,
  `  bindings = [\n    ( name = "LEVEL", fromEnvironment = "LEVEL" ),\n    ( name = "KEY",\n      # a comment between the fields\n      fromEnvironment = "KEY",\n    ),\n    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`,
);

/** `GATEWAY_CLUSTER` with more env rows on the gateway's host. */
const withRows = (...rows) => GATEWAY_CLUSTER.replace(
  '[[bundles.external.env]]\nname = "PEER"\nconnection = "peer"\n',
  () => `[[bundles.external.env]]\nname = "PEER"\nconnection = "peer"\n${rows.map(([name, field]) => `\n[[bundles.external.env]]\nname = "${name}"\n${field}\n`).join("")}`,
);

test("a binding the template takes from the environment stays so when the gateway's host gives the value, and is the empty text when it does not (§5)", async () => {
  const cluster = await parseTomlToCluster(withRows(["LEVEL", 'value = "debug"']));
  const dir = sandbox("gateway-environment-");
  try {
    writeCode(join(dir, "code"), ENVIRONMENT_BASE);
    const rendered = evalWorkerdConfig(writeRendered(dir, renderGatewayConfig(ENVIRONMENT_BASE, cluster, NO_NAMES)), REPO, [join(dir, "code")]);
    const bindings = rendered.services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
    assert.deepEqual(bindings.find((b) => b.name === "LEVEL"), { name: "LEVEL", fromEnvironment: "LEVEL" });
    assert.deepEqual(bindings.find((b) => b.name === "KEY"), { name: "KEY", text: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // A secret row is a value too: the placement sets it, from its store.
  const secret = renderGatewayConfig(ENVIRONMENT_BASE, await parseTomlToCluster(withRows(["KEY", 'secret = "gateway-key"'])), NO_NAMES);
  assert.match(secret, /\( name = "KEY",\n\s*# a comment between the fields\n\s*fromEnvironment = "KEY",/);
  assert.match(secret, /\( name = "LEVEL", text = "" \)/);
  // The template this checkout builds takes the gateway's configuration
  // values from its host's environment, and nothing else: a row it does not
  // take is refused with the names of the ones it does. workerd binds null
  // to one the host declares and its process lacks, and the code reads null
  // as unset: each has a test of that beside its empty case
  // (test/vault-store.test.ts, test/routes/lease-gate.test.ts,
  // test/storage/ca-bundle-source.test.ts,
  // test/routes/well-known-identity.test.ts,
  // test/routes/actor-fingerprint.test.ts, test/spec/interlace-receipts.test.ts,
  // test/routes/web-page.test.ts, test/routes/gateway-names.test.ts).
  // A value added here gets one.
  const takes = [
    "VAULT_KEK_SOURCE",
    "VAULT_KEK_TENANT_SCOPED",
    "INTERLACE_ROOT_PUBKEY",
    "INTERLACE_ACTOR_FP",
    "RECEIPT_SIGNING_KEY",
    "RECEIPT_EPOCH",
    "ALLOWED_ORIGINS",
    "ALLOWED_HOSTS",
    "KEK_HELPER_TOKEN",
  ];
  const unread = await parseTomlToCluster(withRows(["NOTHING_READS_IT", 'value = "x"']));
  assert.throws(
    () => renderGatewayConfig(TEMPLATE, unread, NO_NAMES),
    new RegExp(`: they take ${takes.map((name) => `"${name}"`).join(", ")}\\. A Worker reads`),
  );
});

test("a value the render cannot hold to the host's declaration is refused, naming why (§5)", async () => {
  const cluster = await parseTomlToCluster(withRows(["LEVEL", 'value = "debug"']));
  const cases = [
    [
      "a value no binding reads",
      ENVIRONMENT_BASE,
      await parseTomlToCluster(withRows(["MODE", 'value = "dev"'])),
      /bundle "gateway" runs the gateway, and its env row "MODE" is bound to no connection, so it is a value of the gateway's configuration, and neither config\.capnp nor gateway\.json takes one of that name from its environment: they take "LEVEL", "KEY"\. A Worker reads a variable only through a binding \(ADR-0090 §5, §8\)/,
    ],
    [
      // workerd reads this one itself: in its environment at all, the empty
      // value included, it turns every autogate on (ADR-0013, amended
      // 2026-12-09). It is refused as any value no binding reads is.
      "a variable workerd reads itself",
      ENVIRONMENT_BASE,
      await parseTomlToCluster(withRows(["WORKERD_ALL_AUTOGATES", 'value = ""'])),
      /bundle "gateway" runs the gateway, and its env row "WORKERD_ALL_AUTOGATES" is bound to no connection, so it is a value of the gateway's configuration, and neither config\.capnp nor gateway\.json takes one of that name from its environment/,
    ],
    [
      "a variable of another name",
      ENVIRONMENT_BASE.replace('fromEnvironment = "LEVEL"', 'fromEnvironment = "LOG_LEVEL"'),
      cluster,
      /config\.capnp line \d+: a binding the gateway's Worker takes from its host's environment is written `\( name = "X", fromEnvironment = "X" \)`/,
    ],
    [
      "a variable named with an escape",
      ENVIRONMENT_BASE.replace('fromEnvironment = "LEVEL"', 'fromEnvironment = "LEV\\x45L"'),
      cluster,
      /a binding the gateway's Worker takes from its host's environment is written/,
    ],
    [
      "a value taken outside the built Worker's bindings",
      ENVIRONMENT_BASE.replace('( name = "NOTE", text = "modules = [ is text here" )', '( name = "NOTE", fromEnvironment = "NOTE" )'),
      cluster,
      /config\.capnp line \d+ takes a value from the environment, and only a binding in the list of the built Worker's bindings may/,
    ],
  ];
  for (const [label, template, c, message] of cases) assert.throws(() => renderGatewayConfig(template, c, NO_NAMES), message, label);
  // A comment may say fromEnvironment.
  assert.doesNotThrow(() => renderGatewayConfig(ENVIRONMENT_BASE.replace("# A comment may say modules", "# A comment may say fromEnvironment = and modules"), cluster, NO_NAMES));
});

// ── A text the declaration names (§8) ──────────────────────────────────────

/** A declaration that names ACTOR_KEY as the binding of the actor's public key. */
const NAMES_KEY = Object.freeze({ actor: { algorithm: "ed25519", pubkeyBinding: "ACTOR_KEY" } });

test("the text the declaration names for the actor's key is bound as a configuration value is: from the environment when the host declares it, else the empty text (§8)", async () => {
  const dir = sandbox("gateway-declared-");
  try {
    writeCode(join(dir, "code"), BASE);
    const bindingsOf = (text) =>
      evalWorkerdConfig(writeRendered(dir, text, `${JSON.stringify(NAMES_KEY)}\n`), REPO, [join(dir, "code")]).services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
    const key = (bindings) => bindings.filter((b) => b.name === "ACTOR_KEY");
    assert.deepEqual(key(bindingsOf(renderGatewayConfig(BASE, await parseTomlToCluster(GATEWAY_CLUSTER), NAMES_KEY))), [{ name: "ACTOR_KEY", text: "" }]);
    // The host's value row is taken: the declaration reads it.
    const given = await parseTomlToCluster(withRows(["ACTOR_KEY", 'value = "a key"']));
    assert.deepEqual(key(bindingsOf(renderGatewayConfig(BASE, given, NAMES_KEY))), [{ name: "ACTOR_KEY", fromEnvironment: "ACTOR_KEY" }]);
    // A declaration that names no key binds none, and a value row nothing takes is refused.
    assert.deepEqual(key(bindingsOf(renderGatewayConfig(BASE, await parseTomlToCluster(GATEWAY_CLUSTER), { actor: { algorithm: "ed25519" } }))), []);
    assert.throws(() => renderGatewayConfig(BASE, given, NO_NAMES), /its env row "ACTOR_KEY" is bound to no connection/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // A name the template binds as a text keeps that binding, and gets no other.
  const kept = renderGatewayConfig(ENVIRONMENT_BASE, await parseTomlToCluster(GATEWAY_CLUSTER), { actor: { pubkeyBinding: "KEY" } });
  assert.equal(kept.match(/name = "KEY"/g)?.length, 1, kept);
});

test("a text the declaration names that the config binds as something else, or cannot bind, is refused, naming why (§8)", async () => {
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  const named = (name) => ({ actor: { pubkeyBinding: name } });
  const store = base(`    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`, `    ( name = "STORE", durableObjectNamespace = "Store" ),\n    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`);
  const cases = [
    ["a connection's binding", BASE, named("PEER"), /gateway\.json names "PEER" as actor\.pubkeyBinding, which the gateway's Worker reads as a text, and "PEER" is the binding of connection "peer", a service \(ADR-0075 §14\)\. Name another in cluster\.toml's \[gateway\.actor\] \(ADR-0090 §8\)/],
    ["a binding the render writes", BASE, named(GATEWAY_BINDINGS.declaration), /and "CLOISTER_GATEWAY" is a binding the render writes \(ADR-0090 §2, §6\)/],
    ["a binding the template writes as another kind", store, named("STORE"), /and "STORE" is a binding config\.capnp writes as durableObjectNamespace/],
    ["a name no binding can have", BASE, named("ACTOR-KEY"), /gateway\.json names "ACTOR-KEY" as actor\.pubkeyBinding, and a binding is read as env\.<name>, and character "-" at 5 is not a letter, digit or underscore/],
    ["no declaration", BASE, undefined, /the render takes the declaration its config embeds, gateway\/gateway\.json, as an object, and binds the names it gives; it was given undefined/],
    ["a declaration that is a list", BASE, [], /it was given an array/],
  ];
  for (const [label, template, declaration, message] of cases) assert.throws(() => renderGatewayConfig(template, cluster, declaration), message, label);
});

// ── The vault's key (ADR-0014, §5, amended 2026-12-20) ─────────────────────

/**
 * `BASE` with the gateway's Worker taking its key source and the caller token
 * the vault sends the key helper from its environment, as config.capnp's does.
 */
const KEY_BASE = base(
  `  bindings = [\n    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`,
  `  bindings = [\n    ( name = "${KEY_SOURCE_BINDING}", fromEnvironment = "${KEY_SOURCE_BINDING}" ),\n` +
    `    ( name = "${HELPER_TOKEN_BINDING}", fromEnvironment = "${HELPER_TOKEN_BINDING}" ),\n    ${BINDINGS_MARKER} ${GATEWAY_WORKER}`,
);

/** The row of a host that declares the caller token the vault sends the key helper, a secret of the host's. */
const TOKEN_ROW = Object.freeze([HELPER_TOKEN_BINDING, 'secret = "kek-helper-token"']);

/** The rows of a host whose key source names the variable VAULT_KEK, a secret of the host's. */
const KEY_ROWS = Object.freeze([
  [KEY_SOURCE_BINDING, 'value = "env://VAULT_KEK"'],
  ["VAULT_KEK", 'secret = "gateway-kek"'],
]);

/** The gateway host of the cluster `toml` parses to. */
const hostOf = async (toml) => (await parseTomlToCluster(toml)).bundles.find((b) => b.name === "gateway");

test("the variable a literal env:// key source names is bound from the host's environment, as the secret it declares (§5, amended 2026-12-20)", async () => {
  const dir = sandbox("gateway-key-");
  try {
    writeCode(join(dir, "code"), KEY_BASE);
    const text = renderGatewayConfig(KEY_BASE, await parseTomlToCluster(withRows(...KEY_ROWS)), NO_NAMES);
    const bindings = evalWorkerdConfig(writeRendered(dir, text), REPO, [join(dir, "code")]).services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
    assert.deepEqual(bindings.filter((b) => b.name === KEY_SOURCE_BINDING), [{ name: KEY_SOURCE_BINDING, fromEnvironment: KEY_SOURCE_BINDING }]);
    assert.deepEqual(bindings.filter((b) => b.name === "VAULT_KEK"), [{ name: "VAULT_KEK", fromEnvironment: "VAULT_KEK" }]);
    // The config's header says whose key it is, and where it comes from.
    assert.match(text, /# The vault's key is the variable "gateway"'s VAULT_KEK_SOURCE names,\n# a secret the placement sets/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The name is read as the vault reads it: from the spec trimmed (kekSourceSpec, src/vault-store.ts).
  assert.equal(keySourceVariable(await hostOf(withRows([KEY_SOURCE_BINDING, 'value = "  env://VAULT_KEK\\n"']))), "VAULT_KEK");
  // No file says which variable a secret key source names, and the helper's
  // schemes name none: the render binds no variable for them.
  const none = [
    ["no key source", GATEWAY_CLUSTER],
    ["a secret key source", withRows([KEY_SOURCE_BINDING, 'secret = "kek-source"'])],
    ["a helper's key source", withRows([KEY_SOURCE_BINDING, 'value = "keychain://cloister/kek"'], TOKEN_ROW)],
    ["ENV://, which the vault does not read as env://", withRows([KEY_SOURCE_BINDING, 'value = "ENV://VAULT_KEK"'])],
  ];
  for (const [label, toml] of none) {
    assert.equal(keySourceVariable(await hostOf(toml)), null, label);
    const text = renderGatewayConfig(KEY_BASE, await parseTomlToCluster(toml), NO_NAMES);
    assert.doesNotMatch(text, /The vault's key/, label);
  }
  // A cluster no bundle of which runs the gateway has no key source.
  assert.equal(keySourceVariable(null), null);
});

test("a key source whose variable the render cannot bind is refused, naming why (§5, amended 2026-12-20)", async () => {
  const source = (spec) => [KEY_SOURCE_BINDING, `value = ${JSON.stringify(spec)}`];
  const secret = (name) => [name, 'secret = "gateway-kek"'];
  const cases = [
    ["an empty name", [source("env://")], NO_NAMES, /bundle "gateway" declares VAULT_KEK_SOURCE as "env:\/\/", a key source the vault reads from the variable it names \(ADR-0014\), and the vault refuses an empty name: a name is letters, digits and "_" \(vault\/src\/kek-source\.ts\)/],
    ["a name the vault refuses", [source("env://VAULT-KEK")], NO_NAMES, /and the vault refuses "VAULT-KEK": a name is letters, digits and "_"/],
    ["a name no env row can have", [source("env://1KEK")], NO_NAMES, /and no env row can be named "1KEK": character "1" at 0 is not a letter, digit or underscore \(a name starts with a letter or underscore\)/],
    ["a connection's binding", [source("env://PEER")], NO_NAMES, /so the vault reads its key from the variable "PEER", and "PEER" is the binding of connection "peer", a service \(ADR-0075 §14\)\. The key is a binding of its own: name another variable \(ADR-0014, ADR-0090 §5\)/],
    // The parser refuses a row of this name (assertWorkerHosts), so the key source names it alone.
    ["a binding the render writes", [source(`env://${GATEWAY_BINDINGS.declaration}`)], NO_NAMES, /and "CLOISTER_GATEWAY" is a binding the render writes \(ADR-0090 §2, §6\)\. The key is a binding of its own/],
    ["the key source's own binding", [source(`env://${KEY_SOURCE_BINDING}`)], NO_NAMES, /and "VAULT_KEK_SOURCE" is a binding config\.capnp writes as fromEnvironment\. The key is a binding of its own/],
    ["the text the declaration names", [source("env://ACTOR_KEY"), secret("ACTOR_KEY")], NAMES_KEY, /and "ACTOR_KEY" is the text gateway\.json names as actor\.pubkeyBinding\. The key is a binding of its own/],
    ["no row of the variable", [source("env://VAULT_KEK")], NO_NAMES, /so the vault reads its key from the variable "VAULT_KEK", and it declares no env row of that name, so the vault would read no key\. Declare the row as a secret, `name = "VAULT_KEK"` with `secret` naming the secret that holds the key/],
    ["the variable written in cluster.toml", [source("env://VAULT_KEK"), ["VAULT_KEK", 'value = "not-a-key"']], NO_NAMES, /and it declares "VAULT_KEK" as a literal, so the key would be written in cluster\.toml and in what is rendered from it\. Declare the row as a secret, which the placement sets from its store/],
  ];
  for (const [label, rows, declaration, message] of cases) {
    const cluster = await parseTomlToCluster(withRows(...rows));
    assert.throws(() => renderGatewayConfig(KEY_BASE, cluster, declaration), message, label);
  }
  // keySourceVariable refuses what the vault or a binding cannot name, as the render does.
  const refused = await hostOf(withRows(source("env://VAULT-KEK")));
  assert.throws(() => keySourceVariable(refused), /the vault refuses "VAULT-KEK"/);
});

test("a secret of the host's that no binding reads is refused, and the refusal says how to make it the vault's key when the template reads a key source", async () => {
  const kek = ["VAULT_KEK", 'secret = "gateway-kek"'];
  const hint = /\. If "VAULT_KEK" holds the vault's key, declare VAULT_KEK_SOURCE as the literal "env:\/\/VAULT_KEK": the render binds the variable a literal key source names \(ADR-0014, ADR-0090 §5\)/;
  const alone = await parseTomlToCluster(withRows(kek));
  assert.throws(() => renderGatewayConfig(KEY_BASE, alone, NO_NAMES), hint);
  // A key source of another scheme names no variable, and the hint still stands.
  const helper = await parseTomlToCluster(withRows([KEY_SOURCE_BINDING, 'value = "keychain://cloister/kek"'], TOKEN_ROW, kek));
  assert.throws(() => renderGatewayConfig(KEY_BASE, helper, NO_NAMES), hint);
  // No hint for a literal, which is no key, for a template that reads no key
  // source, or for a host whose key source names another variable.
  const unread = (row) => (e) => new RegExp(`env row "${row}" is bound to no connection`).test(e.message) && !/holds the vault's key/.test(e.message);
  const literal = await parseTomlToCluster(withRows(["VAULT_KEK", 'value = "not-a-key"']));
  assert.throws(() => renderGatewayConfig(KEY_BASE, literal, NO_NAMES), unread("VAULT_KEK"));
  assert.throws(() => renderGatewayConfig(BASE, alone, NO_NAMES), unread("VAULT_KEK"));
  const other = await parseTomlToCluster(withRows(...KEY_ROWS, ["SPARE", 'secret = "spare"']));
  assert.throws(() => renderGatewayConfig(KEY_BASE, other, NO_NAMES), unread("SPARE"));
});

// ── The vault's caller token to the key helper (ADR-0019, amended 2026-12-23) ──

/** The message `render` throws, or "rendered" when it throws none. */
const refusalOf = (render) => {
  try {
    render();
  } catch (err) {
    return err.message;
  }
  return "rendered";
};

test("the caller token the vault sends the key helper is bound from the host's environment, as the secret it declares, and is the empty text when it declares none (ADR-0019, amended 2026-12-23)", async () => {
  const dir = sandbox("gateway-helper-token-");
  try {
    writeCode(join(dir, "code"), KEY_BASE);
    const tokenOf = async (...rows) => {
      const text = renderGatewayConfig(KEY_BASE, await parseTomlToCluster(withRows(...rows)), NO_NAMES);
      const bindings = evalWorkerdConfig(writeRendered(dir, text), REPO, [join(dir, "code")]).services.find((s) => s.name === GATEWAY_WORKER).worker.bindings;
      return bindings.filter((b) => b.name === HELPER_TOKEN_BINDING);
    };
    const taken = [{ name: HELPER_TOKEN_BINDING, fromEnvironment: HELPER_TOKEN_BINDING }];
    const none = [{ name: HELPER_TOKEN_BINDING, text: "" }];
    assert.deepEqual(await tokenOf([KEY_SOURCE_BINDING, 'value = "keychain://cloister/kek"'], TOKEN_ROW), taken);
    // A key source the render cannot read, a secret one, takes the token
    // when the host declares it, and the vault refuses at its first read of
    // the key when it needs one and has none.
    assert.deepEqual(await tokenOf([KEY_SOURCE_BINDING, 'secret = "kek-source"'], TOKEN_ROW), taken);
    assert.deepEqual(await tokenOf([KEY_SOURCE_BINDING, 'secret = "kek-source"']), none);
    assert.deepEqual(await tokenOf(), none);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keySourceHelperScheme reads a literal key source of the host's as the vault reads it, and names its helper scheme", async () => {
  for (const scheme of HELPER_SCHEMES) {
    assert.equal(keySourceHelperScheme(await hostOf(withRows([KEY_SOURCE_BINDING, `value = "${scheme}cloister/kek"`]))), scheme);
  }
  // Trimmed, as kekSourceSpec reads it (src/vault-store.ts).
  assert.equal(keySourceHelperScheme(await hostOf(withRows([KEY_SOURCE_BINDING, 'value = "  keychain://cloister/kek\\n"']))), "keychain://");
  const none = [
    ["no key source", GATEWAY_CLUSTER],
    ["a secret key source", withRows([KEY_SOURCE_BINDING, 'secret = "kek-source"'])],
    ["an env:// key source", withRows([KEY_SOURCE_BINDING, 'value = "env://VAULT_KEK"'], ["VAULT_KEK", 'secret = "gateway-kek"'])],
    ["KEYCHAIN://, which the vault does not read as keychain://", withRows([KEY_SOURCE_BINDING, 'value = "KEYCHAIN://cloister/kek"'])],
  ];
  for (const [label, toml] of none) assert.equal(keySourceHelperScheme(await hostOf(toml)), null, label);
  assert.equal(keySourceHelperScheme(null), null);
});

test("a secret the code reads by name is refused as a literal, and taken as a secret (§5, amended 2026-12-29)", async () => {
  assert.ok(SECRET_BINDINGS.includes("RECEIPT_SIGNING_KEY") && SECRET_BINDINGS.includes(HELPER_TOKEN_BINDING), SECRET_BINDINGS.join(", "));
  for (const name of SECRET_BINDINGS) {
    const taken = renderGatewayConfig(TEMPLATE, await parseTomlToCluster(withRows([name, 'secret = "held-by-the-placement"'])), NO_NAMES);
    assert.ok(taken.includes(`( name = "${name}",\n      fromEnvironment = "${name}",`), name);
    // The refusal names the row, and never what it holds.
    for (const written of ["not-a-secret", ""]) {
      const literal = await parseTomlToCluster(withRows([name, `value = "${written}"`]));
      assert.equal(
        refusalOf(() => renderGatewayConfig(TEMPLATE, literal, NO_NAMES)),
        `bundle "gateway" declares ${name} as a literal, and it is a secret, so it would be written in cluster.toml and in what is ` +
          `rendered from it. Declare the row as a secret, \`name = "${name}"\` with \`secret\` naming the secret that holds it, ` +
          "which the placement sets from its store (ADR-0074 §4, ADR-0090 §5)",
        `${name} = ${JSON.stringify(written)}`,
      );
    }
  }
});

// ── The credential a vault service names (ADR-0058, amended 2026-12-29) ────

/** A declaration whose vault services, `first` and then `second`, name `names` as the bindings of their credentials. */
const namingCredentials = (...names) => ({
  vaultProxyServices: names.map((credentialBinding, i) => ({ name: ["first", "second"][i], ...(credentialBinding === undefined ? {} : { credentialBinding }) })),
});
/** The row of a host that declares `name` as a secret. */
const secretRow = (name) => [name, 'secret = "held-by-the-placement"'];

test("the binding a vault service names for its credential is bound from the environment when the host declares it, else as the empty text (ADR-0058)", async () => {
  const dir = sandbox("gateway-credential-");
  try {
    writeCode(join(dir, "code"), BASE);
    /** The gateway's bindings that hold a credential, of a host with `rows` and services that name `names`. */
    const bound = async (names, ...rows) => {
      const declaration = namingCredentials(...names);
      const text = renderGatewayConfig(BASE, await parseTomlToCluster(withRows(...rows)), declaration);
      return evalWorkerdConfig(writeRendered(dir, text, `${JSON.stringify(declaration)}\n`), REPO, [join(dir, "code")])
        .services.find((s) => s.name === GATEWAY_WORKER).worker.bindings.filter((b) => ["FIRST_KEY", "SECOND_KEY"].includes(b.name));
    };
    assert.deepEqual(await bound(["FIRST_KEY", "SECOND_KEY"]), [{ name: "FIRST_KEY", text: "" }, { name: "SECOND_KEY", text: "" }]);
    assert.deepEqual(await bound(["FIRST_KEY", "SECOND_KEY"], secretRow("SECOND_KEY")), [
      { name: "FIRST_KEY", text: "" }, { name: "SECOND_KEY", fromEnvironment: "SECOND_KEY" },
    ]);
    // Two services may have one credential, which is bound once. One that names none binds none.
    assert.deepEqual(await bound(["FIRST_KEY", "FIRST_KEY"], secretRow("FIRST_KEY")), [{ name: "FIRST_KEY", fromEnvironment: "FIRST_KEY" }]);
    assert.deepEqual(await bound(["", undefined]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a vault service's credential is a secret in a binding of its own: a literal, or a name something else has, is refused, naming why (ADR-0058)", async () => {
  const named = 'gateway.json names "NAME" as the credentialBinding of the vault\'s service "first", which the gateway\'s Worker reads as a secret, and "NAME" is ';
  const another = ". Name another in cluster.toml's [[gateway.vaultProxyServices]] (ADR-0090 §8)";
  const cases = [
    ["a connection's binding", BASE, "PEER", 'the binding of connection "peer", a service (ADR-0075 §14)'],
    ["a binding the render writes", BASE, GATEWAY_BINDINGS.declaration, "a binding the render writes (ADR-0090 §2, §6)"],
    ["a setting of the gateway's", ENVIRONMENT_BASE, "LEVEL", "a binding config.capnp writes as fromEnvironment"],
    ["the vault's key source", KEY_BASE, KEY_SOURCE_BINDING, "a binding config.capnp writes as fromEnvironment"],
    ["the actor's public key", BASE, "ACTOR_KEY", "the text it names as actor.pubkeyBinding"],
  ];
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  for (const [label, template, name, is] of cases) {
    assert.equal(
      refusalOf(() => renderGatewayConfig(template, cluster, { ...NAMES_KEY, ...namingCredentials(name) })),
      named.replaceAll("NAME", () => name) + is + another,
      label,
    );
  }
  // The vault's own key is no service's.
  const keyedCluster = await parseTomlToCluster(withRows(...KEY_ROWS));
  assert.match(
    refusalOf(() => renderGatewayConfig(KEY_BASE, keyedCluster, namingCredentials("VAULT_KEK"))),
    /so the vault reads its key from the variable "VAULT_KEK", and "VAULT_KEK" is the secret gateway\.json names as the credentialBinding of the vault's service "first"\. The key is a binding of its own/,
  );
  assert.match(
    refusalOf(() => renderGatewayConfig(BASE, cluster, namingCredentials("FIRST-KEY"))),
    /^gateway\.json names "FIRST-KEY" as the credentialBinding of the vault's service "first", and a binding is read as env\.<name>, and character "-" at 5 is not a letter, digit or underscore/,
  );
  // The refusal of a literal names the row, and never what it holds.
  for (const written of ["not-a-secret", ""]) {
    const literal = await parseTomlToCluster(withRows(["FIRST_KEY", `value = "${written}"`]));
    assert.equal(
      refusalOf(() => renderGatewayConfig(BASE, literal, namingCredentials("FIRST_KEY"))),
      'bundle "gateway" declares FIRST_KEY as a literal, and it is a secret, so it would be written in cluster.toml and in what is rendered ' +
        'from it. Declare the row as a secret, `name = "FIRST_KEY"` with `secret` naming the secret that holds it, which the placement ' +
        "sets from its store (ADR-0074 §4, ADR-0090 §5)",
      JSON.stringify(written),
    );
  }
});

test("a key source the helper reads is refused where the host declares no caller token (ADR-0019, amended 2026-12-23)", async () => {
  // A literal key source the helper reads, of each scheme the vault sends it, with no token.
  for (const scheme of HELPER_SCHEMES) {
    const cluster = await parseTomlToCluster(withRows([KEY_SOURCE_BINDING, `value = "${scheme}cloister/kek"`]));
    assert.equal(
      refusalOf(() => renderGatewayConfig(KEY_BASE, cluster, NO_NAMES)),
      `bundle "gateway" declares VAULT_KEK_SOURCE as a key the helper resolves (${scheme}), and declares no env row ` +
        "KEK_HELPER_TOKEN, so the vault would refuse it: it asks the helper nothing without a caller token. Declare the row as a " +
        'secret, `name = "KEK_HELPER_TOKEN"` with `secret` naming the secret that holds the token, and give the helper the same ' +
        "token (ADR-0019, amended 2026-12-23)",
      scheme,
    );
  }
  // A template that takes no token from the environment refuses the row as a value no binding reads.
  const unread = await parseTomlToCluster(withRows(TOKEN_ROW));
  assert.ok(refusalOf(() => renderGatewayConfig(BASE, unread, NO_NAMES)).includes('its env row "KEK_HELPER_TOKEN" is bound to no connection'));
});

test("an httpProxy route is refused: it reaches its upstream by a URL var, which a workerd config cannot hold (§5)", async () => {
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  const route = (kind) => ({ routes: [{ path: "/proxy", kind }] });
  assert.throws(
    () => renderGatewayConfig(BASE, cluster, route({ httpProxy: { urlBinding: "UPSTREAM_URL", stripPrefix: "/proxy" } })),
    /gateway\.json declares the route "\/proxy" as httpProxy, which reaches its upstream by the URL var "UPSTREAM_URL", and a workerd config holds no URL, so under workerd the route would reach nothing \(ADR-0090 §5\)\. Declare it as serviceBindingProxy, whose binding a connection of "gateway" gives \(ADR-0075 §14\)/,
  );
  // In its minimal form, a route whose fields are all empty is the kind alone.
  assert.throws(() => renderGatewayConfig(BASE, cluster, route({ httpProxy: {} })), /as httpProxy, which reaches its upstream by the URL var ""/);
  assert.doesNotThrow(() => renderGatewayConfig(BASE, cluster, route({ serviceBindingProxy: { binding: "PEER", stripPrefix: "/proxy" } })));
});

/** A declaration with each kind of route and backend that asks a peer, each peer's binding named by what asks it. */
const EVERY_PEER = {
  routes: [
    { path: "/peer", kind: { serviceBindingProxy: { binding: "PROXIED", stripPrefix: "/peer" } } },
    { path: "/", kind: { tenantDispatch: { tenants: [{ name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" }] } } },
    {
      path: "/mcp",
      kind: {
        mcp: {
          backends: [
            { name: "own", handlesPrefix: "own_", kind: { durableObject: { binding: "BEAD_STORE", keyArg: "repo" } } },
            { name: "proxy", handlesPrefix: "proxy_", kind: { mcpProxy: { serviceBinding: "PROXY_MCP", urlBinding: "PROXY_URL", dynamicTools: true } } },
            { name: "bound", handlesPrefix: "bound_", kind: { serviceBinding: { binding: "BOUND_MCP" } } },
            { name: "uds", handlesPrefix: "uds_", kind: { udsForward: { companionBinding: "UDS_COMPANION", companionUrlBinding: "UDS_URL", socketPath: "/run/x.sock" } } },
            { name: "net", handlesPrefix: "net_", kind: { leylineNet: { companionBinding: "NET_COMPANION", companionUrlBinding: "NET_URL", upstreamId: "y" } } },
            // The vault makes this one's requests, so it names no service of its own (ADR-0092).
            { name: "vaulted", handlesPrefix: "vaulted_", kind: { mcpProxy: { vaultService: "remote", dynamicTools: true } } },
          ],
        },
      },
    },
  ],
};

test("the services the render holds a declaration to are the names the gateway's code reads as one under workerd, by the type of each field", () => {
  const { declaredNames } = envReads(REPO);
  const places = (rows) => rows.map(({ at, name }) => `${at} = ${name}`).sort();
  const shipped = [".", ...listRecipes(join(REPO, "recipes")).map((name) => join("recipes", name))].map(declarationIn);
  for (const declaration of [EVERY_PEER, ...shipped]) {
    const read = declaredNames(declaration, "gateway.json").filter(({ kind, paths }) => kind === "service" && paths.includes("workerd"));
    assert.ok(read.length > 0);
    assert.deepEqual(places(declaredServiceNames(declaration)), places(read));
  }
});

test("a declaration that names a service the cluster gives no binding for is refused, naming what names it and what gives one (§8, amended 2026-12-27)", async () => {
  const cluster = await parseTomlToCluster(GATEWAY_CLUSTER);
  const names = declaredServiceNames(EVERY_PEER);
  assert.deepEqual(names.map(({ by, field, name, url }) => [by, field, name, url]), [
    ['the route "/peer"', "binding", "PROXIED", ""],
    ['tenant "alice" of the route "/"', "binding", "T_ALICE", ""],
    ['backend "proxy" of the route "/mcp"', "serviceBinding", "PROXY_MCP", "PROXY_URL"],
    ['backend "bound" of the route "/mcp"', "binding", "BOUND_MCP", ""],
    ['backend "uds" of the route "/mcp"', "companionBinding", "UDS_COMPANION", "UDS_URL"],
    ['backend "net" of the route "/mcp"', "companionBinding", "NET_COMPANION", "NET_URL"],
  ]);
  /** EVERY_PEER with each name in it that is not `left` written as the one the cluster's connection gives. */
  const naming = (left) => JSON.parse(JSON.stringify(EVERY_PEER), (_, value) => (names.some(({ name }) => name === value && name !== left) ? "PEER" : value));
  const what = (gives) => `, so under workerd it would reach nothing. A service is bound by an env row of "gateway" that names a connection (ADR-0075 §14), or by the serviceBinding of an input that runs in no bundle (§17). ${gives} (ADR-0090 §8)`;
  const givesOne = what("This cluster's are PEER");
  // An mcpProxy backend, or the input that brings one, may ask through the vault instead (ADR-0092).
  const through = (what) => `. A server outside the cluster is asked through the vault service ${what} names as its vaultService (ADR-0092)`;
  const [orVault, orItsVault] = [through("a backend"), through("an input")];
  assert.doesNotThrow(() => renderGatewayConfig(BASE, cluster, naming(undefined)));
  for (const { by, field, name } of names) {
    const instead = name === "PROXY_MCP" ? orVault : "";
    assert.throws(() => renderGatewayConfig(BASE, cluster, naming(name)), new Error(`gateway.json: ${by} names "${name}" as its ${field}, and the cluster gives the gateway no service of that name${givesOne}${instead}`));
  }
  // One that gives a URL's name alone is reached where a deployment holds URLs.
  const alone = naming(undefined);
  const backends = alone.routes[2].kind.mcp.backends;
  delete backends[1].kind.mcpProxy.serviceBinding;
  assert.throws(() => renderGatewayConfig(BASE, cluster, alone), new Error(`gateway.json: backend "proxy" of the route "/mcp" gives no serviceBinding, only the URL var "PROXY_URL", and a workerd config holds no URL (ADR-0090 §5)${givesOne}${orVault}`));
  // A name an input brings is the operator's to change in that input's table, so the refusal names the input.
  const crumb = (names) => ({ ...cluster, inputs: [{ name: "crumb", tenancy: { host: "peer" }, ...names }] });
  assert.throws(() => renderGatewayConfig(BASE, crumb({ serviceBinding: "PROXY_MCP" }), naming("PROXY_MCP")), new Error(`gateway.json: backend "proxy" of the route "/mcp", which input "crumb" brings, names "PROXY_MCP" as its serviceBinding, and the cluster gives the gateway no service of that name${givesOne}${orItsVault}`));
  assert.throws(() => renderGatewayConfig(BASE, crumb({ urlBinding: "PROXY_URL" }), alone), new Error(`gateway.json: backend "proxy" of the route "/mcp", which input "crumb" brings, gives no serviceBinding, only the URL var "PROXY_URL", and a workerd config holds no URL (ADR-0090 §5)${givesOne}${orItsVault}`));
  delete backends[1].kind.mcpProxy.urlBinding;
  assert.throws(() => renderGatewayConfig(BASE, crumb({ serviceBinding: "", urlBinding: "" }), alone), new Error(`gateway.json: backend "proxy" of the route "/mcp" gives no serviceBinding${givesOne}${orVault}`));
  // A cluster that gives the gateway no service at all says so.
  const none = await parseTomlToCluster(editToml(GATEWAY_CLUSTER, (doc) => {
    bundleIn(doc, "gateway").external.env = [];
    doc.connections = [];
  }));
  assert.throws(() => renderGatewayConfig(BASE, none, naming(undefined)), new Error(`gateway.json: the route "/peer" names "PEER" as its binding, and the cluster gives the gateway no service of that name${what("This cluster declares neither")}`));
});

test("a connection the gateway's binding cannot carry is refused with the rule's message, by the parser and by the render", async () => {
  // The port and the connection agree; a Worker's binding does not carry it.
  const grpc = GATEWAY_CLUSTER.replace('name = "peer"\nappProtocol = "art.http"', 'name = "peer"\nappProtocol = "art.grpc"').replace('port = 9000\nappProtocol = "art.http"', 'port = 9000\nappProtocol = "art.grpc"');
  assert.notEqual(grpc, GATEWAY_CLUSTER);
  const message = /reads connection "peer" as "PEER", which speaks "art\.grpc"/;
  await assert.rejects(parseTomlToCluster(grpc), message);
  // The render reads the rule itself, for a cluster it is handed unparsed.
  const parsed = await parseTomlToCluster(GATEWAY_CLUSTER);
  const unparsed = structuredClone(parsed);
  unparsed.connections.find((c) => c.name === "peer").appProtocol = "art.grpc";
  unparsed.bundles.find((b) => b.name === "peer").ports[0].appProtocol = "art.grpc";
  assert.throws(() => renderGatewayConfig(BASE, unparsed, NO_NAMES), message);
});

test("a connection's label changes nothing its gateway is given: under each one a binding carries, its config, its declaration and its start are the same (threat model §13.7.5)", async () => {
  const given = [];
  for (const label of BINDING_PROTOCOLS) {
    const cluster = structuredClone(await parseTomlToCluster(GATEWAY_CLUSTER));
    cluster.connections.find((c) => c.name === "peer").appProtocol = label;
    cluster.bundles.find((b) => b.name === "peer").ports[0].appProtocol = label;
    given.push({ ...(await renderGateway(cluster, [])), ...hostStart(cluster, cluster.bundles.find((b) => b.name === "gateway"), () => "127.0.0.1:9000", "gateway") });
  }
  assert.ok(given.length > 1, "a service binding carries one label, so this compares nothing");
  for (const one of given) {
    assert.match(one.gatewayConfig, /name = "PEER"/);
    assert.deepEqual(one.flags, [`--external-addr=${GATEWAY_WORKER}.PEER=127.0.0.1:9000`]);
    assert.deepEqual(one, given[0]);
  }
});

// ── The graph, held to what generate writes, for a host (ADR-0089 §4, Rails) ─
//
// `cloister cluster graph` reads cluster.toml alone. Of an edge inside a host
// it says: a service binding to the target's Worker, held because the config
// names that Worker nowhere else and no socket serves it. Of an edge that
// leaves the host it says where the edge is carried. Both are claims about
// what `cloister cluster generate` writes. This declares the gateway's host,
// which runs a Worker for another bundle and also reaches a container beside
// it, has generate write its gateway config and its compose file, and
// requires each thing the graph says to be in them.
//
// A config that names the Worker by hand somewhere else is not the render's
// to refuse. lint:bundle-isolation Inv 19 refuses it, on the template
// evaluated with these same bindings, and the last assertion of the first
// test holds that model to the rendered config for a Worker inside a host.
//
// The second test is the same declaration, read by that rail and then run.
// The graph calls the edge inside the host a capability because the target's
// Worker is named only by the binding, and (ADR-0013) because a cluster-tier
// Worker has no way out of its own but the bindings a rail reads. The first
// half is text, held above. The second half is what workerd does, so the
// test runs it: the hosted Worker asks for a listener that is there, by
// `fetch()` and by `connect()`, and reaches nothing. Nor does the host's own
// Worker, which the graph says is kept from hosts outside the cluster.

// `tool` is cluster-tier, so it names the no-network Worker as its global
// outbound and declares no service for it: the render writes that service.
// Its module is text the template writes, a constant of the image like the
// rest of the template (ADR-0090 §1); the gateway's is the build's.
//
// The host's own Worker's is the render's to write, and this host declares no
// way out, so it is the no-network Worker too (ADR-0078 §10). A template
// declares the service "internet" once all the same, as workerd's schema
// writes the one it defines itself (Inv 22, ADR-0013 as amended 2026-12-20).
//
// Each Worker, asked, answers with what became of each thing it requested of
// the host and port it is asked about, with no binding.
const asks = (tag) => `Response.json(await probeOutbound(searchParams.get("host"), Number(searchParams.get("port")), "${tag}"))`;
const TOOL_MODULE = `${OUTBOUND_PROBE}
export default {
  async fetch(request) {
    const { searchParams } = new URL(request.url);
    return ${asks("tool")};
  },
};
`;

const HOST_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "${GATEWAY_WORKER}", worker = .gatewayWorker ),
    ( name = "tool", worker = .toolWorker ),
    ${SERVICES_MARKER}
    ${IMPLICIT_SERVICE_TEXT},
    ( name = "do-storage",
      disk = (
        path = "/data",
        writable = true,
      ),
    ),
  ],
  sockets = [],
);

const gatewayWorker :Workerd.Worker = (
  modules = [
    ${BUILT_MODULES_MARKER}
    ( name = "worker",
      esModule = embed "dist/cloister/index.js" ),
  ],
  compatibilityDate = "${compatibilityDate}",
  compatibilityFlags = [],
  durableObjectNamespaces = [],
  bindings = [
    ${BINDINGS_MARKER} ${GATEWAY_WORKER}
  ],
  globalOutbound = "",
);

const toolWorker :Workerd.Worker = (
  modules = [
    ( name = "worker",
      esModule = ${capnpString(TOOL_MODULE)} ),
  ],
  compatibilityDate = "${compatibilityDate}",
  bindings = [
    ${BINDINGS_MARKER} tool
  ],
  globalOutbound = "${NO_NETWORK_SERVICE}",
);
`;

// The host's Worker hands a request to the binding its path names, and
// answers one for "/" itself.
const EDGE_MODULE = `${OUTBOUND_PROBE}
export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    const name = pathname.slice(1);
    if (name === "") return ${asks("edge")};
    if (!(name in env)) return new Response("no binding " + name, { status: 404 });
    return env[name].fetch(request);
  },
};
`;

// Inv 13 has every external bundle say how the host runtime runs it. Neither
// of these is a microVM guest here (they are placed in compose), and a
// bundle that is not names what ends that.
const NOT_A_GUEST = `executionMode = "process"
executionModeRationale = "A test's bundle, placed in compose. A host runs as a guest when the router does (ADR-0080)."`;

// `edge` runs workerd and the gateway's Worker. `tool` is a Worker inside it.
// `peer` is a container beside it. `edge`'s workerd writes a store, so `edge`
// declares the state it keeps (Inv 20, ADR-0078 §4).
const HOST_CLUSTER = `[metadata]
name = "graph-held-to-generate"
version = "0.1.0"

[[bundles]]
description = "the host: its image runs workerd"
hypervisorRationale = "test gateway"
kind = "external"
name = "edge"
tier = "hypervisor"
workerdServiceName = "${GATEWAY_WORKER}"

[bundles.external]
args = ${JSON.stringify(GATEWAY_ARGS)}
${NOT_A_GUEST}
image = "edge:test"
state = "edge-store"

[[bundles.external.env]]
name = "TOOL"
connection = "tool"

[[bundles.external.env]]
name = "PEER"
connection = "peer"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "edge"

[[bundles]]
description = "a Worker inside edge's workerd"
kind = "workerd"
name = "tool"
tier = "cluster"
workerdServiceName = "tool"

[bundles.workerd]
host = "edge"

[[bundles.ports]]
name = "fetch"
appProtocol = "art.http"
expose = "cluster"

[[bundles]]
description = "a container beside the host"
kind = "external"
name = "peer"
tier = "cluster"

[bundles.external]
${NOT_A_GUEST}
image = "peer:test"

[[bundles.ports]]
name = "http"
port = 9000
appProtocol = "art.http"
expose = "cluster"

[[connections]]
from = "edge"
name = "tool"
appProtocol = "art.http"
minStrength = "capability"

[[connections.targets]]
env = "compose"
bundle = "tool"
port = "fetch"

[[connections]]
from = "edge"
name = "peer"
appProtocol = "art.http"
minStrength = "capability"

[[connections.targets]]
env = "compose"
bundle = "peer"
port = "http"
`;

/** The path of every text in `value` that is exactly `text`. */
function pathsOf(value, text, path = "") {
  if (value === text) return [path];
  if (Array.isArray(value)) return value.flatMap((v, i) => pathsOf(v, text, `${path}[${i}]`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => pathsOf(v, text, path === "" ? k : `${path}.${k}`));
  return [];
}

/**
 * A cluster directory holding the host's declaration, the template, the code
 * a build of the template leaves in dist/ (the host's module and a wasm
 * module beside it, and code.capnp), a directory for the store, and what
 * `cloister cluster generate` writes there.
 */
async function hostSandbox() {
  const dir = sandbox("gateway-host-");
  writeFileSync(join(dir, "config.capnp"), HOST_TEMPLATE);
  writeFileSync(join(dir, "cluster.toml"), HOST_CLUSTER);
  writeCode(join(dir, "dist"), HOST_TEMPLATE, { worker: EDGE_MODULE, wasm: ["empty.wasm"] });
  mkdirSync(join(dir, "do"));
  await generateClusterArtifacts({ root: dir, template: join(dir, "config.capnp"), warn: () => {} });
  return dir;
}

test("the graph's edges of a host are what generate writes: a binding inside it, an address out of it", async () => {
  const dir = await hostSandbox();
  try {
    const cluster = await parseTomlToCluster(HOST_CLUSTER);
    const emitted = evalWorkerdConfig(join(dir, GATEWAY_CONFIG_FILE), REPO, [join(dir, "dist")]);
    const compose = parseYaml(readFileSync(join(dir, "cluster.compose.yaml"), "utf8"));
    const graph = clusterGraph(cluster, "compose");
    assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.strength, e.meetsMinimum]), [
      ["edge", "tool", "capability", true],
      ["edge", "peer", "capability", true],
    ]);
    const [inside, outside] = graph.edges;
    const at = (name) => emitted.services.findIndex((s) => s.name === name);
    const bindings = emitted.services[at(GATEWAY_WORKER)].worker.bindings;

    // Inside the host. The carrier: a service binding to the target's Worker,
    // on the source's Worker, under the name its env row gives.
    assert.equal(inside.carrier, 'inside "edge"\'s workerd (compose), a service binding to the Worker "tool"');
    const bound = bindings.findIndex((b) => b.name === "TOOL");
    assert.deepEqual(bindings[bound], { name: "TOOL", service: { name: "tool", props: { empty: null } } });
    // What holds it: that binding is the one place the config names the
    // Worker, beside the service that is it, and no socket serves it.
    assert.match(inside.why, /^the workerd config `cloister cluster generate` renders for "edge" from this declaration, which every placement of "edge" gives it to serve, names "tool"'s Worker only where a connection declared to it is bound, and no socket serves it /);
    assert.deepEqual(pathsOf(emitted, "tool").sort(), [`services[${at(GATEWAY_WORKER)}].worker.bindings[${bound}].service.name`, `services[${at("tool")}].name`].sort());
    assert.deepEqual(emitted.sockets.map((s) => s.service.name), [GATEWAY_WORKER]);
    // No placement carries it: it has no address in the config for one to
    // give, and compose writes it no container, network or flag.
    assert.equal(at("TOOL"), -1, "an edge inside a host has no external service");
    assert.deepEqual(Object.keys(compose.services).sort(), ["edge", "peer"]);
    assert.equal(JSON.stringify(compose).includes("TOOL"), false, "compose names the binding of an edge inside a host");

    // Out of the host. The config holds an unwired external service named
    // for the Worker and the row, and a binding of the row's name to it, and
    // compose gives workerd its address: the one the graph says carries the
    // edge, on a network of the two ends.
    assert.equal(outside.carrier, 'compose → compose, port "http", http://peer:9000');
    assert.deepEqual(emitted.services[at("cloister.PEER")], { name: "cloister.PEER", external: { address: "127.0.0.1:0", http: { style: "host" } } });
    assert.deepEqual(bindings.find((b) => b.name === "PEER"), { name: "PEER", service: { name: "cloister.PEER", props: { empty: null } } });
    assert.deepEqual(compose.services.edge.command, [...GATEWAY_ARGS, `--external-addr=cloister.PEER=${new URL("http://peer:9000").host}`]);
    assert.match(outside.why, /^only "edge" and "peer" are on network between\.edge\.peer, /);
    assert.deepEqual(compose.services.edge.networks, ["between.edge.peer", "published.edge"]);
    assert.deepEqual(compose.services.peer.networks, ["between.edge.peer"]);
    // compose gives the host the directory generate wrote, where its command reads it.
    assert.ok(compose.services.edge.volumes.includes(`./gateway:${GATEWAY_MOUNT}:ro`), JSON.stringify(compose.services.edge.volumes));

    // The template, as written, to compare the hosted Worker's module with.
    const declared = evalWorkerdConfig(join(dir, "config.capnp"), REPO);
    // The image's code is the host's own Worker's, and the hosted Worker's
    // module is as the template writes it. The no-network Worker it names
    // is there, once.
    assert.deepEqual(modulesOf(emitted, GATEWAY_WORKER).map((m) => m.name), ["worker", "empty.wasm"]);
    assert.deepEqual(modulesOf(emitted, "tool"), modulesOf(declared, "tool"));
    assert.deepEqual(emitted.services[at("tool")].worker.globalOutbound, NO_NETWORK.worker.globalOutbound);
    assert.deepEqual(emitted.services.filter((s) => s.name === NO_NETWORK_SERVICE), [NO_NETWORK]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one declaration of a host and a Worker inside it: the rail accepts it, and workerd runs what is written from it with that Worker held", { timeout: 120_000 }, async () => {
  const dir = await hostSandbox();
  const listener = await target();
  let workerd;
  try {
    // lint:bundle-isolation, on the declaration and on the config generate
    // rendered from it. It is run as `task lint` runs it, in a tree of its own.
    const clusterTs = join(dir, "src", "generated", "cluster.ts");
    mkdirSync(join(dir, "src", "generated"), { recursive: true });
    writeFileSync(clusterTs, renderClusterTs(await parseTomlToCluster(HOST_CLUSTER)));
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    const rail = spawnSync(process.execPath, [RAIL], {
      cwd: dir,
      env: { ...process.env, PWD: dir, CLUSTER_TS: clusterTs },
      encoding: "utf8",
    });
    assert.equal(rail.status, 0, `lint:bundle-isolation refused the declaration:\n${rail.stderr}`);
    // It read `tool` as a cluster-tier Worker, and the edge to it as one inside the host.
    assert.match(rail.stdout, /\n {2}1 cluster-tier Worker\(s\) held to the no-network Worker as their global outbound and to the fields Inv 1 reads, and 1 hypervisor-tier Worker\(s\) exempt\n/);
    // It held the host's store to the state the host declares.
    assert.match(rail.stdout, /\n {2}1 writable disk\(s\) in "edge"'s workerd, each at or beneath \/data, where "edge" is given the state it declares, "edge-store", for Inv 20 \(ADR-0078 §4\)\n/);
    // And its date as one that turns on only flags that have been read: the date this run's Workers are written on.
    assert.ok(
      rail.stdout.includes(`\n  1 compatibility date(s) of cluster-tier Worker(s), each turning on only flags that have been read, by what workerd ${WORKERD_VERSION} said when asked, for Inv 1\n`),
      rail.stdout,
    );
    // And the host's own Worker, whose host declares no way out, to the no-network Worker.
    assert.ok(
      rail.stdout.includes(
        `\n  1 hypervisor-tier Worker(s), each sending what it requests without a binding to the no-network Worker, no network service named ` +
        `anywhere in the config, as "edge" does not declare that it calls hosts outside the cluster, and "${IMPLICIT_SERVICE}" declared once, `,
      ),
      rail.stdout,
    );
    // And held the host's socket to its port, and its port to the socket.
    assert.match(rail.stdout, /\n {2}1 edge\(s\) inside "edge"'s workerd, 1 Worker\(s\) it runs for other bundles, each named in config\.capnp only as its service, 1 socket\(s\), each serving its own Worker at a port it declares, and 1 listener\(s\) it declares, each a socket gateway\/config\.capnp serves, for Inv 19/);

    // The config generate rendered, run as the host's args run it, with the
    // build's code on the import path. Three things are the run's and not
    // the image's: the socket is moved to a unix socket, so the run takes no
    // port; the store is a directory of the test's; and PEER is given an
    // address, as compose gives it one (the test above), here the listener's.
    const socket = join(dir, "edge.sock");
    const args = [
      ...GATEWAY_ARGS.map((arg) => (arg === GATEWAY_CONFIG ? join(dir, GATEWAY_CONFIG_FILE) : arg === `-I${GATEWAY_IMPORT_PATH}` ? `-I${join(dir, "dist")}` : arg)),
      `--socket-addr=http=unix:${socket}`,
      `--directory-path=do-storage=${join(dir, "do")}`,
      `--external-addr=cloister.PEER=127.0.0.1:${listener.port}`,
    ];
    workerd = await startWorkerd(args, [socket]);

    // The edge out of the host. The host's Worker reaches the peer at the
    // address its placement gave. This is also the control for what follows:
    // the listener is there, and this workerd can reach it.
    assert.deepEqual(await get(socket, "/PEER"), { status: 200, body: TARGET_BODY });

    // The edge inside it. The host's Worker reaches `tool` through the
    // binding written for the connection, and `tool` answers with what
    // became of each thing it asked of that same listener with no binding:
    // the no-network Worker answered them, and a TCP connect() failed.
    assert.deepEqual(await getJson(socket, `/TOOL?host=127.0.0.1&port=${listener.port}`), HELD);

    // Hosts outside the cluster, which this host does not declare that it
    // calls: its own Worker is answered as `tool` is.
    assert.deepEqual(await getJson(socket, `/?host=127.0.0.1&port=${listener.port}`), HELD);

    // Nothing either requested without a binding was dialled. The listener is
    // read once workerd has exited and every connection made to it has
    // closed: it saw the request through the binding, and no connection that
    // carried no request.
    await stopWorkerd(workerd);
    workerd = undefined;
    await listener.drained();
    assert.deepEqual(listener.arrived(), ["GET /PEER"]);
    assert.equal(listener.silent(), 0);
  } finally {
    if (workerd) await stopWorkerd(workerd);
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
