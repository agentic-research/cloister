// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task serve:local` gives workerd the address of every external service the
// emitted config names, and workerd reaches each peer at the address its flag
// gives (ADR-0075 §14).
//
// The second half runs the real workerd binary on a config the real emitter
// writes from a fixture cluster.toml, against peers this test serves: on a
// unix socket and on a loopback port. It holds what both placements rely on.
// compose writes the same flags with its own addresses (cluster.compose.yaml),
// and this run gives them as dev/serve-local.mjs does.
//
// Run with:
//   node --test dev/test/serve-local.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { HOST_ADDRESSES, serveArgs, workerdBinary } from "../serve-local.mjs";
import { evalWorkerdConfig } from "../../lint/lib/workerd-config.mjs";
import { UNWIRED_ADDRESS } from "../../cli/lib/cluster/workerd-bindings.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EMITTER = join(ROOT, "gen/emit-workerd-config.mjs");
/** The newest compatibility date the workerd binary supports, as its package exports it. */
const { compatibilityDate } = createRequire(import.meta.url)("workerd");

/**
 * A directory for the run's sockets. /tmp, not os.tmpdir(): on macOS the
 * latter is deep enough to eat half of sun_path's 104 bytes. Its real path,
 * because /tmp is a symlink there (cli/lib/cluster/up.mjs, makeChannelDir).
 */
const sandbox = (prefix) => realpathSync(mkdtempSync(`/tmp/${prefix}`));

/**
 * What wrangler leaves in dist/ for the emitter to read: the Worker's module,
 * and a wasm module (the emitter refuses a dist/ with none). The wasm is the
 * smallest valid module, its magic number and version, which workerd compiles.
 */
