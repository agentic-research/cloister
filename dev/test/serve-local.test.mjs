// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task serve:local` runs the gateway on this host as its image runs it: the
// root's rendered gateway/config.capnp, with the code `task build:local`
// builds, the address of every external service the config names
// (ADR-0075 §14), and a directory of this host's for the store (ADR-0090 §2).
//
// The second half runs the real workerd binary on a config the real render
// writes from a fixture cluster.toml, with code.capnp as the real build writes
// it, against peers this test serves: on a unix socket and on a loopback port.
// It holds what every placement relies on. compose writes the same flags with
// its own addresses (cluster.compose.yaml), and this run gives them as
// dev/serve-local.mjs does, with the authority of each in workerd's
// environment (ADR-0075 §18). One test starts dev/serve-local.mjs itself, on
// this checkout's own cluster, and asks where it listens (ADR-0078 §5).
//
// The last test reads the vault's key there, with the vault's own code: a
// host that declares its key source as the literal env://NAME, and NAME as a
// secret, gives the vault the key the run's shell holds, and the render reads
// each key source as the vault does (ADR-0014; ADR-0090 §5, amended
// 2026-12-20).
//
// Run with:
//   node --test dev/test/serve-local.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { parse as parseToml } from "smol-toml";

import {
  BUILD_IMPORT_PATH,
  HAND_ADDRESSES,
  HOST_STORE,
  STORE_SERVICE,
  hostRunAddresses,
  hostRunAuthorities,
  hostRunSockets,
  hostStore,
  serveArgs,
  serveEnvironment,
  takeAddresses,
  workerdBinary,
} from "../serve-local.mjs";
import { endedWithin, stopGroup } from "../../cli/lib/child-processes.mjs";
import { readCompose } from "../../cli/lib/cluster/compose-file.mjs";
import { emitCompose } from "../../cli/lib/cluster/emit-compose.mjs";
import { GATEWAY_DECLARATION } from "../../cli/lib/cluster/emit-gateway.mjs";
import {
  CODE_IMPORT,
  GATEWAY_BINDINGS,
  GATEWAY_CONFIG_FILE,
  KEY_SOURCE_BINDING,
  WORKER_MODULE,
  codeCapnp,
  declaredServiceNames,
  gatewayServiceBindings,
  keySourceVariable,
  renderGatewayConfig,
} from "../../cli/lib/cluster/gateway-config.mjs";
import { GATEWAY_ARGS, GATEWAY_CONFIG, GATEWAY_IMPORT_PATH, GATEWAY_WORKER, gatewayHost } from "../../cli/lib/cluster/gateway-host.mjs";
import { GATEWAY_TEMPLATE, generateClusterArtifacts } from "../../cli/lib/cluster/generate.mjs";
import { gatewayValueRows } from "../../cli/lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { CERTIFICATE_VARIABLES } from "../../cli/lib/cluster/trusted-certificates.mjs";
import { UNWIRED_ADDRESS } from "../../cli/lib/cluster/workerd-bindings.mjs";
import { anotherAddress, freePort } from "../../cli/test/cluster/free-ports.mjs";
import { clusterCopy, servedEdit, staleDeclaration } from "../../cli/test/fixtures/cluster-copy.mjs";
import { bundleIn, editToml, named } from "../../cli/test/fixtures/parsed.mjs";
import { wholeAnswer } from "../../lint/lib/whole-answer.mjs";
import { evalGatewayConfig } from "../../lint/lib/workerd-config.mjs";
import { READ_DATE, get, sandbox, startWorkerd, stopWorkerd } from "../../lint/lib/workerd-run.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// ── The names ─────────────────────────────────────────────────────────────

/** The root's cluster.toml, parsed. */
const rootCluster = () => parseTomlToCluster(readFileSync(join(ROOT, "cluster.toml"), "utf8"));

test("a run on this host gives an address to every external service of the root's rendered config, and to no other", async () => {
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  const external = config.services.filter((s) => s.external).map((s) => s.name).sort();
  assert.ok(external.length > 0, "the rendered config has no external service, so nothing was compared");
  const addresses = hostRunAddresses(await rootCluster());
  assert.deepEqual(Object.keys(addresses).sort(), external);
  // Some come from cluster.toml, so the hand table is not the whole of it.
  assert.ok(Object.keys(addresses).length > Object.keys(HAND_ADDRESSES).length, "every address is a hand entry, so none was read from cluster.toml");
});

test("under `task dev` wrangler.toml gives the gateway each peer at the port a run on this host reaches it at", async () => {
  const addresses = hostRunAddresses(await rootCluster());
  const peers = declaredServiceNames(JSON.parse(readFileSync(join(ROOT, GATEWAY_DECLARATION), "utf8"))).filter(({ url }) => url !== "");
  assert.ok(peers.length > 0, "no backend names a URL var, so nothing was compared");
  const { vars } = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8"));
  for (const { name, url } of peers) {
    assert.equal(new URL(vars[url]).port, addresses[`${GATEWAY_WORKER}.${name}`].split(":").at(-1), url);
  }
});

test("a run on this host gives every TCP socket of the root's rendered config this host's loopback, at the port it has, and names no other (ADR-0078 §5)", async () => {
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  const sockets = hostRunSockets(await rootCluster());
  // The image's config listens at every address, as a container's network
  // reaches it there.
  const rendered = config.sockets.map((s) => [s.name, s.address]);
  assert.ok(rendered.length > 0, "the rendered config has no socket, so nothing was compared");
  assert.deepEqual(rendered, Object.entries(sockets).map(([name, address]) => [name, address.replace("127.0.0.1:", "*:")]));
  for (const address of Object.values(sockets)) assert.match(address, /^127\.0\.0\.1:\d+$/);
});

