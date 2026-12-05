// gen/test/emit-workerd-config.test.mjs
//
// Run with:  node --test gen/test/emit-workerd-config.test.mjs
//
// Covers the do-storage path substitution added by ADR-0023
// (cloister-addcdd). Synthesizes a stub config.capnp + dist/ in a
// tmpdir, runs the script with various CLOISTER_DO_PATH values,
// asserts the emitted dist/config.capnp carries the expected path.
//
// And the connection bindings (ADR-0075 §14): the script writes each of the
// gateway's connections, from cluster.toml, at config.capnp's markers. Run
// on this repository's own config.capnp, the emitted config evaluates to the
// config the rails read (withConnectionBindings), so the text the image ships
// and the model Inv 16 checks cannot disagree.
//
// And the graph (ADR-0089 §4): what `cloister cluster graph` says of a host's
// edges, inside it and out of it, is held to what this script and the compose
// emitter write for the same declaration.
//
// Lives in a node:test directory for the same reason as
// lint-bundle-isolation.test.mjs — vitest pool-workers can't spawn
// the script (no node:child_process), so we use the plain node test
// runner.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { emitCompose } from "../../cli/lib/cluster/emit-compose.mjs";
import { clusterGraph } from "../../cli/lib/cluster/graph.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { withConnectionBindings } from "../../cli/lib/cluster/workerd-bindings.mjs";
import { evalWorkerdConfig } from "../../lint/lib/workerd-config.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SCRIPT = join(HERE, "..", "emit-workerd-config.mjs");
const REPO = join(HERE, "..", "..");

// Minimal config.capnp template carrying every shape the script
// touches: a modules array (one entry, just to satisfy the locator
// + wasm check), a do-storage service with the disk path field.
const STUB_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

const cloisterWorker :Workerd.Worker = (
  modules = [
    ( name = "worker",
      esModule = embed "dist/index.js" ),
  ],
  bindings = [
    # @cloister:connection-bindings cloister-worker
  ],
);

const config :Workerd.Config = (
  services = [
    ( name = "cloister-worker",
      worker = cloisterWorker,
    ),
    # @cloister:connection-services
    ( name = "do-storage",
      disk = (
        path = "/data/do",
        writable = true,
      ),
    ),
  ],
);
`;

// The gateway (Worker "cloister-worker") reads one connection, as PEER.
const STUB_CLUSTER = `[metadata]
name = "emit-workerd-config-test"
version = "0.1.0"

[[bundles]]
description = "gateway"
hypervisorRationale = "test gateway"
kind = "external"
name = "gateway"
tier = "hypervisor"
workerdServiceName = "cloister-worker"

[bundles.external]
args = [ "serve" ]
image = "cloister:test"

[[bundles.external.env]]
name = "PEER"
connection = "peer"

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

[storage]
doStoragePath = "/data/do"
`;

function setupSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "emit-workerd-config-test-"));
  writeFileSync(join(dir, "config.capnp"), STUB_TEMPLATE);
  writeFileSync(join(dir, "cluster.toml"), STUB_CLUSTER);
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  // Bare-minimum bundle artifacts the script expects to find. The
  // .wasm file just needs to exist; the script doesn't inspect content.
  writeFileSync(join(distDir, "index.js"), "// stub bundle\n");
  writeFileSync(join(distDir, "stub.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  return { dir, distDir };
}

function runScript(cwd, env = {}) {
  return execFileSync(process.execPath, [SCRIPT], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("default DO_PATH stays /data/do (no env-var)", () => {
  const { dir } = setupSandbox();
  try {
    const out = runScript(dir);
    assert.match(out, /do-storage path = \/data\/do \(default\)/);
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    assert.match(emitted, /name = "do-storage",[\s\S]*?path = "\/data\/do"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLOISTER_DO_PATH overrides the do-storage path", () => {
  const { dir } = setupSandbox();
  const override = "/tmp/cloister-test-override/do";
  try {
    const out = runScript(dir, { CLOISTER_DO_PATH: override });
    assert.match(out, /do-storage path = \/tmp\/cloister-test-override\/do \(via CLOISTER_DO_PATH\)/);
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    assert.match(emitted, new RegExp(`name = "do-storage",[\\s\\S]*?path = "${override.replace(/\//g, "\\/")}"`));
    // Template's literal /data/do must NOT survive into the do-storage
    // service entry (it may still appear elsewhere, e.g. comments, but
    // not as the disk path).
    const doStorageIdx = emitted.indexOf('name = "do-storage"');
    const nextServiceIdx = emitted.indexOf("( name = ", doStorageIdx + 1);
    const doStorageBlock = emitted.slice(
      doStorageIdx,
      nextServiceIdx === -1 ? emitted.length : nextServiceIdx,
    );
    assert.doesNotMatch(doStorageBlock, /path = "\/data\/do"/, "literal /data/do leaked into the overridden do-storage block");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relative CLOISTER_DO_PATH is rejected with a clear error", () => {
  const { dir } = setupSandbox();
  try {
    assert.throws(
      () => runScript(dir, { CLOISTER_DO_PATH: "relative/do" }),
      (err) => {
        // Script writes the error to stderr and exits 1; execFileSync
        // surfaces both as the thrown error's .stderr buffer.
        const stderr = String(err.stderr ?? "");
        assert.match(stderr, /CLOISTER_DO_PATH must be an absolute path/);
        assert.match(stderr, /relative\/do/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing do-storage entry in template fails fast", () => {
  const { dir } = setupSandbox();
  // Strip the do-storage service from the template — script should die.
  const broken = STUB_TEMPLATE.replace(/\( name = "do-storage",[\s\S]*?\),\s*\n/, "");
  writeFileSync(join(dir, "config.capnp"), broken);
  try {
    assert.throws(
      () => runScript(dir),
      (err) => {
        const stderr = String(err.stderr ?? "");
        assert.match(stderr, /do-storage.*disk = \( path/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Per Copilot review on PR #7 (#3253591448): a DO_PATH containing `"`,