function writeDist(dir, worker) {
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.js"), worker);
  writeFileSync(join(dir, "dist", "empty.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
}

/** Run the emitter in `dir`, as `task build:local` runs it in the repository. */
function emit(dir) {
  execFileSync(process.execPath, [EMITTER], {
    cwd: dir,
    env: { ...process.env, CLUSTER_TOML: join(dir, "cluster.toml"), CLOISTER_DO_PATH: join(dir, "do") },
    encoding: "utf8",
  });
  return join(dir, "dist", "config.capnp");
}

// ── The names ─────────────────────────────────────────────────────────────

test("a run on this host gives an address to every external service of the config build:local emits, and to no other", () => {
  const dir = sandbox("serve-local-names-");
  try {
    copyFileSync(join(ROOT, "config.capnp"), join(dir, "config.capnp"));
    copyFileSync(join(ROOT, "cluster.toml"), join(dir, "cluster.toml"));
    writeDist(dir, "export default {};\n");
    const config = evalWorkerdConfig(emit(dir), ROOT);
    const external = config.services.filter((s) => s.external).map((s) => s.name).sort();
    assert.ok(external.length > 0, "the emitted config has no external service, so nothing was compared");
    assert.deepEqual(Object.keys(HOST_ADDRESSES).sort(), external);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no address given is the one the image leaves unwired", () => {
  for (const [service, address] of Object.entries(HOST_ADDRESSES)) {
    assert.notEqual(address, UNWIRED_ADDRESS, `${service} would still fail at its first dial`);
  }
});

test("workerd's arguments: the config, then a flag per service, then what follows --", () => {
  assert.deepEqual(serveArgs("dist/config.capnp", { A: "127.0.0.1:1", B: "unix:/run/b.sock" }, ["--verbose"]), [
    "serve",
    "dist/config.capnp",
    "--experimental",
    "--external-addr=A=127.0.0.1:1",
    "--external-addr=B=unix:/run/b.sock",
    "--verbose",
  ]);
  assert.deepEqual(serveArgs().slice(0, 3), ["serve", "dist/config.capnp", "--experimental"]);
});

// ── workerd, on an emitted config, given the addresses ────────────────────

// The gateway's Worker answers GET /<NAME> with what the peer bound as NAME
// answers, or with what the dial threw.
const WORKER = `export default {
  async fetch(request, env) {
    const name = new URL(request.url).pathname.slice(1);
    try {
      const res = await env[name].fetch("http://peer.test/");
      return new Response(await res.text(), { status: res.status });
    } catch (e) {
      return new Response("threw: " + e.message, { status: 502 });
    }
  },
};
`;

function template() {
  return `using Workerd = import "/workerd/workerd.capnp";

const gatewayWorker :Workerd.Worker = (
  compatibilityDate = "${compatibilityDate}",
  modules = [
    ( name = "worker", esModule = embed "dist/index.js" ),
  ],
  bindings = [
    # @cloister:connection-bindings gateway-worker
  ],
);

const config :Workerd.Config = (
  services = [
    ( name = "gateway-worker", worker = .gatewayWorker ),
    # @cloister:connection-services
    ( name = "do-storage", disk = ( path = "/data/do", writable = true ) ),
  ],
  sockets = [
    ( name = "http", address = "127.0.0.1:0", http = (), service = "gateway-worker" ),
  ],
);
`;
}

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
workerdServiceName = "gateway-worker"

[bundles.external]
args = [ "serve" ]
image = "cloister:test"

${peers.map((p) => p.row).join("\n")}
${peers.map((p) => p.bundle).join("\n")}
${peers.map((p) => p.connection).join("\n")}
[storage]
doStoragePath = "/data/do"
`;
}

/** An HTTP server answering every request with `body`, listening on `at` (a path, or a port on loopback). */
async function serve(at, body) {
  const server = createServer((_req, res) => res.end(body));
  await new Promise((done, fail) => {
    server.once("error", fail);
    if (typeof at === "string") server.listen(at, done);
    else server.listen(at, "127.0.0.1", done);
  });
  return server;
}

/** GET `path` from the server on the unix socket `socketPath`. */
function get(socketPath, path) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode, body }));
    });
    req.on("error", fail);
    req.end();
  });
}

/** Start workerd; return it once it answers on `socketPath`, or throw with what it wrote. */
async function startWorkerd(binary, args, socketPath) {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  const deadline = Date.now() + 20_000;
  for (;;) {
    const state = await Promise.race([exited, new Promise((done) => setTimeout(() => done(null), 50))]);
    if (state) throw new Error(`workerd exited (${JSON.stringify(state)}) before it served:\n${output}`);
    if (existsSync(socketPath)) {
      try {
        await get(socketPath, "/");
        return { child, exited, output: () => output };
      } catch {
        // Bound, not yet accepting: try again until the deadline.
      }
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`workerd did not answer on ${socketPath} within 20s:\n${output}`);
    }
  }
}

test("workerd, serving the emitted config, reaches each peer at the address its flag gives, and no peer without one", { timeout: 60_000 }, async () => {
  const binary = workerdBinary();
  const dir = sandbox("serve-local-");
  const servers = [];
  let workerd;
  try {
    writeFileSync(join(dir, "config.capnp"), template());
    writeFileSync(join(dir, "cluster.toml"), clusterToml([peer("sock-peer", "SOCK"), peer("tcp-peer", "TCP"), peer("idle-peer", "UNWIRED")]));
    writeDist(dir, WORKER);
    mkdirSync(join(dir, "do"));
    const config = emit(dir);

    servers.push(await serve(join(dir, "peer.sock"), "over a unix socket"));
    const tcp = await serve(0, "over loopback");
    servers.push(tcp);
    const gateway = join(dir, "gateway.sock");

    // TCP is given twice: workerd takes the last, which is how
    // `task serve:local -- --external-addr=…` moves one peer for a run.
    const addresses = { SOCK: `unix:${join(dir, "peer.sock")}`, TCP: `unix:${join(dir, "nothing-here.sock")}` };
    const args = serveArgs(config, addresses, [`--external-addr=TCP=127.0.0.1:${tcp.address().port}`, `--socket-addr=http=unix:${gateway}`]);
    workerd = await startWorkerd(binary, args, gateway);

    assert.deepEqual(await get(gateway, "/SOCK"), { status: 200, body: "over a unix socket" });
    assert.deepEqual(await get(gateway, "/TCP"), { status: 200, body: "over loopback" }, "workerd did not take the last flag for TCP");
    // No flag for UNWIRED: it is still at 127.0.0.1:0, and the dial fails.
    const unwired = await get(gateway, "/UNWIRED");
    assert.equal(unwired.status, 502, `UNWIRED answered: ${unwired.body}`);
    assert.match(unwired.body, /^threw: /);
  } finally {
    if (workerd) {
      workerd.child.kill("SIGTERM");
      await workerd.exited;
    }
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a flag naming a service the config does not define stops workerd before it serves, naming it", { timeout: 60_000 }, async () => {
  const binary = workerdBinary();
  const dir = sandbox("serve-local-unknown-");
  try {
    writeFileSync(join(dir, "config.capnp"), template());
    writeFileSync(join(dir, "cluster.toml"), clusterToml([peer("sock-peer", "SOCK")]));
    writeDist(dir, WORKER);
    mkdirSync(join(dir, "do"));
    const config = emit(dir);
    const gateway = join(dir, "gateway.sock");
    await assert.rejects(
      startWorkerd(binary, serveArgs(config, { SOCK: "127.0.0.1:1", NOPE: "127.0.0.1:1" }, [`--socket-addr=http=unix:${gateway}`]), gateway),
      /workerd exited \(\{"code":1,"signal":null\}\) before it served:[\s\S]*did not define any external service named "NOPE"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