test("the store a run on this host moves is the rendered config's one writable disk", () => {
  // workerd refuses a --directory-path that names no disk service of its
  // config. A second writable disk would stay at its /data path on this
  // host, so it fails here until the run gives it a directory too.
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  assert.deepEqual(config.services.filter((s) => s.disk?.writable === true).map((s) => s.name), [STORE_SERVICE]);
});

test("the bindings a run on this host names an authority for are the service bindings of the gateway's Worker in the root's rendered config, and each external service it reaches is named (ADR-0075 §18)", async () => {
  const config = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT);
  const workers = config.services.filter((s) => s.name === GATEWAY_WORKER && s.worker);
  assert.equal(workers.length, 1, `the rendered config declares ${workers.length} Workers named "${GATEWAY_WORKER}"`);
  const rendered = (workers[0].worker.bindings ?? [])
    .filter((b) => b.service !== undefined)
    .map((b) => ({ name: b.name, service: typeof b.service === "string" ? b.service : b.service.name }));
  const byName = (rows) => [...rows].sort((a, b) => a.name.localeCompare(b.name));
  const cluster = await rootCluster();
  const read = gatewayServiceBindings(readFileSync(GATEWAY_TEMPLATE, "utf8"), cluster);
  assert.deepEqual(byName(read), byName(rendered));

  const external = new Set(config.services.filter((s) => s.external).map((s) => s.name));
  const reached = read.filter((b) => external.has(b.service));
  assert.ok(reached.some((b) => !b.service.startsWith(`${GATEWAY_WORKER}.`)), "no binding the template writes reaches an external service, so none was compared");
  const authorities = hostRunAuthorities(read, hostRunAddresses(cluster));
  assert.deepEqual(Object.keys(authorities).sort(), reached.map((b) => b.name).sort());
});

test("a run takes each address workerd would read from what follows --, the last for a service winning, and passes every other argument to workerd", () => {
  assert.deepEqual(
    takeAddresses(["--verbose", "--external-addr=A=127.0.0.1:1", "--external-addr", "B=unix:/run/b.sock", "-eC=h:3", "-e", "A=127.0.0.1:2", "--socket-addr=http=*:1"]),
    { moved: { A: "127.0.0.1:2", B: "unix:/run/b.sock", C: "h:3" }, rest: ["--verbose", "--socket-addr=http=*:1"] },
  );
  // workerd reads no address from these, so neither does the run: they go to
  // workerd, which refuses one or reads it as no address.
  for (const argv of [["--external-addr"], ["--external-addr=A"], ["--external-addr==127.0.0.1:1"], ["--", "--external-addr=A=127.0.0.1:1"]]) {
    assert.deepEqual(takeAddresses(argv), { moved: {}, rest: argv }, JSON.stringify(argv));
  }
});

test("the authority of each address a run gives is named for the binding that reaches its service, and a binding whose service it gives none is left out (ADR-0075 §18)", () => {
  const bindings = [
    { name: "TCP", service: "cloister.TCP" },
    { name: "SOCK", service: "cloister.SOCK" },
    { name: "IDLE", service: "cloister.IDLE" },
    { name: "KEK_HELPER", service: "KEK_HELPER" },
  ];
  assert.deepEqual(hostRunAuthorities(bindings, { "cloister.TCP": "127.0.0.1:9000", "cloister.SOCK": "unix:/run/p.sock", KEK_HELPER: "LocalHost:80", OTHER: "127.0.0.1:1" }), {
    TCP: "127.0.0.1:9000",
    SOCK: "localhost",
    KEK_HELPER: "localhost",
  });
  assert.throws(() => hostRunAuthorities(bindings, { "cloister.TCP": "127.0.0.1:9000/mcp" }), /is not a host and a port, or a unix socket/);
});

test("the gateway's port listens on this host's loopback where cluster.toml numbers it, a port on a unix socket is left where the config writes it, and a cluster with no gateway has none", async () => {
  const toml = clusterToml([peer("tcp-peer", "TCP")]);
  assert.deepEqual(hostRunSockets(await parseTomlToCluster(toml)), { http: "127.0.0.1:8787" });
  const moved = toml.replace("port = 8787\n", "port = 9200\n").replace('expose = "edge"\n', () => `expose = "edge"\n${ON_A_SOCKET}`);
  assert.deepEqual(hostRunSockets(await parseTomlToCluster(moved)), { http: "127.0.0.1:9200" });
  assert.deepEqual(hostRunSockets({ bundles: [] }), {});
});

test("no address given is the one the image leaves unwired", async () => {
  for (const [service, address] of Object.entries(hostRunAddresses(await rootCluster()))) {
    assert.notEqual(address, UNWIRED_ADDRESS, `${service} would still fail at its first dial`);
  }
});

test("the store is CLOISTER_DO_PATH, else /data/do, and a path that is not absolute is refused", () => {
  assert.equal(hostStore({}), HOST_STORE);
  // As `task do:harden` reads it: empty is unset.
  assert.equal(hostStore({ CLOISTER_DO_PATH: "" }), HOST_STORE);
  assert.equal(hostStore({ CLOISTER_DO_PATH: "/var/lib/cloister/do" }), "/var/lib/cloister/do");
  assert.throws(() => hostStore({ CLOISTER_DO_PATH: "relative/do" }), /^Error: CLOISTER_DO_PATH must be an absolute path, and is "relative\/do"/);
});