// `\`, or a control char would corrupt the emitted capnp string literal.
// The script must reject upfront with a clear error before writing anything.
test("CLOISTER_DO_PATH with capnp-string-breaking chars is rejected", () => {
  const { dir } = setupSandbox();
  try {
    for (const bad of ['/tmp/has"quote/do', "/tmp/has\\backslash/do", "/tmp/has\nnewline/do", "/tmp/has\ttab/do"]) {
      assert.throws(
        () => runScript(dir, { CLOISTER_DO_PATH: bad }),
        (err) => {
          const stderr = String(err.stderr ?? "");
          assert.match(stderr, /CLOISTER_DO_PATH contains a character that would corrupt/);
          return true;
        },
        `expected reject for ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Per Copilot review on PR #7 (#3253591471): the locator must bound to
// the do-storage disk block; a `path` token outside that block must
// not be matched. Synthesizes a decoy service WITH its own `disk.path`
// BEFORE the do-storage entry and asserts the locator picks the right
// one + leaves the decoy untouched.
test("path locator ignores `path` tokens outside do-storage's disk block", () => {
  const { dir } = setupSandbox();
  const withDecoy = STUB_TEMPLATE.replace(
    `( name = "do-storage",`,
    `( name = "decoy-storage",
      disk = (
        path = "/decoy/path",
        writable = true,
      ),
    ),
    ( name = "do-storage",`,
  );
  writeFileSync(join(dir, "config.capnp"), withDecoy);
  const override = "/tmp/correct/do";
  try {
    const out = runScript(dir, { CLOISTER_DO_PATH: override });
    assert.match(out, new RegExp(`do-storage path = ${override.replace(/\//g, "\\/")}`));
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    // Decoy's /decoy/path MUST survive untouched.
    assert.match(emitted, /name = "decoy-storage",[\s\S]*?path = "\/decoy\/path"/);
    // do-storage's path MUST be the override.
    assert.match(emitted, new RegExp(`name = "do-storage",[\\s\\S]*?path = "${override.replace(/\//g, "\\/")}"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Connection bindings (ADR-0075 §14) ──────────────────────────────────────

test("each connection is written at the markers: an unwired external service and a binding", () => {
  const { dir } = setupSandbox();
  try {
    runScript(dir);
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    assert.match(emitted, /# Generated from cluster\.toml \(ADR-0075 §14\): bundle "gateway", connection "peer"\.\n\s*\( name = "PEER", external = \( address = "127\.0\.0\.1:0", http = \(\) \) \),/);
    assert.match(emitted, /# Generated from cluster\.toml \(ADR-0075 §14\): connection "peer"\.\n\s*\( name = "PEER", service = "PEER" \),/);
    assert.doesNotMatch(emitted, /@cloister:connection-/, "a marker survived into the emitted config");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no cluster.toml: the script stops, naming what it reads it for", () => {
  const { dir } = setupSandbox();
  rmSync(join(dir, "cluster.toml"));
  try {
    assert.throws(
      () => runScript(dir),
      (err) => {
        assert.match(String(err.stderr ?? ""), /cluster\.toml not found; the gateway's connection bindings are written from it \(ADR-0075 §14\)/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused connection stops the script with the rule's message", () => {
  const { dir } = setupSandbox();
  // The port and the connection agree, so the parser accepts it; a Worker's
  // binding does not carry it.
  writeFileSync(join(dir, "cluster.toml"), STUB_CLUSTER.replaceAll('appProtocol = "art.http"', 'appProtocol = "art.grpc"'));
  try {
    assert.throws(
      () => runScript(dir),
      (err) => {
        assert.match(String(err.stderr ?? ""), /reads connection "peer" as "PEER", which speaks "art\.grpc"/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** `capnp eval` of `file`'s `config`, as the rails read it. */
const evalConfig = (file) => evalWorkerdConfig(file, REPO);

/** Services by name, each Worker's bindings by name, modules left out: what a binding check reads. */
function bindingView(config) {
  const out = {};
  for (const s of [...config.services].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!s.worker) {
      out[s.name] = s;
      continue;
    }
    const { modules: _modules, bindings = [], ...rest } = s.worker;
    const byName = [...bindings].sort((a, b) => a.name.localeCompare(b.name)).map((b) => [b.name, b]);
    out[s.name] = { ...s, worker: { ...rest, bindings: Object.fromEntries(byName) } };
  }
  return out;
}

for (const [label, clusterToml] of [
  ["this repository's cluster.toml", "cluster.toml"],
  ["multi-tenant-smoke's, whose connections are sockets", "recipes/multi-tenant-smoke/cluster.toml"],
]) {
  test(`the emitted config is the config the rails read, on ${label}`, async () => {
    const { dir } = setupSandbox();
    try {
      copyFileSync(join(REPO, "config.capnp"), join(dir, "config.capnp"));
      copyFileSync(join(REPO, clusterToml), join(dir, "cluster.toml"));
      runScript(dir);
      const cluster = await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8"));
      const emitted = evalConfig(join(dir, "dist", "config.capnp"));
      const model = withConnectionBindings(evalConfig(join(dir, "config.capnp")), cluster);
      // Every name the cluster binds is there, so the comparison is not empty.
      const worker = emitted.services.find((x) => x.name === "cloister");
      for (const row of cluster.bundles.find((b) => b.workerdServiceName === "cloister").kind.external.env) {
        assert.ok(worker.worker.bindings.some((b) => b.name === row.name), `no binding ${row.name} in the emitted config`);
      }
      assert.deepEqual(bindingView(emitted), bindingView(model));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ── The graph, held to the emitters, for a host (ADR-0089 §4, Rails) ────────
//
// `cloister cluster graph` reads cluster.toml alone. Of an edge inside a host
// it says: a service binding to the target's Worker, held because the config
// names that Worker nowhere else and no socket serves it. Of an edge that
// leaves the host it says where the edge is carried. Both are claims about
// what the emitters write. This declares a host that runs a Worker for
// another bundle and also reaches a container beside it, writes its config
// with this script and its compose file with the compose emitter, and
// requires each thing the graph says to be in them.
//
// A config that names the Worker by hand somewhere else is not this script's
// to refuse (it does not parse the text). lint:bundle-isolation Inv 19
// refuses it, on the config evaluated with these same bindings, and the last
// assertion here holds that model to the text for a Worker inside a host.

// The host's own Worker comes first: this script writes the built modules
// into the first `modules` list.
const HOST_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

const edgeWorker :Workerd.Worker = (
  modules = [
    ( name = "worker",
      esModule = embed "dist/index.js" ),
  ],
  compatibilityDate = "2026-01-01",
  bindings = [
    # @cloister:connection-bindings edge
  ],
);

const toolWorker :Workerd.Worker = (
  modules = [
    ( name = "worker",
      esModule = embed "dist/index.js" ),
  ],
  compatibilityDate = "2026-01-01",
  bindings = [
    # @cloister:connection-bindings tool
  ],
);

const config :Workerd.Config = (
  services = [
    ( name = "edge", worker = .edgeWorker ),
    ( name = "tool", worker = .toolWorker ),
    # @cloister:connection-services
    ( name = "do-storage",
      disk = (
        path = "/data/do",
        writable = true,
      ),
    ),
  ],
  sockets = [
    ( name = "http", address = "*:8080", http = (), service = "edge" ),
  ],
);
`;

const HOST_ARGS = ["serve", "/etc/workerd/config.capnp"];

// `edge` runs workerd and its own Worker. `tool` is a Worker inside it.
// `peer` is a container beside it.
const HOST_CLUSTER = `[metadata]
name = "graph-held-to-emitters"
version = "0.1.0"

[[bundles]]
description = "the host: its image runs workerd"
hypervisorRationale = "test gateway"
kind = "external"
name = "edge"
tier = "hypervisor"
workerdServiceName = "edge"

[bundles.external]
args = ${JSON.stringify(HOST_ARGS)}
image = "edge:test"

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

[storage]
doStoragePath = "/data/do"
`;

/** The path of every text in `value` that is exactly `text`. */
function pathsOf(value, text, path = "") {
  if (value === text) return [path];
  if (Array.isArray(value)) return value.flatMap((v, i) => pathsOf(v, text, `${path}[${i}]`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => pathsOf(v, text, path === "" ? k : `${path}.${k}`));
  return [];
}

test("the graph's edges of a host are what the emitters write: a binding inside it, an address out of it", async () => {
  const { dir } = setupSandbox();
  try {
    writeFileSync(join(dir, "config.capnp"), HOST_TEMPLATE);
    writeFileSync(join(dir, "cluster.toml"), HOST_CLUSTER);
    runScript(dir);
    const cluster = await parseTomlToCluster(HOST_CLUSTER);
    const emitted = evalConfig(join(dir, "dist", "config.capnp"));
    const compose = parseYaml(emitCompose(cluster, new Map(), { warn: () => {} }));
    const graph = clusterGraph(cluster, "compose");
    assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.strength, e.meetsMinimum]), [
      ["edge", "tool", "capability", true],
      ["edge", "peer", "capability", true],
    ]);
    const [inside, outside] = graph.edges;
    const at = (name) => emitted.services.findIndex((s) => s.name === name);
    const bindings = emitted.services[at("edge")].worker.bindings;

    // Inside the host. The carrier: a service binding to the target's Worker,
    // on the source's Worker, under the name its env row gives.
    assert.equal(inside.carrier, 'inside "edge"\'s workerd (compose), a service binding to the Worker "tool"');
    const bound = bindings.findIndex((b) => b.name === "TOOL");
    assert.deepEqual(bindings[bound], { name: "TOOL", service: { name: "tool", props: { empty: null } } });
    // What holds it: that binding is the one place the config names the
    // Worker, beside the service that is it, and no socket serves it.
    assert.match(inside.why, /^the workerd config written for "edge" from this declaration names "tool"'s Worker only where a connection declared to it is bound, and no socket serves it /);
    assert.deepEqual(pathsOf(emitted, "tool").sort(), [`services[${at("edge")}].worker.bindings[${bound}].service.name`, `services[${at("tool")}].name`].sort());
    assert.deepEqual(emitted.sockets.map((s) => s.service.name), ["edge"]);
    // No placement carries it: it has no address in the config for one to
    // give, and compose writes it no container, network or flag.
    assert.equal(at("TOOL"), -1, "an edge inside a host has no external service");
    assert.deepEqual(Object.keys(compose.services).sort(), ["edge", "peer"]);
    assert.equal(JSON.stringify(compose).includes("TOOL"), false, "compose names the binding of an edge inside a host");

    // Out of the host. The config holds an unwired external service of the
    // row's name and a binding to it, and compose gives workerd its address:
    // the one the graph says carries the edge, on a network of the two ends.
    assert.equal(outside.carrier, 'compose → compose, port "http", http://peer:9000');
    assert.deepEqual(emitted.services[at("PEER")], { name: "PEER", external: { address: "127.0.0.1:0", http: { style: "host" } } });
    assert.deepEqual(bindings.find((b) => b.name === "PEER"), { name: "PEER", service: { name: "PEER", props: { empty: null } } });
    assert.deepEqual(compose.services.edge.command, [...HOST_ARGS, `--external-addr=PEER=${new URL("http://peer:9000").host}`]);
    assert.match(outside.why, /^only "edge" and "peer" are on network edge-edge-peer, /);
    assert.deepEqual(compose.services.edge.networks, ["edge-edge-peer"]);
    assert.deepEqual(compose.services.peer.networks, ["edge-edge-peer"]);

    // The config the rails read is this text, for a Worker inside a host too.
    assert.deepEqual(bindingView(emitted), bindingView(withConnectionBindings(evalConfig(join(dir, "config.capnp")), cluster)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
