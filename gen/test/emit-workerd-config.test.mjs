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
// And the built modules (ADR-0017): the script writes the wrangler bundle into
// the `modules` list config.capnp marks, wherever that list is in the text,
// and writes the generated entries after it has. One of those is the
// no-network Worker (ADR-0013), which has a `modules` list of its own, and
// which must reach the emitted config as it was written.
//
// And the graph (ADR-0089 §4): what `cloister cluster graph` says of a host's
// edges, inside it and out of it, is held to what this script and the compose
// emitter write for the same declaration. The last test then has
// lint:bundle-isolation read that declaration, and runs the pinned workerd on
// the config this script writes from it.
//
// Lives in a node:test directory for the same reason as
// lint-bundle-isolation.test.mjs — vitest pool-workers can't spawn
// the script (no node:child_process), so we use the plain node test
// runner.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { emitCompose } from "../../cli/lib/cluster/emit-compose.mjs";
import { clusterGraph } from "../../cli/lib/cluster/graph.mjs";
import { parseTomlToCluster, renderClusterTs } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { withConnectionBindings } from "../../cli/lib/cluster/workerd-bindings.mjs";
import { NO_NETWORK_SERVICE, noNetworkServiceValue } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { evalWorkerdConfig, evalWorkerdValue } from "../../lint/lib/workerd-config.mjs";
import { HELD, OUTBOUND_PROBE, TARGET_BODY, WORKERD_VERSION, compatibilityDate, get, getJson, sandbox, startWorkerd, stopWorkerd, target } from "../../lint/lib/workerd-run.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SCRIPT = join(HERE, "..", "emit-workerd-config.mjs");
const REPO = join(HERE, "..", "..");
const RAIL = join(REPO, "lint", "bundle-isolation.mjs");
const TSX_LOADER = fileURLToPath(import.meta.resolve("tsx"));

// Minimal config.capnp template carrying every shape the script
// touches: a modules array, marked as the one the build writes (one
// entry, just to satisfy the wasm check), a do-storage service with
// the disk path field.
const STUB_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