test("workerd's arguments: the image's command with this run's config and import path, then the store, a flag per service and per socket, then what follows --", () => {
  assert.deepEqual(
    serveArgs({ config: "c.capnp", importPath: "out", store: "/s", addresses: { A: "127.0.0.1:1", B: "unix:/run/b.sock" }, sockets: { mcp: "127.0.0.1:2", http: "127.0.0.1:3" }, extra: ["--socket-addr=mcp=*:2"] }),
    [
      "serve",
      "--experimental",
      "-Iout",
      "c.capnp",
      "--directory-path=do-storage=/s",
      "--external-addr=A=127.0.0.1:1",
      "--external-addr=B=unix:/run/b.sock",
      "--socket-addr=mcp=127.0.0.1:2",
      "--socket-addr=http=127.0.0.1:3",
      "--socket-addr=mcp=*:2",
    ],
  );
  // Given the config and import path the image's command names, and nothing
  // a placement gives, they are the image's command: a flag the image's
  // command gains is one this run must give too.
  assert.deepEqual(serveArgs({ config: GATEWAY_CONFIG, importPath: GATEWAY_IMPORT_PATH, store: null, addresses: {}, sockets: {} }), GATEWAY_ARGS);
  assert.deepEqual(serveArgs().slice(0, 5), ["serve", "--experimental", `-I${BUILD_IMPORT_PATH}`, GATEWAY_CONFIG_FILE, `--directory-path=${STORE_SERVICE}=${HOST_STORE}`]);
});

// ── workerd, on a rendered config, given the addresses ────────────────────

// The gateway's Worker answers GET /<NAME> with what the peer bound as NAME
// answers, or with what the dial threw, and GET /<NAME>?object with what one
// of the Durable Objects bound as NAME answers once it has written to its
// storage. It addresses a request through a binding as the gateway does
// (`addressed`, src/core-env.ts): to the authority its environment names for
// the binding, else localhost.
const WORKER = `export class Store {
  constructor(state) {
    this.state = state;
  }
  async fetch() {
    await this.state.storage.put("written", true);
    return new Response("stored");
  }
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    const name = pathname.slice(1);
    if (search === "?object") return env[name].get(env[name].idFromName("one")).fetch(request);
    try {
      const authority = JSON.parse(env.CLOISTER_AUTHORITIES)[name] ?? "localhost";
      const res = await env[name].fetch("http://" + authority + "/");
      return new Response(await res.text(), { status: res.status });
    } catch (e) {
      return new Response("threw: " + e.message, { status: 502 });
    }
  },
};
`;

/** A template the render accepts: the gateway's Worker, marked as the build's, with a Durable Object kept in do-storage. */
const TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "cloister", worker = .gatewayWorker ),
    # @cloister:connection-services
    ( name = "${STORE_SERVICE}", disk = ( path = "/data", writable = true ) ),
  ],
  sockets = [],
);

const gatewayWorker :Workerd.Worker = (
  compatibilityDate = "${READ_DATE}",
  compatibilityFlags = [],
  modules = [
    # @cloister:built-modules
    ( name = "worker", esModule = embed "dist/index.js" ),
  ],
  bindings = [
    ( name = "STORE", durableObjectNamespace = "Store" ),
    # @cloister:connection-bindings cloister
  ],
  durableObjectNamespaces = [ ( className = "Store", uniqueKey = "serve-local-test-store" ) ],
  durableObjectStorage = ( localDisk = "${STORE_SERVICE}" ),
  globalOutbound = "",
);
`;

/** A peer bundle with one HTTP port, and the gateway's connection to it, read as `row`. */
function peer(name, row) {
  return {
    bundle: `[[bundles]]
description = "${name}"
kind = "external"
name = "${name}"
tier = "cluster"

[bundles.external]
image = "${name}:test"

[[bundles.ports]]
name = "http"
port = 9000
appProtocol = "art.http"
expose = "cluster"
`,
    row: `[[bundles.external.env]]
name = "${row}"
connection = "${name}"
`,
    connection: `[[connections]]
from = "gateway"
name = "${name}"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "${name}"
port = "http"
`,
  };
}

function clusterToml(peers) {
  return `[metadata]
name = "serve-local-test"
version = "0.1.0"

[[bundles]]
description = "gateway"
hypervisorRationale = "test gateway"
kind = "external"
name = "gateway"
tier = "hypervisor"
workerdServiceName = "cloister"

[bundles.external]
args = ${JSON.stringify(GATEWAY_ARGS)}
image = "cloister:test"
state = "gateway-store"

${peers.map((p) => p.row).join("\n")}
[[bundles.ports]]
name = "http"
port = 8787
appProtocol = "art.http"
expose = "edge"