const cloisterWorker :Workerd.Worker = (
  modules = [
    # @cloister:built-modules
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
        path = "/data",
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

test("with no CLOISTER_DO_PATH, the config's own do-storage path stands", () => {
  // The image keeps its store where config.capnp says, which is the
  // gateway's declared state (ADR-0078 §4); nothing in the script restates it.
  const { dir } = setupSandbox();
  try {
    const out = runScript(dir, { CLOISTER_DO_PATH: undefined });
    assert.match(out, /do-storage path = \/data \(config\.capnp's\)/);
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    assert.match(emitted, /name = "do-storage",[\s\S]*?path = "\/data"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a config whose do-storage path is not absolute is refused", () => {
  const { dir } = setupSandbox();
  try {
    writeFileSync(join(dir, "config.capnp"), STUB_TEMPLATE.replace('path = "/data"', 'path = "data"'));
    assert.throws(
      () => runScript(dir, { CLOISTER_DO_PATH: undefined }),
      (err) => {
        assert.match(String(err.stderr), /do-storage path "data" is not absolute/);
        return true;
      },
    );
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
    // Template's literal /data must NOT survive into the do-storage
    // service entry (it may still appear elsewhere, e.g. comments, but
    // not as the disk path).
    const doStorageIdx = emitted.indexOf('name = "do-storage"');
    const nextServiceIdx = emitted.indexOf("( name = ", doStorageIdx + 1);
    const doStorageBlock = emitted.slice(
      doStorageIdx,
      nextServiceIdx === -1 ? emitted.length : nextServiceIdx,
    );
    assert.doesNotMatch(doStorageBlock, /path = "\/data"/, "literal /data leaked into the overridden do-storage block");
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

// ── The built modules (ADR-0017) ────────────────────────────────────────────

/** `capnp eval` of `file`'s `config`, as the rails read it. */
const evalConfig = (file) => evalWorkerdConfig(file, REPO);

/**
 * The no-network Worker's entry as `capnp eval` prints it. It is what
 * lint:bundle-isolation gives the model, so the model here is the rail's.
 */
const NO_NETWORK = evalWorkerdValue(REPO, "Service", noNetworkServiceValue());

/** The modules of the Worker service `name` in an evaluated config. */
const modulesOf = (config, name) => config.services.find((s) => s.name === name).worker.modules;

// Another Worker is written before the one wrangler builds, and the text
// says `modules = [` in a comment and in a string before either. None of
// those is the list the build writes: the marked one is.
const OTHER_MODULE = "export default {};";
const TWO_WORKER_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

# A comment may say modules = [ and is no list.
const otherWorker :Workerd.Worker = (
  modules = [
    ( name = "other.js", esModule = ${JSON.stringify(OTHER_MODULE)} ),
  ],
  bindings = [
    ( name = "NOTE", text = "modules = [ is text here" ),
  ],
);

const cloisterWorker :Workerd.Worker = (
  modules = [
    # @cloister:built-modules
    ( name = "worker",
      esModule = embed "dist/index.js" ),
  ],
  bindings = [
    # @cloister:connection-bindings cloister-worker
  ],
);

const config :Workerd.Config = (
  services = [
    ( name = "other", worker = .otherWorker ),
    ( name = "cloister-worker", worker = .cloisterWorker ),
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

test("the built modules go into the list the template marks, wherever it is, and into no other", () => {
  const { dir } = setupSandbox();
  try {
    writeFileSync(join(dir, "config.capnp"), TWO_WORKER_TEMPLATE);
    runScript(dir);
    const emitted = evalConfig(join(dir, "dist", "config.capnp"));
    assert.deepEqual(modulesOf(emitted, "cloister-worker").map((m) => m.name), ["worker", "stub.wasm"]);
    assert.equal(modulesOf(emitted, "cloister-worker")[0].esModule, readFileSync(join(dir, "dist", "index.js"), "utf8"));
    assert.deepEqual(modulesOf(emitted, "other"), [{ name: "other.js", esModule: OTHER_MODULE }]);
    // The no-network Worker's list is written after the build's, so it is as
    // cli/lib/cluster/workerd-no-network.mjs wrote it, module and all.
    assert.deepEqual(emitted.services.filter((s) => s.name === NO_NETWORK_SERVICE), [NO_NETWORK]);
    assert.doesNotMatch(readFileSync(join(dir, "dist", "config.capnp"), "utf8"), /@cloister:/, "a marker survived into the emitted config");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a template that marks no modules list, two, or a line outside every one stops the script, naming it", () => {
  const MARK = "    # @cloister:built-modules\n";
  const unmarked = STUB_TEMPLATE.replace(MARK, "");
  assert.notEqual(unmarked, STUB_TEMPLATE);
  const cases = [
    ["none", unmarked, /config\.capnp has 0 "# @cloister:built-modules" line\(s\), and needs one, inside the `modules = \[ \.\.\. \]` list of the Worker wrangler builds/],
    ["two", TWO_WORKER_TEMPLATE.replace(`    ( name = "other.js"`, `${MARK}    ( name = "other.js"`), /config\.capnp has 2 "# @cloister:built-modules" line\(s\), and needs one/],
    ["one, in a bindings list", unmarked.replace("  bindings = [\n", `  bindings = [\n${MARK}`), /config\.capnp line 9: "# @cloister:built-modules" is inside no `modules = \[ \.\.\. \]` list/],
  ];
  for (const [label, template, message] of cases) {
    const { dir } = setupSandbox();
    try {
      writeFileSync(join(dir, "config.capnp"), template);
      assert.throws(
        () => runScript(dir),
        (err) => {
          assert.match(String(err.stderr ?? ""), message, label);
          return true;
        },
        label,
      );
      assert.equal(existsSync(join(dir, "dist", "config.capnp")), false, `${label}: a config was written all the same`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ── Connection bindings (ADR-0075 §14) ──────────────────────────────────────

test("each connection is written at the markers: an unwired external service and a binding", () => {
  const { dir } = setupSandbox();
  try {
    runScript(dir);
    const emitted = readFileSync(join(dir, "dist", "config.capnp"), "utf8");
    // The external service is named for the Worker and the binding.
    assert.match(emitted, /# Generated from cluster\.toml \(ADR-0075 §14\): bundle "gateway", connection "peer"\.\n\s*\( name = "cloister-worker\.PEER", external = \( address = "127\.0\.0\.1:0", http = \(\) \) \),/);
    assert.match(emitted, /# Generated from cluster\.toml \(ADR-0075 §14\): connection "peer"\.\n\s*\( name = "PEER", service = "cloister-worker\.PEER" \),/);
    assert.doesNotMatch(emitted, /@cloister:/, "a marker survived into the emitted config");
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

/** What the rails read: `file`'s config with what the emitter writes for `cluster` added. */
const railModel = (file, cluster) => withConnectionBindings(evalConfig(file), cluster, NO_NETWORK);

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
      const model = railModel(join(dir, "config.capnp"), cluster);
      // Every name the cluster binds is there, so the comparison is not empty.
      const worker = emitted.services.find((x) => x.name === "cloister");
      for (const row of cluster.bundles.find((b) => b.workerdServiceName === "cloister").kind.external.env) {
        assert.ok(worker.worker.bindings.some((b) => b.name === row.name), `no binding ${row.name} in the emitted config`);
      }
      assert.deepEqual(bindingView(emitted), bindingView(model));
      // That view leaves modules out, because the build writes the gateway's.
      // It writes no other Worker's. config.capnp declares its services
      // before its Worker, so the no-network Worker's list is the first in
      // the emitted text: it is there once, as the entry the rails are
      // given, and the gateway's list is the one that holds the build.
      assert.deepEqual(emitted.services.filter((s) => s.name === NO_NETWORK_SERVICE), [NO_NETWORK]);
      assert.deepEqual(worker.worker.modules.map((m) => m.name), ["worker", "stub.wasm"]);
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
// assertion of the first test holds that model to the text for a Worker
// inside a host.
//
// The second test is the same declaration, read by that rail and then run.
// The graph calls the edge inside the host a capability because the target's
// Worker is named only by the binding, and (ADR-0013) because a cluster-tier
// Worker has no way out of its own but the bindings a rail reads. The first
// half is text, held above. The second half is what workerd does, so the
// test runs it: the hosted Worker asks for a listener that is there, by
// `fetch()` and by `connect()`, and reaches nothing.

// `tool` is cluster-tier, so it names the no-network Worker as its global
// outbound and declares no service for it: this script writes that service.
// Its module is its own, written here; `edge`'s is the build's.
//
// The services come before the Workers, as in this repository's
// config.capnp. So in the emitted text the no-network Worker's `modules`
// list is the first, and `edge`'s, the marked one, is the second.
const HOST_TEMPLATE = `using Workerd = import "/workerd/workerd.capnp";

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

const edgeWorker :Workerd.Worker = (
  modules = [
    # @cloister:built-modules
    ( name = "worker",
      esModule = embed "dist/index.js" ),
  ],
  compatibilityDate = "${compatibilityDate}",
  bindings = [
    # @cloister:connection-bindings edge
  ],
);

const toolWorker :Workerd.Worker = (
  modules = [
    ( name = "worker",
      esModule = embed "dist/tool.js" ),
  ],
  compatibilityDate = "${compatibilityDate}",
  bindings = [
    # @cloister:connection-bindings tool
  ],
  globalOutbound = "${NO_NETWORK_SERVICE}",
);
`;

// The host's Worker hands a request to the binding its path names.
const EDGE_MODULE = `export default {
  async fetch(request, env) {
    const name = new URL(request.url).pathname.slice(1);
    if (!(name in env)) return new Response("no binding " + name, { status: 404 });
    return env[name].fetch(request);
  },
};
`;

// The hosted Worker answers with what became of each thing it asked of the
// host and port it is asked about, with no binding. What it asks for is
// under /tool there.
const TOOL_MODULE = `${OUTBOUND_PROBE}
export default {
  async fetch(request) {
    const { searchParams } = new URL(request.url);
    return Response.json(await probeOutbound(searchParams.get("host"), Number(searchParams.get("port")), "tool"));
  },
};
`;

const HOST_CONFIG = "/etc/workerd/config.capnp";
const HOST_ARGS = ["serve", HOST_CONFIG];
// Inv 13 has every external bundle say how the host runtime runs it. Neither
// of these is a microVM guest here (they are placed in compose), and a
// bundle that is not names what ends that.
const NOT_A_GUEST = `executionMode = "process"
executionModeRationale = "A test's bundle, placed in compose. A host runs as a guest when the router does (ADR-0080)."`;

// `edge` runs workerd and its own Worker. `tool` is a Worker inside it.
// `peer` is a container beside it. `edge`'s workerd writes a store, so
// `edge` declares the state it keeps (Inv 20, ADR-0078 §4).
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
 * A directory holding the host's declaration, its config as written, and what
 * a build leaves in dist/: the host's bundle, a wasm module beside it (the
 * smallest valid one, which workerd compiles), and the hosted Worker's module.
 */
function hostSandbox() {
  const dir = sandbox("emit-host-");
  writeFileSync(join(dir, "config.capnp"), HOST_TEMPLATE);
  writeFileSync(join(dir, "cluster.toml"), HOST_CLUSTER);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.js"), EDGE_MODULE);
  writeFileSync(join(dir, "dist", "empty.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  writeFileSync(join(dir, "dist", "tool.js"), TOOL_MODULE);
  mkdirSync(join(dir, "do"));
  return dir;
}

test("the graph's edges of a host are what the emitters write: a binding inside it, an address out of it", async () => {
  const dir = hostSandbox();
  try {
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

    // Out of the host. The config holds an unwired external service named
    // for the Worker and the row, and a binding of the row's name to it, and
    // compose gives workerd its address: the one the graph says carries the
    // edge, on a network of the two ends.
    assert.equal(outside.carrier, 'compose → compose, port "http", http://peer:9000');
    assert.deepEqual(emitted.services[at("edge.PEER")], { name: "edge.PEER", external: { address: "127.0.0.1:0", http: { style: "host" } } });
    assert.deepEqual(bindings.find((b) => b.name === "PEER"), { name: "PEER", service: { name: "edge.PEER", props: { empty: null } } });
    assert.deepEqual(compose.services.edge.command, [...HOST_ARGS, `--external-addr=edge.PEER=${new URL("http://peer:9000").host}`]);
    assert.match(outside.why, /^only "edge" and "peer" are on network edge-edge-peer, /);
    assert.deepEqual(compose.services.edge.networks, ["edge-edge-peer"]);
    assert.deepEqual(compose.services.peer.networks, ["edge-edge-peer"]);

    // The config the rails read is this text, for a Worker inside a host too.
    const declared = evalConfig(join(dir, "config.capnp"));
    assert.deepEqual(bindingView(emitted), bindingView(withConnectionBindings(declared, cluster, NO_NETWORK)));
    // The build wrote the host's own modules and left the hosted Worker's as
    // config.capnp has them. The no-network Worker it names is there, once.
    assert.deepEqual(modulesOf(emitted, "edge").map((m) => m.name), ["worker", "empty.wasm"]);
    assert.deepEqual(modulesOf(emitted, "tool"), modulesOf(declared, "tool"));
    assert.deepEqual(emitted.services[at("tool")].worker.globalOutbound, NO_NETWORK.worker.globalOutbound);
    assert.deepEqual(emitted.services.filter((s) => s.name === NO_NETWORK_SERVICE), [NO_NETWORK]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one declaration of a host and a Worker inside it: the rail accepts it, and workerd runs what is written from it with that Worker held", { timeout: 120_000 }, async () => {
  const dir = hostSandbox();
  const listener = await target();
  let workerd;
  try {
    // lint:bundle-isolation, on the declaration and on config.capnp as
    // written. It is run as `task lint` runs it, in a tree of its own.
    const clusterTs = join(dir, "src", "generated", "cluster.ts");
    mkdirSync(join(dir, "src", "generated"), { recursive: true });
    writeFileSync(clusterTs, renderClusterTs(await parseTomlToCluster(HOST_CLUSTER)));
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    const rail = spawnSync(process.execPath, ["--import", TSX_LOADER, RAIL], {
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
    // And held the host's socket to its port, and its port to the socket.
    assert.match(rail.stdout, /\n {2}1 edge\(s\) inside "edge"'s workerd, 1 Worker\(s\) it runs for other bundles, each named in config\.capnp only as its service, 1 socket\(s\), each serving its own Worker at a port it declares, and 1 listener\(s\) it declares, each a socket config\.capnp serves, for Inv 19/);

    // The config this script writes, run as the declaration's args run it.
    // Two things are the run's and not the image's: the socket is moved to a
    // unix socket, so the run takes no port, and PEER is given an address, as
    // compose gives it one (the test above), here the listener's.
    runScript(dir, { CLOISTER_DO_PATH: join(dir, "do") });
    const config = join(dir, "dist", "config.capnp");
    const socket = join(dir, "edge.sock");
    const args = [...HOST_ARGS.map((arg) => (arg === HOST_CONFIG ? config : arg)), `--socket-addr=http=unix:${socket}`, `--external-addr=edge.PEER=127.0.0.1:${listener.port}`];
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

    // Nothing of `tool`'s was dialled. The listener is read once workerd has
    // exited and every connection made to it has closed: it saw the host's
    // own Worker, and no connection that carried no request.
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