${peers.map((p) => p.bundle).join("\n")}
${peers.map((p) => p.connection).join("\n")}
`;
}

/** A second port of the fixture's gateway, served on a unix socket. */
const ON_A_SOCKET = `
[[bundles.ports]]
name = "ready"
socket = "/run/gateway/ready.sock"
appProtocol = "art.http"
expose = "cluster"
`;

test("a peer that is a bundle reached at a TCP port is reached where cluster.toml gives the port on this host, a socket's peer is the hand table's, and a hand entry cluster.toml gives is refused", async () => {
  const onSocket = peer("sock-peer", "SOCK");
  onSocket.bundle = onSocket.bundle.replace("port = 9000\n", 'socket = "/run/test/peer.sock"\n');
  const addresses = hostRunAddresses(await parseTomlToCluster(clusterToml([peer("tcp-peer", "TCP"), onSocket])));
  assert.equal(addresses["cloister.TCP"], "127.0.0.1:9000");
  assert.equal(Object.hasOwn(addresses, "cloister.SOCK"), false, "a port served on a socket was given a TCP address on this host");
  for (const [service, address] of Object.entries(HAND_ADDRESSES)) assert.equal(addresses[service], address);

  // The port moved in cluster.toml moves this run's address with it.
  const moved = await parseTomlToCluster(clusterToml([peer("tcp-peer", "TCP")]).replace("port = 9000\n", "port = 9100\n"));
  assert.equal(hostRunAddresses(moved)["cloister.TCP"], "127.0.0.1:9100");

  // A hand entry for a service cluster.toml gives would repeat it.
  const service = Object.keys(HAND_ADDRESSES).find((name) => name.startsWith("cloister."));
  const repeated = await parseTomlToCluster(clusterToml([peer("tcp-peer", service.slice("cloister.".length))]));
  assert.throws(() => hostRunAddresses(repeated), { message: `HAND_ADDRESSES gives ${service}, which cluster.toml gives this host as 127.0.0.1:9000: remove it there` });
});

/**
 * The fixture's cluster with `rows` as the gateway's env rows, and what its
 * compose placement calls a secret, by the row that reads it.
 */
function withValues(rows, placed = []) {
  const placement = placed.length === 0
    ? ""
    : `\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"\n${placed.map(([variable, secret]) => `\n[[bundles.placements.secrets]]\nvariable = "${variable}"\nsecret = "${secret}"\n`).join("")}`;
  return parseTomlToCluster(
    clusterToml([])
      .replace('state = "gateway-store"\n', () => `state = "gateway-store"\n${rows.map(([name, value]) => `\n[[bundles.external.env]]\nname = "${name}"\n${value}\n`).join("")}`)
      .replace('expose = "edge"\n', () => `expose = "edge"\n${placement}`),
  );
}

/** What compose gives the gateway's host for each of its value rows, run in `env`, by the row's name. */
function composeValues(cluster, env) {
  const environment = readCompose(emitCompose(cluster, new Map(), { warn: () => {} }), { env }).services.gateway.environment;
  const names = new Set(gatewayValueRows(gatewayHost(cluster)).map((row) => row.name));
  return Object.fromEntries(environment.map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]).filter(([name]) => names.has(name)));
}

test("workerd's environment is what a placement writes for the gateway's host: each literal it declares, each secret from the variable compose reads it from, and the authorities, and no variable of the shell's that workerd reads for itself (ADR-0090 §5, ADR-0074 §4)", async () => {
  const cluster = await withValues(
    [
      ["LEVEL", 'value = "debug"'],
      ["ORIGIN", 'value = "http://localhost:${CLOISTER_PORT_http}"'],
      ["EMPTY", 'value = ""'],
      ["KEY", 'secret = "GATEWAY_KEY"'],
      ["PLACED", 'secret = "placed-key"'],
      ["AGAIN", 'secret = "GATEWAY_KEY"'],
    ],
    [["PLACED", "PLACED_VARIABLE"]],
  );
  // workerd reads variables of its own, which no placement sets: this one
  // turns every autogate on for every Worker in the process (ADR-0013).
  const shell = {
    LEVEL: "from the shell",
    EMPTY: "from the shell",
    KEY: "the row's name",
    PLACED: "the row's name",
    AGAIN: "the row's name",
    GATEWAY_KEY: "k$1",
    PLACED_VARIABLE: "the placed variable",
    "placed-key": "the secret's own name",
    WORKERD_ALL_AUTOGATES: "",
    PATH: "/usr/bin",
    [GATEWAY_BINDINGS.authorities]: "from the shell",
    [GATEWAY_BINDINGS.names]: "from.the.shell",
  };
  // This host's network gives the gateway no name (ADR-0075 §18).
  const unnamed = { [GATEWAY_BINDINGS.names]: "" };
  const before = { ...shell };
  // A literal is the declared one, the empty text included, as compose
  // writes it. A secret is the value of the variable the compose env calls it
  // by: the secret's name, or the one its compose placement gives, and never
  // the row's name. Two rows that read one secret read one variable.
  const declared = { LEVEL: "debug", ORIGIN: "http://localhost:8787", EMPTY: "", KEY: "k$1", PLACED: "the placed variable", AGAIN: "k$1" };
  assert.deepEqual(serveEnvironment(cluster, shell), { ...declared, ...unnamed, [GATEWAY_BINDINGS.authorities]: "{}" });
  assert.deepEqual(shell, before, "the shell's environment was changed");
  // Compose, run in the same shell, gives the gateway's host the same values.
  assert.deepEqual(composeValues(cluster, shell), declared);
  // The authorities are the run's, as a placement sets them (ADR-0075 §18).
  const only = { GATEWAY_KEY: "k", PLACED_VARIABLE: "p" };
  assert.deepEqual(serveEnvironment(cluster, only, { TCP: "127.0.0.1:9000" }), { LEVEL: "debug", ORIGIN: "http://localhost:8787", EMPTY: "", KEY: "k", PLACED: "p", AGAIN: "k", ...unnamed, [GATEWAY_BINDINGS.authorities]: '{"TCP":"127.0.0.1:9000"}' });
  // A cluster with no gateway's host declares no value.
  assert.deepEqual(serveEnvironment({ bundles: [] }, shell), { ...unnamed, [GATEWAY_BINDINGS.authorities]: "{}" });
});

test("a run on this host hands workerd where the host keeps the certificates it trusts: the shell's SSL_CERT_FILE and SSL_CERT_DIR, each as it is, and neither when it is unset or empty (ADR-0013, amended 2026-12-20)", async () => {
  const { file: fileVariable, directory: directoryVariable } = CERTIFICATE_VARIABLES;
  assert.deepEqual([fileVariable, directoryVariable], ["SSL_CERT_FILE", "SSL_CERT_DIR"]);
  const cluster = await withValues([["LEVEL", 'value = "debug"']]);
  const placed = { LEVEL: "debug", [GATEWAY_BINDINGS.authorities]: "{}", [GATEWAY_BINDINGS.names]: "" };
  const environment = (shell) => serveEnvironment(cluster, shell);
  assert.deepEqual(environment({}), placed);
  assert.deepEqual(environment({ [fileVariable]: "/elsewhere/certificates.pem" }), { ...placed, [fileVariable]: "/elsewhere/certificates.pem" });
  assert.deepEqual(environment({ [directoryVariable]: "/elsewhere/certificates" }), { ...placed, [directoryVariable]: "/elsewhere/certificates" });
  const both = { [fileVariable]: "bundle.pem", [directoryVariable]: "/a:/b" };
  assert.deepEqual(environment({ ...both, PATH: "/usr/bin", WORKERD_ALL_AUTOGATES: "" }), { ...placed, ...both }, "each is passed as the shell holds it, and no other variable with them");
  // An empty one names no file and no directory, so workerd looks where
  // systems keep them.
  assert.deepEqual(environment({ [fileVariable]: "", [directoryVariable]: "" }), placed);
  // A cluster with no gateway's host is handed them too: they are the host's.
  assert.deepEqual(serveEnvironment({ bundles: [] }, both), { ...both, [GATEWAY_BINDINGS.authorities]: "{}", [GATEWAY_BINDINGS.names]: "" });
});

test("a run on this host stops while a secret's variable is unset or empty, as compose does, and names each one (ADR-0074 §4)", async () => {
  const cluster = await withValues(
    [
      ["KEY", 'secret = "GATEWAY_KEY"'],
      ["PLACED", 'secret = "placed-key"\nsecretKey = "3"'],
      ["AGAIN", 'secret = "GATEWAY_KEY"'],
    ],
    [["PLACED", "PLACED_VARIABLE"]],
  );
  const why = "unset or empty. A secret is read from the variable compose reads it from, and compose refuses to start without it too (ADR-0074 §4):";
  const key = '  GATEWAY_KEY: secret "GATEWAY_KEY", read as env KEY of "gateway", env AGAIN of "gateway"';
  const placed = '  PLACED_VARIABLE: secret "placed-key" at key "3", read as env PLACED of "gateway"';
  // The row's own name holds a value in each shell, and is not read.
  const rowNames = { KEY: "the row's name", PLACED: "the row's name", AGAIN: "the row's name" };
  for (const [shell, message, composeNames] of [
    [{ ...rowNames, PLACED_VARIABLE: "p" }, `a secret the gateway's host reads has no value in this shell: its variable is ${why}\n${key}`, "GATEWAY_KEY"],
    [{ ...rowNames, GATEWAY_KEY: "k", PLACED_VARIABLE: "" }, `a secret the gateway's host reads has no value in this shell: its variable is ${why}\n${placed}`, "PLACED_VARIABLE"],
    [{ ...rowNames, GATEWAY_KEY: "" }, `2 secrets the gateway's host reads have no value in this shell: their variables are ${why}\n${key}\n${placed}`, "GATEWAY_KEY"],
  ]) {
    assert.throws(() => serveEnvironment(cluster, shell), { message });
    // Compose refuses the same shell, at the first variable it lacks.
    assert.throws(() => composeValues(cluster, shell), new RegExp(`^MissingVariable: required variable ${composeNames} is missing a value`));
  }
  // A secret no variable can be named for is refused as `cloister cluster
  // generate` refuses it, by the rule it reads (`secretVariables`).
  const unnamed = await withValues([["KEY", 'secret = "gateway-key"']]);
  assert.throws(
    () => serveEnvironment(unnamed, { KEY: "the row's name", "gateway-key": "the secret's own name" }),
    { message: 'bundle "gateway" env "KEY" reads secret "gateway-key", which compose takes from a variable of the environment it runs in, and "gateway-key" is not a variable\'s name (letters, digits and "_", not starting with a digit). If the variable has another name, a [[bundles.placements.secrets]] row on its compose placement for env "compose" names the variable' },
  );
  assert.throws(() => emitCompose(unnamed, new Map(), { warn: () => {} }), /^Error: emit-compose: bundle "gateway" env "KEY" reads secret "gateway-key"/);
});

/**
 * A directory as a run on this host has it, each file where a checkout keeps
 * it: the code the build writes, under dist/ (dist/cloister/code.capnp, beside
 * the Worker's module and a wasm module, the smallest valid one, which workerd
 * compiles); the config the render writes for `peers`, or for `cluster` when
 * it is given, under gateway/, beside the declaration it embeds; and the
 * store's directory. `template` and `worker` are the fixture's unless given.
 * Returns the paths serveArgs takes.
 */
async function hostRun(dir, peers, { template = TEMPLATE, worker = WORKER, cluster } = {}) {
  const code = join(dir, BUILD_IMPORT_PATH, ...CODE_IMPORT.split("/").filter((part) => part !== ""));
  mkdirSync(dirname(code), { recursive: true });
  writeFileSync(join(dirname(code), WORKER_MODULE.file), worker);
  writeFileSync(join(dirname(code), "empty.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  writeFileSync(code, codeCapnp(template, ["empty.wasm"]));
  const config = join(dir, GATEWAY_CONFIG_FILE);
  mkdirSync(dirname(config));
  // The declaration the config embeds is the empty one, which names no binding.
  writeFileSync(config, renderGatewayConfig(template, cluster ?? (await parseTomlToCluster(clusterToml(peers))), {}));
  writeFileSync(join(dirname(config), "gateway.json"), "{}\n");
  mkdirSync(join(dir, "do"));
  return { config, importPath: join(dir, BUILD_IMPORT_PATH), store: join(dir, "do") };
}

/** An HTTP server answering every request with `body` and the Host it was sent, listening on `at` (a path, or a port on loopback). */
async function serve(at, body) {
  const server = createServer((req, res) => res.end(`${body} to ${req.headers.host}`));
  await new Promise((done, fail) => {
    server.once("error", fail);
    if (typeof at === "string") server.listen({ path: at }, done);
    else server.listen(at, "127.0.0.1", done);
  });
  return server;
}

test("workerd, serving a rendered config as a run on this host does, reaches each peer at the address its flag gives and names its authority, no peer without one, and keeps its store where the run says", { timeout: 60_000 }, async () => {
  const binary = workerdBinary();
  const dir = sandbox("serve-local-");
  const servers = [];
  let workerd;
  try {
    const peers = [peer("sock-peer", "SOCK"), peer("tcp-peer", "TCP"), peer("idle-peer", "UNWIRED")];
    const run = await hostRun(dir, peers);
    const cluster = await parseTomlToCluster(clusterToml(peers));

    servers.push(await serve(join(dir, "peer.sock"), "over a unix socket"));
    const tcp = await serve(0, "over loopback");
    servers.push(tcp);
    const gateway = join(dir, "gateway.sock");

    // Each external service is named for the gateway's Worker and the
    // binding, and workerd reads the flag's service up to its first "=", so
    // the "." in the name is the binary's to accept (ADR-0075 §14). TCP is
    // moved by a flag after `--`, which the run takes, as
    // `task serve:local -- --external-addr=…` moves one peer for a run: the
    // authority the gateway names is read from the address it moves to.
    const { moved, rest } = takeAddresses([`--external-addr=cloister.TCP=127.0.0.1:${tcp.address().port}`, `--socket-addr=http=unix:${gateway}`]);
    const addresses = { "cloister.SOCK": `unix:${join(dir, "peer.sock")}`, "cloister.TCP": `unix:${join(dir, "nothing-here.sock")}`, ...moved };
    const authorities = hostRunAuthorities(gatewayServiceBindings(TEMPLATE, cluster), addresses);
    workerd = await startWorkerd(serveArgs({ ...run, addresses, extra: rest }), [gateway], { binary, env: serveEnvironment(cluster, {}, authorities) });

    // workerd sends the authority of the URL as Host (ADR-0075 §18): a
    // socket's is localhost, a port's the address the run gives.
    assert.deepEqual(await get(gateway, "/SOCK"), { status: 200, body: "over a unix socket to localhost" });
    assert.deepEqual(await get(gateway, "/TCP"), { status: 200, body: `over loopback to 127.0.0.1:${tcp.address().port}` });
    // No flag for UNWIRED: it is still at 127.0.0.1:0, and the dial fails.
    const unwired = await get(gateway, "/UNWIRED");
    assert.equal(unwired.status, 502, `UNWIRED answered: ${unwired.body}`);
    assert.match(unwired.body, /^threw: /);

    // The config keeps the store at /data. The run's flag moved it.
    assert.deepEqual(await get(gateway, "/STORE?object"), { status: 200, body: "stored" });
    assert.ok(readdirSync(run.store).length > 0, `nothing was written to ${run.store}`);
  } finally {
    if (workerd) await stopWorkerd(workerd);
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The text a GET of `path` at `host`:`port` answers, or the code its connection fails with. */
const askAt = (host, port, path = "/") => {
  const req = request({ host, port, path, agent: false, timeout: 5_000 });
  req.on("timeout", () => req.destroy(Object.assign(new Error("no answer in 5s"), { code: "NO_ANSWER" })));
  return wholeAnswer(req.end()).then(({ text }) => text, (e) => e.code ?? e.message);
};

/**
 * Start `task serve:local`'s program in `dir`, laid out as a checkout, with
 * `argv` as what follows the task's `--`, in a process group of its own, and
 * wait until it serves at `port` of this host's loopback. Throws with what it
 * wrote when it ends first, or serves nothing in 20 seconds. `said` answers
 * what has been read of its standard output, which is all of it once the
 * launcher emits "close".
 */
async function launched(dir, argv, port, env) {
  const launcher = spawn(process.execPath, [join(ROOT, "dev", "serve-local.mjs"), ...argv], { cwd: dir, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let wrote = "", said = "";
  for (const stream of [launcher.stdout, launcher.stderr]) stream.setEncoding("utf8").on("data", (text) => (wrote += text));
  launcher.stdout.on("data", (text) => (said += text));
  for (let waited = 0; (await askAt("127.0.0.1", port)) === "ECONNREFUSED"; waited += 50) {
    if (!(await endedWithin(launcher, 50)) && waited < 20_000) continue;
    await stopGroup(launcher);
    throw new Error(`the run served nothing at 127.0.0.1:${port}:\n${wrote}`);
  }
  return { launcher, said: () => said };
}

test("task serve:local serves this checkout's gateway on this host's loopback alone, each peer at the address its run gives, and keeps the store where CLOISTER_DO_PATH says; a --socket-addr after `--` moves it", { timeout: 90_000 }, async (t) => {
  const elsewhere = await anotherAddress();
  if (elsewhere === null) return t.skip("this host has one address, so nothing could show that another is not listened at");
  const dir = sandbox("serve-local-checkout-");
  const helper = await serve(0, "the helper");
  let launcher;
  try {
    // This checkout's own cluster, its gateway at a port nothing holds, and a
    // build whose Worker is the fixture's, with each class config.capnp's
    // Worker keeps Durable Objects of.
    const port = await freePort();
    const { name: gatewayName } = gatewayHost(await rootCluster());
    const toml = editToml(readFileSync(join(ROOT, "cluster.toml"), "utf8"), (doc) => {
      named(bundleIn(doc, gatewayName).ports, "mcp", "ports").port = port;
    });
    const { worker: gateway } = evalGatewayConfig(join(ROOT, GATEWAY_CONFIG_FILE), ROOT).services.find((s) => s.name === GATEWAY_WORKER);
    const worker = [WORKER, ...gateway.durableObjectNamespaces.map((n) => `export class ${n.className} extends Store {}`)].join("\n");
    const run = await hostRun(dir, [], { template: readFileSync(GATEWAY_TEMPLATE, "utf8"), worker });
    writeFileSync(join(dir, "cluster.toml"), toml);
    copyFileSync(join(ROOT, "cluster.lock.toml"), join(dir, "cluster.lock.toml"));
    await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });

    const at = `127.0.0.1:${helper.address().port}`;
    const reached = { ...hostRunAddresses(await parseTomlToCluster(toml)), KEK_HELPER: at };
    const answers = async (...argv) => {
      const started = await launched(dir, [`--external-addr=KEK_HELPER=${at}`, ...argv], port, { CLOISTER_DO_PATH: run.store });
      launcher = started.launcher;
      const closed = once(launcher, "close");
      const said = [await askAt("127.0.0.1", port, "/KEK_HELPER"), await askAt(elsewhere, port, "/BEAD_STORE?object")];
      // The run ends by the signal that asked it to, once workerd has ended.
      launcher.kill("SIGTERM");
      const ended = await once(launcher, "exit");
      if ((await askAt("127.0.0.1", port)) !== "ECONNREFUSED") {
        // workerd is still of the run's group, so the group's id is no other's.
        process.kill(-launcher.pid, "SIGKILL");
        assert.fail("workerd served on once its run had ended");
      }
      assert.deepEqual(ended, [null, "SIGTERM"]);
      launcher = undefined;
      await closed;
      assert.equal(started.said(), Object.entries(reached).map(([service, address]) => `serve:local: the gateway reaches ${service} at ${address}\n`).join(""));
      return said;
    };
    assert.deepEqual(await answers(), [`the helper to ${at}`, "ECONNREFUSED"], `the run listens at ${elsewhere} too, or its Worker reached no peer`);
    // workerd keeps each class's objects in a directory of the class's own.
    assert.deepEqual(readdirSync(run.store).sort(), gateway.durableObjectNamespaces.map((n) => n.uniqueKey).sort());
    // The last address workerd is given for a socket is the one it takes, so
    // what an operator asks for is what the run does.
    assert.deepEqual(await answers(`--socket-addr=mcp=0.0.0.0:${port}`), [`the helper to ${at}`, "stored"]);
  } finally {
    if (launcher) await stopGroup(launcher);
    helper.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task serve:local starts nothing where gateway/ is not what cluster.toml renders now, or the gateway's code is not built, and says each (ADR-0090 §4)", async (t) => {
  const { dir, edit } = await clusterCopy(t);
  const refused = () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, "dev", "serve-local.mjs")], { cwd: dir, env: { ...process.env, CLOISTER_DO_PATH: dir }, encoding: "utf8", timeout: 60_000 });
    return { status, stdout, stderr };
  };
  const unbuilt = "serve:local: dist/cloister/code.capnp not found: run `task build:local`, which builds the gateway's code\n";
  assert.deepEqual(refused(), { status: 1, stdout: "", stderr: unbuilt });
  edit(servedEdit);
  assert.deepEqual(refused(), { status: 1, stdout: "", stderr: `serve:local: ${staleDeclaration(realpathSync(dir))}\n${unbuilt}` });
});

test("a flag naming a service the rendered config does not define stops workerd before it serves, naming it", { timeout: 60_000 }, async () => {
  const binary = workerdBinary();
  const dir = sandbox("serve-local-unknown-");
  try {
    const run = await hostRun(dir, [peer("sock-peer", "SOCK")]);
    const gateway = join(dir, "gateway.sock");
    await assert.rejects(
      // The binding's name alone, as a flag written before the service was
      // named for its Worker would give it, is such a service.
      startWorkerd(serveArgs({ ...run, addresses: { "cloister.SOCK": "127.0.0.1:1", SOCK: "127.0.0.1:1" }, extra: [`--socket-addr=http=unix:${gateway}`] }), [gateway], { binary }),
      /workerd exited \(\{"code":1,"signal":null\}\) before it served:[\s\S]*did not define any external service named "SOCK"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── The vault's key (ADR-0014; ADR-0090 §5, amended 2026-12-20) ────────────

/** `TEMPLATE` with the gateway's Worker taking its key source from its host's environment, as config.capnp's does. */
const KEY_TEMPLATE = (() => {
  const store = '    ( name = "STORE", durableObjectNamespace = "Store" ),\n';
  assert.equal(TEMPLATE.split(store).length, 2, "the fixture's template binds STORE once");
  return TEMPLATE.replace(store, () => `${store}    ( name = "${KEY_SOURCE_BINDING}", fromEnvironment = "${KEY_SOURCE_BINDING}" ),\n`);
})();

/**
 * A Worker that reads the vault's key with the vault's own code, bundled from
 * this checkout: `kekSourceSpec` and `kekSourceEnv` (src/vault-store.ts), and
 * `buildKekSource` (vault/src/kek-source.ts). GET /key answers with the key,
 * or with what reading it threw. GET /spec?value=V answers with how the vault
 * reads a key source of value V: the variable it reads the key from, what it
 * refused, or what reading threw (a helper's scheme, with no helper bound).
 */
async function vaultKeyWorker() {
  const entry = `
import { kekSourceEnv, kekSourceSpec } from ${JSON.stringify(join(ROOT, "src", "vault-store.ts"))};
import { buildKekSource } from ${JSON.stringify(join(ROOT, "vault", "src", "kek-source.ts"))};

export class Store {
  async fetch() {
    return new Response("stored");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/key") {
      try {
        return new Response(await buildKekSource(kekSourceSpec(env), kekSourceEnv(env)).resolve());
      } catch (e) {
        return new Response("threw: " + e.message, { status: 500 });
      }
    }
    let named = null;
    let source;
    try {
      const spec = kekSourceSpec({ ${KEY_SOURCE_BINDING}: url.searchParams.get("value") });
      source = buildKekSource(spec, { text: (name) => ((named = name), "read"), helperUrl: (path) => "http://localhost" + path });
    } catch (e) {
      return Response.json({ refused: e.message });
    }
    try {
      await source.resolve();
    } catch (e) {
      return Response.json({ threw: e.message });
    }
    return Response.json({ named });
  },
};
`;
  const out = await build({
    stdin: { contents: entry, resolveDir: ROOT, loader: "js" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    external: ["cloudflare:*"],
    write: false,
    logLevel: "silent",
  });
  return out.outputFiles[0].text;
}

/**
 * Key sources the render and the vault each read: the vault's own name, one
 * each reads after trimming, names the vault refuses, one no env row can
 * have, and schemes that name no variable.
 */
const KEY_SOURCES = [
  "env://VAULT_KEK",
  "  env://VAULT_KEK\n",
  "\tenv://vault_kek ",
  "env://",
  "env://VAULT-KEK",
  "env://A B",
  "env://1KEK",
  "env:/VAULT_KEK",
  "ENV://VAULT_KEK",
  "keychain://cloister/kek",
  "https://helper/kek",
  "file:///etc/kek",
  "   ",
];

test("workerd, serving a config rendered for a host whose key source names a variable, gives the vault the key the run's shell holds, and the render reads each key source as the vault does", { timeout: 60_000 }, async () => {
  const binary = workerdBinary();
  const dir = sandbox("serve-local-key-");
  let workerd;
  try {
    const cluster = await withValues([[KEY_SOURCE_BINDING, 'value = " env://VAULT_KEK "'], ["VAULT_KEK", 'secret = "VAULT_KEK"']]);
    const run = await hostRun(dir, [], { template: KEY_TEMPLATE, worker: await vaultKeyWorker(), cluster });
    const gateway = join(dir, "gateway.sock");
    // The key is the value of the variable the secret is read from, here
    // the row's own name, as compose reads it from the same shell.
    const shell = { VAULT_KEK: "the key this shell holds" };
    assert.deepEqual(composeValues(cluster, shell), { [KEY_SOURCE_BINDING]: " env://VAULT_KEK ", VAULT_KEK: "the key this shell holds" });
    workerd = await startWorkerd(serveArgs({ ...run, addresses: {}, extra: [`--socket-addr=http=unix:${gateway}`] }), [gateway], { binary, env: serveEnvironment(cluster, shell) });
    assert.deepEqual(await get(gateway, "/key"), { status: 200, body: "the key this shell holds" });

    // The render binds the variable the vault would read, refuses a key
    // source the vault would refuse or that names a variable no row can be,
    // and binds none for any other.
    for (const value of KEY_SOURCES) {
      const answer = await get(gateway, `/spec?value=${encodeURIComponent(value)}`);
      assert.equal(answer.status, 200, answer.body);
      const vault = JSON.parse(answer.body);
      const host = gatewayHost(await withValues([[KEY_SOURCE_BINDING, `value = ${JSON.stringify(value)}`]]));
      let render;
      try {
        render = { named: keySourceVariable(host) };
      } catch (e) {
        render = { refused: e.message };
      }
      const label = `${JSON.stringify(value)}: the vault reads ${answer.body}, the render ${JSON.stringify(render)}`;
      if (typeof vault.named === "string") {
        // A name no env row can have is refused, never left unbound.
        assert.ok(render.named === vault.named || /no env row can be named/.test(render.refused ?? ""), label);
      } else if (/env:\/\/ var name/.test(vault.refused ?? "")) {
        assert.match(render.refused ?? "", /the vault refuses/, label);
      } else {
        assert.equal(render.named, null, label);
      }
    }
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
});
