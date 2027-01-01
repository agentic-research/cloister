// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's code, built and staged as the image carries it, and served
// with the image's command (ADR-0090 §1, §6).
//
// gen/emit-workerd-code.mjs is the build melange.yaml and `task build:local`
// run: wrangler bundles the workerd entry, and code.capnp is written beside
// what it wrote. This runs that build on this checkout, then the recipe's
// step that stages it, taken from the parsed recipe and run with the one
// melange variable it uses set to a directory here. Then it serves this
// checkout's gateway/ with the staged code, by the image's command
// (GATEWAY_ARGS, which apko.yaml's `cmd` is held to), and asks the gateway.
//
// The gateway's Worker refuses to start on a config that does not fit the
// code it runs: one rendered from another template, one no render wrote, and
// one that embeds a declaration the code's schema does not admit. Each is run
// here on the code the build wrote, to its exit. It refuses to start, too, when
// its host is not given the authority of each address it dials a binding at,
// which every placement sets (ADR-0075 §18). Given one, a request through the
// binding names it, and a peer reads its own name.
//
// And it reads what the gateway sends as it is on the wire, where workerd has
// the last word: a HEAD's answer goes without its content, and a tenant's
// gateway and the one in front of it answer a request for nothing with the
// same bytes (ADR-0002); a blob the registry reads in parts goes with its
// length, pushed by a client a lease admits, over two runs of the gateway
// (ADR-0003). And it has a client that signs no lease push an image through
// the harness shim, which signs for it (ADR-0040).
//
// And it runs two tenants, each a gateway of its own behind the one in front
// (ADR-0030): what each discloses, whom each admits, and what is left of each
// when one's process is killed while it writes. And it has a caller leave,
// and the gateway killed, while rosary holds its answer: the gateway puts on
// record what it was asked before it asks rosary, and what it was answered
// though its caller has gone (ADR-0012).
//
// And it asks this checkout's gateway what `task smoke:compose-serves` asks
// the one it starts from the images: what it answers a caller with no lease
// (dev/gateway-answers.mjs), and the tools it lists for one a lease admits,
// here from a stand-in for each MCP server its host dials.
//
// The image also carries what compose starts beside a program that serves on
// loopback alone: a relay (ADR-0091), which is started here as compose starts
// it.
//
// What it does not do: build the image. melange and apko are not part of the
// gate, so the step's shell runs here, not in melange's.
//
// Run with:
//   node --test gen/test/emit-workerd-code.test.mjs

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer as createSocketServer } from "node:net";
import { dirname, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import { CODE_IMPORT, GATEWAY_BINDINGS, WORKER_ENTRY, WORKER_MODULE, codeCapnp, renderGatewayConfig, templateCode, templateDigest } from "../../cli/lib/cluster/gateway-config.mjs";
import { readCompose } from "../../cli/lib/cluster/compose-file.mjs";
import { RELAY_CONFIG } from "../../cli/lib/cluster/compose-relay.mjs";
import { GATEWAY_ARGS, GATEWAY_CONFIG, GATEWAY_DIRECTORY, GATEWAY_FILES, GATEWAY_IMPORT_PATH, GATEWAY_MOUNT, GATEWAY_WORKER } from "../../cli/lib/cluster/gateway-host.mjs";
import { generateClusterArtifacts } from "../../cli/lib/cluster/generate.mjs";
import { resolveClusterInputs } from "../../cli/lib/cluster/resolve-inputs.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { authorityOf } from "../../cli/lib/cluster/worker-connections.mjs";
import { auditReceipts, publishedActor } from "../../cli/lib/harness/receipt-audit.mjs";
import { bundleIn, editToml } from "../../cli/test/fixtures/parsed.mjs";
import { answersWithNoLease } from "../../dev/gateway-answers.mjs";
import { codeBlocks } from "../../lint/lib/markdown.mjs";
import { BrokenAnswer, wholeAnswer } from "../../lint/lib/whole-answer.mjs";
import { evalGatewayConfig } from "../../lint/lib/workerd-config.mjs";
import { get, runToExit, sandbox, startWorkerd, stopWorkerd } from "../../lint/lib/workerd-run.mjs";
import { closed, listening as listeningOnLoopback } from "../../lint/test/fixtures/harness-shim.mjs";
import { pinOf, receiptKey } from "../../lint/test/fixtures/receipting-gateway.mjs";
import { SECRET_BINDINGS } from "../../src/core-env.ts";
import { createShimServer } from "../../src/harness-shim/index.ts";
import { openReceiptLog } from "../../src/harness-shim/receipt-log.ts";
import { fingerprintOf } from "../../src/routes/actor-fingerprint.ts";
import { decodeToolCall } from "../../src/wire/tool-call.ts";
import { encodeToolResult } from "../../src/wire/tool-result.ts";
import { testAuthority, windowAt } from "../../test/helpers/lease-cert.ts";
import { signedMcpRequest, signedRequest } from "../../test/helpers/signed-request.ts";
import { EPHEMERAL_PRIV_SEED_B64, EPHEMERAL_PUBKEY_B64 } from "../../test/wire/fixtures/cert-chain.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(REPO, "gen", "emit-workerd-code.mjs");
const TEMPLATE = readFileSync(join(REPO, "config.capnp"), "utf8");
// The declaration this checkout's gateway/ holds, which each run's directory
// carries (`cluster`) and a config rendered for it embeds.
const DECLARATION = JSON.parse(readFileSync(join(REPO, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8"));

/** The variable melange replaces with the directory a step installs into. */
const DESTDIR = "${{targets.destdir}}";

/** The directory of the image that holds its code: where `-I` and CODE_IMPORT find code.capnp. */
const CODE_DIRECTORY = posix.join(GATEWAY_IMPORT_PATH, posix.dirname(CODE_IMPORT));

const work = sandbox("gateway-code-");
after(() => rmSync(work, { recursive: true, force: true }));

/**
 * The build's environment: the test's, less any banner or metrics setting of
 * the shell's, so the build's own is what runs, and with a temp directory, a
 * home and a config directory of the build's alone. wrangler keeps its state
 * in the config directory (`WRANGLER_STATE`), or in the home's `.wrangler`
 * when there is one.
 */
const TEMP = join(work, "tmp");
const HOME = join(work, "home");
const CONFIG = join(work, "config");
const WRANGLER_STATE = join(CONFIG, ".wrangler");
for (const directory of [TEMP, HOME, CONFIG]) mkdirSync(directory);
const ENV = { ...process.env, TMPDIR: TEMP, HOME, XDG_CONFIG_HOME: CONFIG };
delete ENV.WRANGLER_HIDE_BANNER;
delete ENV.WRANGLER_SEND_METRICS;

/** Run the build from `cwd` into `dir`. */
const build = (dir, cwd = REPO) => spawnSync(process.execPath, [SCRIPT, dir], { cwd, encoding: "utf8", env: ENV });

/** What the build wrote, the first time it is asked for: the build takes a while, and every test below reads the one it wrote. */
let built;
function builtCode() {
  if (built) return built;
  const dir = join(work, "dist", "cloister");
  const ran = build(dir);
  assert.equal(ran.status, 0, `the build failed:\n${ran.stdout}${ran.stderr}`);
  return (built = { dir, ran });
}

/** The files of the image's code, staged by the recipe's step into `<root>`, the first time they are asked for. */
let staged;
function stagedCode() {
  if (staged) return staged;
  builtCode();
  const target = `${DESTDIR}${CODE_DIRECTORY}`;
  const steps = parseYaml(readFileSync(join(REPO, "melange.yaml"), "utf8")).pipeline.filter((step) => typeof step.runs === "string" && step.runs.includes(target));
  assert.equal(steps.length, 1, `${steps.length} steps of melange.yaml's pipeline write ${target}, where the image keeps its code. One does: the step that stages what the build wrote.`);
  const [step] = steps;
  const root = join(work, "root");
  const script = step.runs.replaceAll(DESTDIR, () => root);
  assert.ok(!script.includes("${{"), `the step "${step.name}" uses a melange variable other than ${DESTDIR}, so running it here would not be running it:\n${step.runs}`);
  // melange runs a step's `runs` with a shell that stops at the first
  // failure, from the workspace root: here, the directory the build wrote
  // dist/cloister in, with the one file of the checkout the step reads.
  copyFileSync(join(REPO, "relay.capnp"), join(work, "relay.capnp"));
  const ran = spawnSync("sh", ["-e", "-c", script], { cwd: work, encoding: "utf8" });
  assert.equal(ran.status, 0, `the step "${step.name}" failed:\n${ran.stdout}${ran.stderr}`);
  return (staged = { root, step });
}

/**
 * The image's command, run on this host: the import path under `root`, and
 * the config at `config`, for the two GATEWAY_ARGS name in the image. The
 * rest of the command is the image's own.
 */
function imageArgs(root, config) {
  const args = GATEWAY_ARGS.map((arg) => (arg === `-I${GATEWAY_IMPORT_PATH}` ? `-I${join(root, GATEWAY_IMPORT_PATH)}` : arg === GATEWAY_CONFIG ? config : arg));
  assert.equal(
    args.filter((arg, i) => arg !== GATEWAY_ARGS[i]).length,
    2,
    `GATEWAY_ARGS (${GATEWAY_ARGS.join(" ")}) no longer names the import path -I${GATEWAY_IMPORT_PATH} and the config ${GATEWAY_CONFIG}, so this would not run the image's command`,
  );
  return args;
}

/**
 * workerd's environment for a run here: `base`, with the authority of each
 * address the run gives a binding of the gateway's Worker, by the binding's
 * name, as every placement sets it where it starts the gateway's host
 * (ADR-0075 §18). A run that gives no binding an address gives `{}`.
 */
const hostEnvironment = (authorities = {}, base = process.env) => ({ ...base, [GATEWAY_BINDINGS.authorities]: JSON.stringify(authorities) });

/**
 * A cluster directory's gateway/ (this checkout's own, unless `from` names
 * another), given at GATEWAY_MOUNT under `dir` as every placement gives it,
 * and what a run of it on this host adds to the image's command: each socket
 * the config serves on a unix socket here, and its store in a directory here.
 */
function cluster(dir, from = REPO) {
  const mount = join(dir, GATEWAY_MOUNT);
  cpSync(join(from, GATEWAY_DIRECTORY), mount, { recursive: true });
  const config = join(mount, GATEWAY_FILES.config);
  const evaluated = evalGatewayConfig(config, REPO);
  const disks = evaluated.services.filter((s) => s.disk?.writable);
  assert.equal(disks.length, 1, `the gateway's config has ${disks.length} writable disks; the run here gives one a directory`);
  mkdirSync(join(dir, "store"));
  const sockets = evaluated.sockets.map((s) => ({ name: s.name, path: join(dir, `${s.name}.sock`) }));
  assert.ok(sockets.length > 0, "the gateway's config serves no socket");
  const flags = [`--directory-path=${disks[0].name}=${join(dir, "store")}`, ...sockets.map((s) => `--socket-addr=${s.name}=unix:${s.path}`)];
  return { mount, config, flags, sockets: sockets.map((s) => s.path) };
}

/**
 * Serve `run` (`cluster`) with the staged code, by the image's command. The
 * gateway dials each binding in `addresses` at the address there, given as a
 * placement gives it (`hostStart`, cli/lib/cluster/worker-connections.mjs): a
 * flag, and the authority a request through the binding names. workerd's
 * environment is `env`, and those authorities.
 */
function serve({ config, flags, sockets }, addresses = {}, env = process.env) {
  const dialled = Object.entries(addresses);
  return startWorkerd(
    [...imageArgs(stagedCode().root, config), ...flags, ...dialled.map(([name, address]) => `--external-addr=${GATEWAY_WORKER}.${name}=${address}`)],
    sockets,
    { path: "/health", env: hostEnvironment(Object.fromEntries(dialled.map(([name, address]) => [name, authorityOf(address)])), env) },
  );
}

/** Have `server` listen on the unix socket `path` until the test `t` ends. Its address, as workerd reads one. */
async function listening(t, server, path) {
  await new Promise((done, fail) => server.once("error", fail).listen({ path }, done));
  t.after(() => new Promise((closed) => server.close(closed)));
  return `unix:${path}`;
}

test("the build writes the Worker wrangler bundles and code.capnp beside it, which names each wasm module it wrote", { timeout: 180_000 }, () => {
  const { dir, ran } = builtCode();
  const files = readdirSync(dir);
  assert.ok(files.includes(WORKER_MODULE.file), `the build wrote no ${WORKER_MODULE.file}: ${files.join(", ")}`);
  const wasm = files.filter((f) => f.endsWith(".wasm")).sort();
  assert.ok(wasm.length > 0, `the build wrote no wasm module: ${files.join(", ")}`);
  assert.equal(readFileSync(join(dir, "code.capnp"), "utf8"), codeCapnp(TEMPLATE, wasm));
  assert.match(ran.stdout, /emit-workerd-code: wrote .*code\.capnp/);
});

test("the build carries the messages zod has in one language, the one the gateway answers in", { timeout: 180_000 }, () => {
  // A module of the Worker's that imports `{ z }` brings zod whole, in each of
  // its languages. One that imports it as a namespace brings what it uses.
  const { sources } = JSON.parse(readFileSync(join(builtCode().dir, `${WORKER_MODULE.file}.map`), "utf8"));
  const languages = sources.filter((source) => posix.dirname(source).endsWith("/zod/v4/locales"));
  assert.deepEqual(languages.map((source) => posix.basename(source)), ["en.js"]);
});

test("the build names the wrangler it runs, which prints no banner, asks the npm registry nothing, and sends no usage metrics", { timeout: 180_000 }, () => {
  const { ran } = builtCode();
  const { version } = createRequire(join(REPO, "package.json"))("wrangler/package.json");
  assert.ok(ran.stdout.includes(`emit-workerd-code: wrangler ${version} bundles src/index.ts\n`), ran.stdout);
  assert.doesNotMatch(ran.stdout, /\u26C5/, "wrangler printed its banner");
  // The banner's update check keeps what the registry answered in the temp
  // directory, as update-check/wrangler-latest.json.
  assert.deepEqual(readdirSync(TEMP), [], "the build left something in its temp directory");
  // wrangler records a device id in metrics.json, whether or not it sends
  // metrics. When nothing has said whether it may, it records there that it
  // may, and sends them. wrangler.toml says it may not (`send_metrics`).
  const metrics = JSON.parse(readFileSync(join(WRANGLER_STATE, "metrics.json"), "utf8"));
  assert.equal(typeof metrics.deviceId, "string", "wrangler kept no metrics state where the test reads it");
  assert.equal("permission" in metrics, false, "wrangler recorded that it may send usage metrics");
});

test("the build refuses, before wrangler runs, a directory that holds files, a missing template, and one it cannot read", () => {
  // A directory an earlier build wrote: code.capnp would name its modules too.
  const full = join(work, "full");
  mkdirSync(full);
  writeFileSync(join(full, "stale.wasm"), "");
  const refused = build(full);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /holds files already/);
  assert.deepEqual(readdirSync(full), ["stale.wasm"], "the build wrote into a directory it refused");

  // No checkout here: no template, and no wrangler either, so a refusal
  // that names the template is one before wrangler.
  const elsewhere = join(work, "elsewhere");
  mkdirSync(elsewhere);
  const lost = build(join(elsewhere, "out"), elsewhere);
  assert.equal(lost.status, 1, lost.stdout + lost.stderr);
  assert.match(lost.stderr, /config\.capnp not found: run this from the checkout's root/);

  // A template that marks no built Worker.
  const unmarked = TEMPLATE.replace("# @cloister:built-modules", "# no marker");
  assert.notEqual(unmarked, TEMPLATE, "the template holds no built-modules marker to take out");
  writeFileSync(join(elsewhere, "config.capnp"), unmarked);
  const why = (() => {
    try {
      templateCode(unmarked);
    } catch (e) {
      return e.message;
    }
    assert.fail("templateCode read a template with no built-modules marker");
  })();
  const bad = build(join(elsewhere, "out"), elsewhere);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.equal(bad.stderr.trim(), `emit-workerd-code: ${why}`);
  assert.ok(!existsSync(join(elsewhere, "out")), "the build made its directory for a template it refused");
});

test("the build runs the wrangler installed in the checkout, by its bin with this Node, named the checkout's wrangler.toml", () => {
  // A checkout of the test's own: the template, a wrangler.toml, and a
  // wrangler installed there whose bin records what it is asked and writes
  // what a build writes. Named no config, wrangler would read one from the
  // entry's directory or above (cli/lib/dev/wrangler-config.mjs).
  const checkout = join(work, "stand-in-checkout");
  const bin = join(checkout, "node_modules", "wrangler", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(checkout, "config.capnp"), TEMPLATE);
  writeFileSync(join(checkout, "wrangler.toml"), "");
  writeFileSync(join(checkout, "node_modules", "wrangler", "package.json"),
    JSON.stringify({ name: "wrangler", version: "0.0.0-fixture", bin: { wrangler: "bin/wrangler.js" } }));
  const asked = join(work, "stand-in-asked.json");
  writeFileSync(join(bin, "wrangler.js"), [
    'const { writeFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    "const args = process.argv.slice(2);",
    `writeFileSync(${JSON.stringify(asked)}, JSON.stringify({ args, execPath: process.execPath }));`,
    'const out = args[args.indexOf("--outdir") + 1];',
    `writeFileSync(join(out, ${JSON.stringify(WORKER_MODULE.file)}), "");`,
    'writeFileSync(join(out, "fixture.wasm"), "");',
    "",
  ].join("\n"));
  const out = join(work, "stand-in-out");
  const ran = build(out, checkout);
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.deepEqual(JSON.parse(readFileSync(asked, "utf8")), {
    // `work` is a real path (`sandbox`), so the checkout is named here as
    // the build's working directory names it.
    args: ["deploy", "--dry-run", "--config", join(checkout, "wrangler.toml"), "--outdir", out, WORKER_ENTRY],
    execPath: process.execPath,
  });
  assert.deepEqual(readdirSync(out).sort(), ["code.capnp", "fixture.wasm", WORKER_MODULE.file].sort());
});

test("melange.yaml's step stages what the build wrote where the image keeps its code, the relay's config, and no config of the gateway's", { timeout: 180_000 }, () => {
  const { dir } = builtCode();
  const { root, step } = stagedCode();
  const at = join(root, CODE_DIRECTORY);
  assert.equal(readFileSync(join(root, RELAY_CONFIG), "utf8"), readFileSync(join(REPO, "relay.capnp"), "utf8"));
  const files = readdirSync(at).filter((file) => file !== posix.basename(RELAY_CONFIG)).sort();
  const wrote = readdirSync(dir);
  for (const file of files) {
    assert.ok(wrote.includes(file), `the step "${step.name}" staged ${file}, which the build did not write`);
    assert.ok(readFileSync(join(at, file)).equals(readFileSync(join(dir, file))), `the step "${step.name}" staged a ${file} that is not the one the build wrote`);
  }
  const modules = ["code.capnp", WORKER_MODULE.file, ...wrote.filter((f) => f.endsWith(".wasm"))].sort();
  for (const file of modules) assert.ok(files.includes(file), `the step "${step.name}" did not stage ${file}`);
  assert.ok(!files.includes(GATEWAY_FILES.config), "the image carries a config; a placement gives it one at " + GATEWAY_MOUNT);
});

test("a relay, started as compose starts it, hands a program on loopback what reaches it, and hands its answer back as it arrives (ADR-0091)", { timeout: 60_000 }, async (t) => {
  // The command compose gives mache's relay in this checkout's cluster, at
  // the file the image's build stages. The numbers in it are a container's:
  // here the relay listens on a socket of the test's own, and the program on a
  // free port of this machine's loopback.
  const { command } = readCompose(readFileSync(join(REPO, "cluster.compose.yaml"), "utf8")).services["mache.mcp"];
  assert.deepEqual(command.slice(0, 2), ["serve", RELAY_CONFIG]);
  const dir = join(work, "relay");
  mkdirSync(dir);
  const port = join(dir, "port.sock");
  const arrived = [];
  let answer;
  const program = createServer((req, res) => {
    arrived.push({ method: req.method, url: req.url, host: req.headersDistinct.host, session: req.headers["mcp-session-id"] });
    if (req.url === "/up") return void res.end();
    res.writeHead(202, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
    res.write("data: one\n\n");
    answer = res;
  });
  const number = await listeningOnLoopback(program);
  t.after(() => closed(program));
  const given = { "--socket-addr=port=": `unix:${port}`, "--external-addr=program=": `127.0.0.1:${number}` };
  const flags = command.slice(2).map((flag) => {
    const name = flag.slice(0, flag.lastIndexOf("=") + 1);
    assert.ok(Object.hasOwn(given, name), `compose gives the relay ${flag}, which this test gives no address`);
    return `${name}${given[name]}`;
  });
  assert.equal(flags.length, 2);
  const relay = await startWorkerd(["serve", join(stagedCode().root, RELAY_CONFIG), ...flags], [port], { path: "/up" });
  t.after(() => stopWorkerd(relay));
  arrived.length = 0;

  const asked = request({ socketPath: port, method: "POST", path: "/mcp?a=b", headers: { host: "mache:7532", "mcp-session-id": "s0", "content-type": "application/json" } });
  asked.end("{}");
  const [res] = await once(asked, "response");
  res.setEncoding("utf8");
  // The answer's first part is here while the program still holds the rest.
  const [first] = await once(res, "data");
  assert.equal(first, "data: one\n\n");
  answer.end("data: two\n\n");
  let rest = "";
  for await (const part of res) rest += part;
  assert.equal(rest, "data: two\n\n");
  assert.deepEqual([res.statusCode, res.headers["content-type"], res.headers["mcp-session-id"]], [202, "text/event-stream", "s1"]);
  // It is named as a request made on its own loopback names it, whatever name
  // the caller reached the port by.
  assert.deepEqual(arrived, [{ method: "POST", url: "/mcp?a=b", host: ["localhost"], session: "s0" }]);

  // With no program there, the caller is answered as a port with no listener
  // answers: not at all.
  await closed(program);
  await assert.rejects(get(port, "/up"), { code: "ECONNRESET" });
});

test("the staged code serves this checkout's gateway/ by the image's command", { timeout: 180_000 }, async () => {
  const dir = join(work, "serve");
  mkdirSync(dir);
  const run = cluster(dir);
  const workerd = await serve(run);
  try {
    for (const socket of run.sockets) {
      const health = await get(socket, "/health");
      assert.equal(health.status, 200, health.body);
      assert.equal(JSON.parse(health.body).status, "ok");
    }
    // The Durable Objects' store is the directory the run gave it.
    assert.ok(existsSync(join(dir, "store")));
  } finally {
    await stopWorkerd(workerd);
  }
});

/**
 * The cluster.toml of a cluster directory (this checkout's own, unless `from`
 * names another), parsed, its gateway's host declaring one more env row for
 * each of `values`, by its name: a literal, or a secret of the row's name
 * where the value is one (SECRET_BINDINGS), which the caller gives workerd in
 * its environment. The parser freezes what it returns, so the rows are added
 * to a copy, as a cluster.toml that declares them would parse.
 */
async function clusterDeclaring(values, from = REPO) {
  const parsed = structuredClone(await parseTomlToCluster(readFileSync(join(from, "cluster.toml"), "utf8")));
  const host = parsed.bundles.find((b) => b.workerdServiceName === GATEWAY_WORKER && b.kind.external);
  for (const [name, value] of Object.entries(values)) {
    const source = SECRET_BINDINGS.includes(name) ? { value: "", secret: name } : { value, secret: "" };
    host.kind.external.env.push({ name, connection: "", path: "", secretKey: "", ...source });
  }
  return parsed;
}

/**
 * What the server on the unix socket `socketPath` sends in answer to one
 * request with `headers`, as it is on the wire: its head, and what follows
 * it. The request is for localhost unless `headers` names a host; a list is
 * its header lines as they are sent, a `Host` or none. The client ends its
 * side once it has asked: workerd holds an open connection for another
 * request for 5 s after it answers.
 */
function onTheWire(socketPath, method, path, headers = {}) {
  const lines = Array.isArray(headers) ? headers : Object.entries({ host: "localhost", ...headers }).map(([name, value]) => `${name}: ${value}`);
  const fields = lines.map((line) => `${line}\r\n`);
  return new Promise((done, fail) => {
    const chunks = [];
    const socket = connect(socketPath, () => socket.end(`${method} ${path} HTTP/1.1\r\n${fields.join("")}\r\n`));
    socket.setTimeout(30_000, () => socket.destroy(new Error(`no end to the answer to ${method} ${path} in 30 s`)));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", fail);
    socket.on("end", () => {
      const sent = Buffer.concat(chunks).toString("latin1");
      const end = sent.indexOf("\r\n\r\n");
      done({ head: sent.slice(0, end), content: sent.slice(end + 4) });
    });
  });
}

test("a HEAD is answered with its GET's status and fields, the content's length among them, and no content (ADR-0002)", { timeout: 180_000 }, async () => {
  const dir = join(work, "head");
  mkdirSync(dir);
  const run = cluster(dir);
  const workerd = await serve(run);
  try {
    // An answer a route writes as JSON text, a page it writes as bytes, and one of the registry's.
    for (const path of ["/health", "/.well-known/mcp-registry/v0.1/servers", "/v2/_catalog"]) {
      const get = await onTheWire(run.sockets[0], "GET", path);
      const fields = get.head.toLowerCase().split("\r\n");
      assert.equal(fields[0], "http/1.1 200 ok", path);
      assert.ok(get.content.length > 0, `GET ${path} sent no content`);
      assert.ok(fields.includes(`content-length: ${get.content.length}`), `GET ${path} does not name its content's length:\n${get.head}`);
      assert.deepEqual(await onTheWire(run.sockets[0], "HEAD", path), { head: get.head, content: "" }, path);
    }
  } finally {
    await stopWorkerd(workerd);
  }
});

test("the gateway answers to its names alone, in every form of Host workerd hands on, and logs each it refuses (ADR-0002, amended 2026-12-26 and 2027-01-01)", { timeout: 180_000 }, async () => {
  const dir = join(work, "names");
  mkdirSync(dir);
  const run = cluster(dir);
  // The operator's setting, declared as any value of the gateway's is, and
  // the name a placement gives the host.
  const declared = { ALLOWED_HOSTS: "app.example" };
  writeFileSync(run.config, renderGatewayConfig(TEMPLATE, await clusterDeclaring(declared), DECLARATION));
  const workerd = await serve(run, {}, { ...process.env, ...declared, [GATEWAY_BINDINGS.names]: "cloister-router" });
  const ask = (path, ...hosts) => onTheWire(run.sockets[0], "GET", path, hosts.map((host) => `Host: ${host}`));
  const refused = ["gateway.example", "localhost.", "app.localhost", "api.app.example", "router"];
  // None of these names a host: a port no port can be, more than a host and a
  // port, and two hosts.
  const unnamed = [
    ["localhost:99999"], ["localhost/health"], ["localhost?x"], ["localhost#x"], ["localhost\\x"], ["user@localhost"], ["local\thost"],
    ["localhost", "gateway.example"], ["gateway.example", "localhost"], ["localhost", "localhost"],
    ["localhost/", "gateway.example"], ["gateway.example", "user@localhost"],
  ];
  try {
    for (const host of [
      "localhost", "LocalHost:8787", "127.0.0.1:8787", "127.1", "[::1]:8787", "cloister-router:8787", "app.example", "APP.example:443",
    ]) {
      assert.match((await ask("/health", host)).head, /^HTTP\/1\.1 200 OK\r\n/, host);
    }
    // The answer is the one for a path nothing is at, byte for byte.
    const nothing = await ask("/no/such/path", "localhost");
    assert.match(nothing.head, /^HTTP\/1\.1 404 Not Found\r\n/);
    for (const host of refused) assert.deepEqual(await ask("/health", host), nothing, host);
    for (const hosts of unnamed) assert.deepEqual(await ask("/health", ...hosts), nothing, JSON.stringify(hosts));
    // One with no Host, or an empty one, workerd answers itself.
    for (const hosts of [[], [""]]) assert.match((await ask("/health", ...hosts)).head, /^HTTP\/1\.1 400 /, JSON.stringify(hosts));
  } finally {
    await stopWorkerd(workerd);
  }
  const logged = workerd.output().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  assert.deepEqual(logged.filter((event) => event.target === "router"), [...refused, ...unnamed.map(() => null)].map((host) => (
    { target: "router", op: "name", outcome: "refused", host }
  )));
});

test("a tenant's host is its tenant's at every path, the ones the gateway in front serves by its own names among them (ADR-0002, amended 2026-12-26)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "tenant-host");
  mkdirSync(dir);
  const run = cluster(dir, join(REPO, "recipes", "multi-tenant-smoke"));
  // What answers for alice says what it was asked.
  const alice = createServer((req, res) => res.end(`alice: ${req.method} ${req.url}`));
  const workerd = await serve(run, { T_ALICE: await listening(t, alice, join(dir, "alice.sock")) });
  t.after(() => stopWorkerd(workerd));
  const ask = (host, method, path) => onTheWire(run.sockets[0], method, path, { host });
  // The gateway in front serves /health, declared before its tenants, and by no other method.
  assert.equal(JSON.parse((await ask("localhost", "GET", "/health")).content).service, "cloister");
  assert.match((await ask("localhost", "DELETE", "/health")).head, /^HTTP\/1\.1 405 /);
  for (const [host, method, path] of [
    ["alice.cluster.example", "GET", "/health"],
    ["alice.cluster.example", "DELETE", "/health"],
    ["ALICE.cluster.example:8787", "GET", "/health?deep"],
    ["alice.cluster.example", "GET", "/t/bob/health"],
  ]) {
    assert.equal((await ask(host, method, path)).content, `alice: ${method} ${path}`, `${host} ${method} ${path}`);
  }
});

test("a request the gateway has nothing for is answered alike, byte for byte: where no tenant is, and by a tenant's own gateway (ADR-0002, amended 2026-12-25)", { timeout: 180_000 }, async () => {
  const run = async (name, from, addresses) => {
    const dir = join(work, name);
    mkdirSync(dir);
    const served = cluster(dir, from);
    return { workerd: await serve(served, addresses), socket: served.sockets[0] };
  };
  // This checkout's gateway is alice's, and in front of it is the gateway of
  // a cluster that serves tenants.
  const alice = await run("tenant", REPO, {});
  try {
    const front = await run("tenants", join(REPO, "recipes", "multi-tenant-smoke"), { T_ALICE: `unix:${alice.socket}` });
    try {
      const ask = (host, path) => onTheWire(front.socket, "GET", path, { host });
      const peer = `/interlace/peers/sha256:${"0".repeat(64)}`;
      // A page alice's gateway serves and the one in front does not: alice is reached.
      assert.match((await ask("alice.cluster.example", "/.well-known/mcp-registry/v0.1/servers")).head, /^HTTP\/1\.1 200 OK\r\n/);
      const nothing = await ask("nobody.cluster.example", peer);
      assert.match(nothing.head, /^HTTP\/1\.1 404 Not Found\r\n/);
      assert.equal(nothing.content, "0".repeat(256));
      for (const [host, path] of [
        ["localhost", `/t/nobody${peer}`],
        ["alice.cluster.example", peer],
        ["alice.cluster.example", "/no/such/path"],
      ]) {
        assert.deepEqual(await ask(host, path), nothing, `${host}${path}`);
      }
    } finally {
      await stopWorkerd(front.workerd);
    }
  } finally {
    await stopWorkerd(alice.workerd);
  }
});

test("a relayed request is answered as far as its peer goes, and 502 when the peer gives no answer (ADR-0002, amended 2026-12-25)", { timeout: 180_000 }, async (t) => {
  // What alice's peer sends, by the path it is asked for, before it ends the
  // connection. It holds one it is asked for /held on. bob's has no address.
  const sends = {
    "/nothing":  "",
    "/not-http": "hello\r\n\r\n",
    "/moved":    "HTTP/1.1 302 Found\r\nLocation: /length\r\nContent-Length: 0\r\n\r\n",
    "//bob/":    "HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nalice's",
    "/length":   "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\npart",
    "/chunks":   "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\npart\r\n",
  };
  const peer = createSocketServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (asked) => {
      const path = asked.toString("latin1").split(" ")[1];
      if (path === "/held") peer.emit("held", socket);
      else socket.end(sends[path]);
    });
  });
  const dir = join(work, "relays");
  mkdirSync(dir);
  const T_ALICE = await listening(t, peer, join(dir, "alice.sock"));
  const served = cluster(dir, join(REPO, "recipes", "multi-tenant-smoke"));
  const [gateway] = served.sockets;
  const run = await serve(served, { T_ALICE });
  try {
    const ask = (host, path) => onTheWire(gateway, "GET", path, { host });
    const nothing = await ask("alice.cluster.example", "/nothing");
    assert.match(nothing.head, /^HTTP\/1\.1 502 Bad Gateway\r\n/);
    assert.equal(nothing.content, "bad gateway");
    assert.deepEqual(await ask("alice.cluster.example", "/not-http"), nothing);
    assert.deepEqual(await ask("localhost", "/t/bob/"), nothing);

    // The request goes to the peer alone: its redirect is the answer, and a
    // path that names another host is a path of the peer's.
    const moved = await ask("alice.cluster.example", "/moved");
    assert.match(moved.head, /^HTTP\/1\.1 302 Found\r\n(.*\r\n)*Location: \/length(\r\n|$)/);
    assert.equal((await ask("alice.cluster.example", "//bob/")).content, "alice's");

    // An answer that has begun is relayed as far as it goes, and its client can
    // tell that it stops short: of its length, or of its last chunk.
    const length = await ask("alice.cluster.example", "/length");
    assert.match(length.head, /^HTTP\/1\.1 200 OK\r\n(.*\r\n)*Content-Length: 10(\r\n|$)/);
    assert.equal(length.content, "part");
    const chunks = await ask("alice.cluster.example", "/chunks");
    assert.match(chunks.head, /^HTTP\/1\.1 200 OK\r\n/);
    assert.equal(chunks.content, "4\r\npart\r\n");

    // A client that leaves ends its request at the peer, which is no failure of the peer's.
    const client = connect(gateway, () => client.write("GET /held HTTP/1.1\r\nHost: alice.cluster.example\r\n\r\n"));
    client.on("error", () => {});
    const [held] = await once(peer, "held", { signal: AbortSignal.timeout(30_000) });
    client.destroy();
    await once(held, "close", { signal: AbortSignal.timeout(30_000) });
  } finally {
    await stopWorkerd(run);
  }
  const logged = run.output().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const unreached = (binding) => ({ target: "relay", op: "request", outcome: "unreached", binding, err_type: "Error" });
  assert.deepEqual(logged.filter((event) => event.target === "relay"), ["T_ALICE", "T_ALICE", "T_BOB"].map(unreached));
});

test("a relay hands on no field of a connection, and no interim response (ADR-0002, amended 2026-12-26 and 2027-01-01)", { timeout: 180_000 }, async (t) => {
  // alice's peer, by the path it is asked for. It says its connection's fields
  // beside its answer's, answers before its answer and once more after it, gives
  // no answer but an interim response, and opens a WebSocket.
  const answer = (content, ...lines) => ["HTTP/1.1 200 OK", `Content-Length: ${content.length}`, ...lines, "", content].join("\r\n");
  const early = answer("one") + answer("two");
  const asked = [];
  const peer = createSocketServer((socket) => {
    let heard = "";
    socket.on("error", () => {});
    socket.setEncoding("latin1").on("data", (part) => {
      heard += part;
      if (heard.startsWith("\x81")) return socket.write(Buffer.from([0x81, 5, ...Buffer.from("heard")]));
      const [head, content] = heard.split("\r\n\r\n");
      const [, path] = head.split(" ");
      if (path === "/told" && content !== "all of it") return;
      const key = /^Sec-WebSocket-Key: (.*)$/m.exec(head)?.[1];
      heard = "";
      asked.push(head.split("\r\n").slice(1).map((line) => (line.startsWith("Sec-WebSocket-Key: ") ? "Sec-WebSocket-Key: the gateway's" : line)).sort());
      if (path === "/told") socket.write(answer("told", "Connection: X-Hop", "X-Hop: 1", "Proxy-Authenticate: Basic", "Set-Cookie: a=1", "Set-Cookie: b=2"));
      if (path === "/early") socket.write(`HTTP/1.1 103 Early Hints\r\nContent-Length: ${early.length}\r\n\r\n${early}`);
      if (path === "/own") socket.write(answer("its own"));
      if (path === "/hints") socket.end("HTTP/1.1 103 Early Hints\r\n\r\n");
      if (path === "/unasked") socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      if (path === "/chat") {
        const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      }
    });
  });
  const dir = join(work, "relayed-lines");
  mkdirSync(dir);
  const T_ALICE = await listening(t, peer, join(dir, "alice.sock"));
  const served = cluster(dir, join(REPO, "recipes", "multi-tenant-smoke"));
  const [gateway] = served.sockets;
  const run = await serve(served, { T_ALICE });
  const clients = [];
  /** A client's connection: what this returns sends text on it, and gives all it has heard once that ends in `last`. */
  const connected = () => {
    const socket = connect(gateway);
    clients.push(socket);
    let heard = "";
    socket.setEncoding("latin1").on("data", (part) => (heard += part));
    return async (text, last) => {
      socket.write(text, "latin1");
      while (!heard.endsWith(last)) await once(socket, "data", { signal: AbortSignal.timeout(20_000) });
      return heard;
    };
  };
  const get = (path, ...lines) => [`GET ${path} HTTP/1.1`, "Host: alice.cluster.example", ...lines, "", ""].join("\r\n");
  try {
    // A client that waits to be told to send its content is told, by the
    // gateway, and what it said of its connection stays on it.
    const sending = connected();
    const goOn = "HTTP/1.1 100 Continue\r\n\r\n";
    assert.equal(await sending([
      "POST /told HTTP/1.1", "Host: alice.cluster.example", "Connection: X-Mine", "X-Mine: 1", "Expect: 100-continue",
      "Proxy-Authorization: Basic eA==", "Content-Length: 9", "X-Kept: 2", "", "",
    ].join("\r\n"), goOn), goOn);
    const told = (await sending("all of it", "told")).slice(goOn.length);
    assert.deepEqual(asked.shift(), ["Content-Length: 9", "Host: localhost", "X-Kept: 2"]);
    assert.deepEqual(told.split("\r\n").sort(), ["", "Content-Length: 4", "HTTP/1.1 200 OK", "Set-Cookie: a=1", "Set-Cookie: b=2", "told"]);

    // A response the peer gives before its answer is none, whatever length it
    // states: its client gets the answer. What the peer says after that answers
    // nobody, and the client's next request gets its own answer.
    const both = await connected()(get("/early") + get("/own"), "its own");
    assert.equal(both, [
      "HTTP/1.1 200 OK", "Content-Length: 3", "", "oneHTTP/1.1 200 OK", "Content-Length: 7", "", "its own",
    ].join("\r\n"));

    // A peer that gives no other has given no answer, nor has one that changes
    // the protocol unasked.
    const none = [
      "HTTP/1.1 502 Bad Gateway", "Content-Length: 11", "Content-Type: text/plain;charset=UTF-8", "", "bad gateway",
    ].join("\r\n");
    for (const path of ["/hints", "/unasked"]) assert.equal(await connected()(get(path), "bad gateway"), none, path);
    asked.length = 0;

    // A WebSocket is opened at both ends, and carries what each sends.
    const say = connected();
    const opened = await say(get("/chat", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="), "\r\n\r\n");
    assert.match(opened, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.deepEqual(asked, [["Connection: Upgrade", "Host: localhost", "Sec-WebSocket-Key: the gateway's", "Sec-WebSocket-Version: 13", "Upgrade: websocket"]]);
    // A client masks what it sends (0x80), here by a mask of zeros.
    assert.equal(await say("\x81\x82\0\0\0\0hi", "heard"), `${opened}\x81\x05heard`);
  } finally {
    // workerd, asked to stop, waits for a WebSocket to end.
    for (const client of clients) client.destroy();
    await stopWorkerd(run);
  }
  const logged = run.output().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  assert.deepEqual(logged.filter((event) => event.target === "relay"), ["Error", "InterimResponse"].map((err_type) => (
    { target: "relay", op: "request", outcome: "unreached", binding: "T_ALICE", err_type }
  )));
});

test("a value of the gateway's configuration is read from its host's environment when the host declares it, and never when it does not (§5)", { timeout: 180_000 }, async () => {
  // The identity bridge answers by the actor's fingerprint, which cluster.toml
  // leaves to INTERLACE_ACTOR_FP, and is disabled, a 404, without one.
  const name = "INTERLACE_ACTOR_FP";
  const fingerprint = `sha256:${"ab".repeat(32)}`;
  const parsed = await clusterDeclaring({ [name]: fingerprint });
  assert.equal(parsed.gateway.actor.fingerprint, "", "cluster.toml declares the actor's fingerprint, so the bridge would not read the environment");
  // workerd's environment is the run's alone, so a variable it is not given is unset.
  const { [name]: _, ...ambient } = process.env;
  const runs = [
    ["declared, and set by the placement", renderGatewayConfig(TEMPLATE, parsed, DECLARATION), { [name]: fingerprint }, 200],
    ["declared, and not set: workerd binds null", renderGatewayConfig(TEMPLATE, parsed, DECLARATION), {}, 404],
    ["set, and not declared: this checkout's config binds the empty text", null, { [name]: fingerprint }, 404],
  ];
  for (const [i, [label, text, env, status]] of runs.entries()) {
    const dir = join(work, `environment-${i}`);
    mkdirSync(dir);
    const run = cluster(dir);
    if (text !== null) writeFileSync(run.config, text);
    const workerd = await serve(run, {}, { ...ambient, ...env });
    try {
      const got = await get(run.sockets[0], "/.well-known/openid-configuration");
      assert.equal(got.status, status, `${label}: ${got.body}`);
      if (status === 404) assert.equal(got.body, "identity bridge disabled", label);
    } finally {
      await stopWorkerd(workerd);
    }
  }
});

/** GET `path` from the server on the unix socket `socketPath`, as a client that names `host`. */
const getAs = (socketPath, path, host) => wholeAnswer(request({ socketPath, path, headers: { host } }).end());

test("a request through a binding names the authority of the address its host dials, and the client's path and query (ADR-0075 §18)", { timeout: 180_000 }, async () => {
  // notme-identity, which the identity route reaches through NOTME: it
  // answers with the Host and the target each request names.
  const seen = [];
  const peer = createServer((req, res) => {
    seen.push({ host: req.headers.host, target: req.url });
    res.end("notme");
  });
  const socket = join(work, "notme.sock");
  const runs = [
    ["over loopback", async () => {
      await new Promise((listening) => peer.listen(0, "127.0.0.1", listening));
      return `127.0.0.1:${peer.address().port}`;
    }],
    ["over a unix socket", async () => {
      await new Promise((listening) => peer.listen({ path: socket }, listening));
      return `unix:${socket}`;
    }],
  ];
  for (const [i, [label, listen]] of runs.entries()) {
    const address = await listen();
    const authority = address.startsWith("unix:") ? "localhost" : address;
    const dir = join(work, `authorities-${i}`);
    mkdirSync(dir);
    const run = cluster(dir);
    const workerd = await serve(run, { NOTME: address });
    try {
      seen.length = 0;
      const got = await getAs(run.sockets[0], "/identity/x/y?z=1", "192.0.2.1");
      assert.equal(got.status, 200, `${label}: ${got.text}`);
      assert.equal(got.text, "notme", label);
      assert.deepEqual(seen, [{ host: authority, target: "/x/y?z=1" }], label);
    } finally {
      await stopWorkerd(workerd);
      await new Promise((closed) => peer.close(closed));
    }
  }
});

/**
 * A request a lease signs, sent to the server on the unix socket
 * `socketPath`. It is sent to the host the request signs unless `to` names
 * another, and with the path it signs beneath `prefix`.
 */
function asking(socketPath, { request: signed, body }, { to, prefix = "" } = {}) {
  const { host, pathname, search } = new URL(signed.url);
  const headers = { ...Object.fromEntries(signed.headers), host: to ?? host, "content-length": body.length };
  return request({ socketPath, path: prefix + pathname + search, method: signed.method, headers }).end(body);
}

/** The answer to a request a lease signs, sent as `asking` sends it. */
const send = (socketPath, signed, at) => wholeAnswer(asking(socketPath, signed, at));

/** What stands in for notme-identity: a server that answers each request with `authority`'s CA bundle. */
const givingOut = (authority) => createServer((_, res) => {
  authority.caBundle().then((bundle) => res.end(JSON.stringify(bundle)), (error) => res.destroy(error));
});

/**
 * A cluster directory (this checkout's own, unless `from` names another), in
 * `dir`, with a gateway that admits a caller: its host pins the root of an
 * authority made here, and dials for notme-identity a server that gives out
 * that authority's CA bundle. It declares `values` too, the gateway's other
 * configuration, and sets each; its gateway's declaration is `declaration`,
 * this checkout's when none is given. `start` serves it, its gateway dialling
 * `addresses` too, and `certified` is a certificate the authority mints for
 * `scope`, as long as the gateway's policy lets one be, naming the peer
 * `peerFp` when one is given.
 */
async function admitting(t, dir, values = {}, declaration = DECLARATION, from = REPO) {
  const authority = await testAuthority();
  const NOTME = await listening(t, givingOut(authority), join(dir, "NOTME.sock"));
  const declared = { ...values, INTERLACE_ROOT_PUBKEY: authority.masterPubkeyB64Std };
  const run = cluster(dir, from);
  writeFileSync(run.config, renderGatewayConfig(TEMPLATE, await clusterDeclaring(declared, from), declaration));
  writeFileSync(join(run.mount, GATEWAY_FILES.declaration), JSON.stringify(declaration));
  return {
    run,
    start: (addresses = {}) => serve(run, { NOTME, ...addresses }, { ...process.env, ...declared }),
    certified: (scope, peerFp) => authority.mint({ scope, peerFp }, windowAt(Date.now(), declaration.policy?.maxCertLifetimeSeconds ?? 300)),
  };
}

test("a blob larger than one call to its store carries is pushed over two runs of the gateway, the second asked how much the first took, and pulled with its length (ADR-0003 and ADR-0029, amended 2026-12-25)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "registry");
  mkdirSync(dir);
  const { run, start, certified } = await admitting(t, dir);
  const certificate = await certified("oci:write:wire/app");
  const push = async (method, path, body = Buffer.alloc(0), headers = {}) => send(run.sockets[0], await signedRequest({
    method, url: `http://localhost${path}`, body, tsMs: Date.now(), certB64: certificate, headers,
  }));
  const blob = randomBytes((33 << 20) + 7);
  const digest = `sha256:${createHash("sha256").update(blob).digest("hex")}`;
  const half = (17 << 20) + 3;

  let workerd = await start();
  try {
    const opened = await push("POST", "/v2/wire/app/blobs/uploads/");
    assert.equal(opened.status, 202, opened.text);
    const upload = opened.headers.location;
    const begun = await push("PATCH", upload, blob.subarray(0, half));
    assert.deepEqual([begun.status, begun.headers.range], [202, `0-${half - 1}`], begun.text);

    // What has arrived is the store's, so the next request may reach another
    // run, which says how much that is. Its answer has no content, so it names
    // no length (RFC 9110 §8.6), and these are its headers, every one.
    await stopWorkerd(workerd);
    for (const socket of run.sockets) rmSync(socket, { force: true });
    workerd = await start();
    const version = { "docker-distribution-api-version": "registry/2.0" };
    const holding = { ...version, "docker-upload-uuid": upload.split("/").at(-1), location: upload, range: `0-${half - 1}` };
    for (const method of ["GET", "HEAD"]) {
      assert.deepEqual(await push(method, upload), { status: 204, headers: holding, text: "" }, method);
    }
    const again = await push("PATCH", upload, blob.subarray(0, 10), { "content-range": "0-9" });
    assert.deepEqual([again.status, again.headers.range, again.headers.location], [416, holding.range, upload], again.text);
    const ended = await push("PUT", `${upload}?digest=${digest}`, blob.subarray(half), { "content-range": `${half}-${blob.length - 1}` });
    assert.deepEqual([ended.status, ended.headers["docker-content-digest"]], [201, digest], ended.text);

    const givenUp = (await push("POST", "/v2/wire/app/blobs/uploads/")).headers.location;
    assert.deepEqual(await push("DELETE", givenUp), { status: 204, headers: version, text: "" });
    assert.equal((await push("GET", givenUp)).status, 404);

    const path = `/v2/wire/app/blobs/${digest}`;
    const pulled = await onTheWire(run.sockets[0], "GET", path);
    const fields = pulled.head.toLowerCase().split("\r\n");
    assert.equal(fields[0], "http/1.1 200 ok");
    assert.ok(fields.includes(`content-length: ${blob.length}`), `the pull does not name its content's length:\n${pulled.head}`);
    assert.ok(Buffer.from(pulled.content, "latin1").equals(blob), "the pull's bytes are not the ones pushed");
    assert.deepEqual(await onTheWire(run.sockets[0], "HEAD", path), { head: pulled.head, content: "" });

    // A client whose pull broke asks for the rest, which is read in parts too,
    // and says which blob it has the start of.
    const have = (9 << 20) + 5;
    const rest = await onTheWire(run.sockets[0], "GET", path, { range: `bytes=${have}-`, "if-range": `"${digest}"` });
    const [status, ...said] = rest.head.toLowerCase().split("\r\n");
    assert.equal(status, "http/1.1 206 partial content");
    for (const field of [`content-range: bytes ${have}-${blob.length - 1}/${blob.length}`, `content-length: ${blob.length - have}`]) {
      assert.ok(said.includes(field), `the rest does not say "${field}":\n${rest.head}`);
    }
    assert.ok(Buffer.concat([blob.subarray(0, have), Buffer.from(rest.content, "latin1")]).equals(blob), "the rest is not the blob's");
  } finally {
    await stopWorkerd(workerd);
  }
});

/**
 * The answer to a request that brings `size` bytes of content, sent as the
 * gateway takes them, with the length `headers` declare or with none.
 * `beforeLast` runs once all but the last of them have been sent.
 */
async function bringing(socketPath, [method, path, headers], size, beforeLast) {
  const req = request({ socketPath, method, path, headers: { host: "localhost", ...headers } });
  const piece = Buffer.alloc(1 << 20, "a");
  const sent = async () => {
    for (let left = size - 1; left > 0; left -= piece.length) {
      if (!req.write(piece.subarray(0, left))) await once(req, "drain");
    }
    beforeLast();
    req.end("a");
  };
  const [answer] = await Promise.all([wholeAnswer(req), sent()]);
  return answer;
}

test("a request's body is held once the gate admits its certificate, up to its route's bound, and a caller refused before that reads why, however much it sends (ADR-0053, amended 2026-12-28)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "bodies");
  mkdirSync(dir);
  const { run, start, certified } = await admitting(t, dir);
  const size = 64 << 20;
  const declared = { "content-type": "application/json", "content-length": size };
  const chunked = { "content-type": "application/json" };
  const { request: signed } = await signedRequest({
    method: "POST", url: "http://localhost/mcp", body: Buffer.alloc(0), tsMs: Date.now(), certB64: await certified("*"),
  });
  const leased = Object.fromEntries(signed.headers);
  const workerd = await start();
  /** The memory the gateway's process has, in bytes. */
  const memory = () => {
    const { status, stdout } = spawnSync("ps", ["-o", "rss=", "-p", String(workerd.child.pid)], { encoding: "utf8", timeout: 10_000 });
    assert.equal(status, 0);
    return Number(stdout) * 1024;
  };
  try {
    const before = memory();
    for (const [refused, ...asked] of [
      [401, "POST", "/mcp", declared],
      [401, "POST", "/mcp", chunked],
      [401, "PUT", "/v2/wire/app/manifests/v1", declared],
      [401, "PATCH", "/v2/wire/app/blobs/uploads/none", chunked],
      [401, "POST", "/vault/proxy/openai/v1/responses", declared],
      [413, "POST", "/mcp", { ...leased, ...declared }],
      [413, "POST", "/mcp", { ...leased, ...chunked }],
    ]) {
      const label = `${asked[0]} ${asked[1]}, ${refused}`;
      let held;
      const { status, text } = await bringing(run.sockets[0], asked, size, () => { held = memory() - before; });
      assert.equal(status, refused, `${label}: ${text}`);
      assert.ok(held < size / 2, `${label}: the gateway's memory grew by ${held} bytes over the ${size} it was sent`);
    }

    // One that waits to be told to send is told once its certificate is
    // admitted. Refused before that, it is told why and nothing else.
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    const { request: call } = await signedRequest({
      method: "POST", url: "http://localhost/mcp", body, tsMs: Date.now(), nonce: randomBytes(16), certB64: await certified("*"),
    });
    for (const [status, told, headers] of [[401, false, declared], [200, true, { ...Object.fromEntries(call.headers), "content-length": body.length }]]) {
      const waiting = request({
        socketPath: run.sockets[0], method: "POST", path: "/mcp", signal: AbortSignal.timeout(20_000),
        headers: { host: "localhost", ...headers, expect: "100-continue" },
      });
      let heard = false;
      waiting.once("continue", () => {
        heard = true;
        waiting.end(body);
      });
      waiting.flushHeaders();
      const answer = await wholeAnswer(waiting);
      waiting.destroy();
      assert.deepEqual([answer.status, heard], [status, told], answer.text);
    }
  } finally {
    await stopWorkerd(workerd);
  }
});

test("a GET or a HEAD that brings content is answered as one that brings none, which is what its lease signs (interlace-spec 0.1.0 §3.2)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "get-content");
  mkdirSync(dir);
  const { run, start, certified } = await admitting(t, dir);
  const pushing = await certified("oci:write:wire/app");
  const calling = await certified("vault:proxy:*");
  const asked = async (certB64, method, path, content = "") => send(run.sockets[0], {
    ...await signedRequest({ method, url: `http://localhost${path}`, body: Buffer.alloc(0), tsMs: Date.now(), nonce: randomBytes(16), certB64 }),
    body: Buffer.from(content),
  });
  const workerd = await start();
  try {
    const { status, headers: { location }, text } = await asked(pushing, "POST", "/v2/wire/app/blobs/uploads/");
    assert.equal(status, 202, text);
    // A push asks after its upload, and a call names a service no one declared:
    // each is answered so to a caller its lease admits, and 401 to any other.
    for (const [admitted, ...request] of [
      [204, pushing, "GET", location],
      [404, calling, "GET", "/vault/proxy/undeclared/v1"],
      [404, calling, "HEAD", "/vault/proxy/undeclared/v1"],
    ]) {
      const none = await asked(...request);
      assert.equal(none.status, admitted, `${request[1]} ${request[2]}: ${none.text}`);
      assert.deepEqual(await asked(...request, "content"), none);
    }
  } finally {
    await stopWorkerd(workerd);
  }
});

/**
 * A harness shim of the test's own before the gateway `run` serves, which
 * serves a registry's client, signs by the certificate `certB64`, and holds
 * receipts to what `config` says. Both are named by their origins.
 *
 * The shim dials a gateway by its origin, so the gateway's is a port of
 * loopback, which hands each connection to the gateway's socket.
 */
async function shimBefore(t, run, certB64, config) {
  const at = createSocketServer((client) => {
    const gateway = connect(run.sockets[0]);
    client.on("error", () => gateway.destroy()).pipe(gateway).on("error", () => client.destroy()).pipe(client);
  });
  const gateway = `http://127.0.0.1:${await listeningOnLoopback(at)}`;
  t.after(() => new Promise((done) => at.close(done)));
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl: gateway, surfaces: ["oci"], preserveAuth: false, ...config },
    () => ({ certB64, privSeedB64: EPHEMERAL_PRIV_SEED_B64, pubKeyB64: EPHEMERAL_PUBKEY_B64 }),
  );
  const shimmed = `http://127.0.0.1:${await listeningOnLoopback(shim)}`;
  t.after(() => closed(shim));
  return { gateway, shim: shimmed };
}

test("a client that signs no lease pushes an image through the harness shim, to the one repository its certificate names, and anyone pulls it by the digest it was pushed with (ADR-0040, amended three times 2026-12-26)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "through-the-shim");
  mkdirSync(dir);
  // The gateway signs receipts, which the shim holds each answer to a push to.
  const key = await receiptKey();
  const { run, start, certified } = await admitting(t, dir, { RECEIPT_SIGNING_KEY: key.setting });
  const certB64 = await certified("oci:write:wire/app");
  const workerd = await start();
  t.after(() => stopWorkerd(workerd));
  const { gateway: cloisterBaseUrl, shim: registry } = await shimBefore(t, run, certB64, { receipts: pinOf(key), receiptLog: null });

  /** What a registry answers a client's request, which carries no credential. */
  const ask = async (origin, method, path, body, headers = {}) => {
    const answer = await fetch(new URL(path, origin), { method, body, headers, signal: AbortSignal.timeout(30_000) });
    return { status: answer.status, headers: answer.headers, bytes: Buffer.from(await answer.arrayBuffer()) };
  };
  const digestOf = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const AS_BLOB = { "content-type": "application/octet-stream" };
  /** The answer to a request of a push: `status`, and its receipt, which the shim has checked. */
  const pushed = (answer, status) => {
    assert.equal(answer.status, status, String(answer.bytes));
    assert.ok(answer.headers.has("interlace-receipt"));
    return answer;
  };

  // The config in one request, and a layer in two chunks.
  const config = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux", rootfs: { type: "layers", diff_ids: [] } }));
  const layer = randomBytes((3 << 20) + 5);
  assert.equal((await ask(registry, "HEAD", `/v2/wire/app/blobs/${digestOf(config)}`)).status, 404);
  pushed(await ask(registry, "POST", `/v2/wire/app/blobs/uploads/?digest=${digestOf(config)}`, config, AS_BLOB), 201);
  const upload = pushed(await ask(registry, "POST", "/v2/wire/app/blobs/uploads/"), 202).headers.get("location");
  const half = 1 << 20;
  pushed(await ask(registry, "PATCH", upload, layer.subarray(0, half), { ...AS_BLOB, "content-range": `0-${half - 1}` }), 202);
  const held = pushed(await ask(registry, "GET", upload), 204);
  assert.equal(held.headers.get("range"), `0-${half - 1}`);
  pushed(await ask(registry, "PUT", `${upload}?digest=${digestOf(layer)}`, layer.subarray(half), AS_BLOB), 201);

  // The manifest a client has, byte for byte, spaces and all.
  const mediaType = "application/vnd.oci.image.manifest.v1+json";
  const named = (type, bytes) => ({ mediaType: `application/vnd.oci.image.${type}`, digest: digestOf(bytes), size: bytes.length });
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType, config: named("config.v1+json", config), layers: [named("layer.v1.tar", layer)],
  }, null, 3));
  const tagged = pushed(await ask(registry, "PUT", "/v2/wire/app/manifests/1.0", manifest, { "content-type": mediaType }), 201);
  assert.equal(tagged.headers.get("docker-content-digest"), digestOf(manifest));

  // It is read with no lease, through the shim and of the gateway itself.
  for (const [where, origin] of [["the shim", registry], ["the gateway", cloisterBaseUrl]]) {
    const pulled = await ask(origin, "GET", "/v2/wire/app/manifests/1.0");
    assert.equal(pulled.status, 200, where);
    assert.equal(pulled.headers.get("content-type"), mediaType, where);
    assert.ok(pulled.bytes.equals(manifest), `${where}: the manifest's bytes`);
    for (const { digest } of [JSON.parse(String(pulled.bytes)).config, ...JSON.parse(String(pulled.bytes)).layers]) {
      const blob = await ask(origin, "GET", `/v2/wire/app/blobs/${digest}`);
      assert.deepEqual([blob.status, digestOf(blob.bytes)], [200, digest], where);
      assert.equal(blob.headers.has("interlace-receipt"), false, where);
    }
  }

  // The gateway admits no push without a lease, and its answer to one for a
  // repository the certificate does not name goes back as it wrote it.
  const refused = await ask(cloisterBaseUrl, "POST", "/v2/wire/app/blobs/uploads/");
  const elsewhere = await ask(registry, "POST", "/v2/wire/other/blobs/uploads/");
  for (const [what, answer] of [["with no lease", refused], ["for another repository", elsewhere]]) {
    assert.equal(answer.status, 401, what);
    assert.deepEqual(JSON.parse(String(answer.bytes)).errors.map(({ code }) => code), ["DENIED"], what);
  }
});

/**
 * Two tenants behind one gateway, in `<work>/<name>`: `alice` and `bob` as the
 * multi-tenant recipe's gateway routes to them, each this checkout's gateway
 * with an authority and a store of its own. Nothing cloister renders runs a
 * gateway as a tenant yet (threat model §13.7.9): this runs two.
 *
 * Every request goes through the gateway in front. A tenant's gateway observes
 * the authority the front dials it at, so that is what a lease for it signs.
 */
async function tenants(t, name) {
  const dir = join(work, name);
  mkdirSync(dir);
  const running = new Set();
  t.after(() => Promise.all([...running].map(stopWorkerd)));
  const started = async (starting) => {
    const workerd = await starting;
    running.add(workerd);
    return workerd;
  };
  let front;
  const tenant = async (who, at) => {
    const own = join(dir, who);
    mkdirSync(own);
    const { run, start, certified } = await admitting(t, own);
    const observed = `http://${authorityOf(`unix:${run.sockets[0]}`)}`;
    /** The answer of the front to a request for this tenant. */
    const ask = (asked) => send(front.sockets[0], asked, at);
    let workerd = await started(start());
    return {
      socket: run.sockets[0],
      observed,
      certified,
      ask,
      /** The answer to a `bead_create` of `title` under `certB64`, and what its signed request named. */
      async write(title, certB64) {
        const signed = await signedMcpRequest({
          url: `${observed}/mcp`, tsMs: Date.now(), certB64,
          method: "tools/call", params: { name: "bead_create", arguments: { repo: `/repos/${who}`, title } },
        });
        const { status, text } = await ask(signed);
        const { headers } = signed.request;
        return { status, text, nonce: headers.get("x-signet-nonce"), ts: headers.get("x-signet-ts") };
      },
      /** The beads this tenant's store lists, asked under a lease of a peer no test writes as. */
      async listed() {
        const certB64 = await certified(`tool:bead_list:/repos/${who}`, `sha256:${"a0".repeat(32)}`);
        const { status, text } = await ask(await signedMcpRequest({
          url: `${observed}/mcp`, tsMs: Date.now(), certB64,
          method: "tools/call", params: { name: "bead_list", arguments: { repo: `/repos/${who}` } },
        }));
        assert.equal(status, 200, text);
        const { beads, nextCursor } = JSON.parse(JSON.parse(text).result.content[0].text);
        assert.equal(nextCursor, undefined, "the list is one page");
        return beads;
      },
      /** The answer to a request for `peer`'s page under a lease of this tenant's authority that asks for it. */
      async disclosed(peer) {
        const certB64 = await certified(`disclosure:${encodeURIComponent(peer)}`, `sha256:${"a0".repeat(32)}`);
        return ask(await signedRequest({ method: "GET", url: `${observed}/interlace/peers/${peer}`, tsMs: Date.now(), certB64 }));
      },
      /** End this tenant's process at once, as `kill -9` does, and wait until it has ended. */
      async kill() {
        workerd.signal("SIGKILL");
        running.delete(workerd);
        return workerd.exited;
      },
      /** Serve this tenant again from what its store holds. */
      async restart() {
        for (const socket of run.sockets) rmSync(socket, { force: true });
        workerd = await started(start());
      },
    };
  };
  const alice = await tenant("alice", { to: "alice.cluster.example" });
  const bob = await tenant("bob", { to: "localhost", prefix: "/t/bob" });
  mkdirSync(join(dir, "front"));
  front = cluster(join(dir, "front"), join(REPO, "recipes", "multi-tenant-smoke"));
  await started(serve(front, { T_ALICE: `unix:${alice.socket}`, T_BOB: `unix:${bob.socket}` }));
  return { alice, bob };
}

/** The records of a disclosure page, by their type. */
function pageOf({ status, text }) {
  assert.equal(status, 200, text);
  const records = text.trimEnd().split("\n").map((line) => JSON.parse(line));
  const of = (type) => records.filter((record) => record.type === type);
  return { counter: of("lease_counter")[0], rows: of("attestation"), pending: of("pending") };
}

test("the receipts a shim keeps of this gateway's answers verify by the index the gateway published, once the gateway is gone (ADR-0040, amended 2026-12-26)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "kept-receipts");
  mkdirSync(dir);
  const key = await receiptKey();
  const actor = fingerprintOf(pinOf(key).actorFp);
  const { run, start, certified } = await admitting(t, dir, { RECEIPT_SIGNING_KEY: key.setting, INTERLACE_ACTOR_FP: actor });
  const certB64 = await certified("oci:write:wire/app");
  const workerd = await start();
  t.after(() => stopWorkerd(workerd));
  const log = join(dir, "receipts.jsonl");
  const { gateway, shim } = await shimBefore(t, run, certB64, { receipts: pinOf(key), receiptLog: openReceiptLog(log) });
  const ask = (origin, method, path, body) => fetch(new URL(path, origin), { method, body, signal: AbortSignal.timeout(30_000) });

  // A blob in one request, and an upload begun and cancelled: a body, and none.
  const blob = randomBytes(70_000);
  const whole = `/v2/wire/app/blobs/uploads/?digest=sha256:${createHash("sha256").update(blob).digest("hex")}`;
  const uploads = "/v2/wire/app/blobs/uploads/";
  assert.equal((await ask(shim, "POST", whole, blob)).status, 201);
  const upload = (await ask(shim, "POST", uploads)).headers.get("location");
  assert.equal((await ask(shim, "DELETE", upload)).status, 204);
  const index = await (await ask(gateway, "GET", "/.well-known/interlace/index.json")).text();
  await stopWorkerd(workerd);

  const { verified, refused } = await auditReceipts(createReadStream(log), publishedActor(index));
  assert.deepEqual(refused, []);
  assert.deepEqual(
    verified.map(({ line, method, url, status, epoch }) => [line, method, url, status, epoch]),
    [
      [1, "POST", `${gateway}${whole}`, 201, 1],
      [2, "POST", `${gateway}${uploads}`, 202, 1],
      [3, "DELETE", `${gateway}${upload}`, 204, 1],
    ],
  );
  // Another gateway's index names another key, and none of them verifies by it.
  const other = await receiptKey();
  const elsewhere = JSON.parse(index);
  elsewhere.epochs[0].pubkey = Buffer.from(other.publicKey, "base64").toString("base64url");
  const byTheOther = await auditReceipts(createReadStream(log), publishedActor(JSON.stringify(elsewhere)));
  assert.deepEqual([byTheOther.verified.length, byTheOther.refused.length], [0, 3]);
});

test("each tenant's gateway discloses the peers of its own store and admits its own authority's callers, and no other's (ADR-0030)", { timeout: 180_000 }, async (t) => {
  const { alice, bob } = await tenants(t, "two-tenants");
  // The same peer is alice's alone, so what bob answers is of alice's store or of none.
  const peer = `sha256:${"a1".repeat(32)}`;
  const certificate = await alice.certified("tool:bead_create:/repos/alice", peer);
  const wrote = await alice.write("alice's", certificate);
  assert.equal(wrote.status, 200, wrote.text);

  const { rows } = pageOf(await alice.disclosed(peer));
  assert.equal(rows.length, 1);
  const refused = await bob.disclosed(peer);
  assert.deepEqual([refused.status, refused.text], [404, "0".repeat(256)]);
  assert.deepEqual(await bob.disclosed(`sha256:${"ff".repeat(32)}`), refused, "bob answers for alice's peer otherwise than for one no gateway knows");

  // The front forwards what it matches, whoever sent it, and bob's gateway
  // refuses a call with no lease, and one under a certificate of alice's.
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const unsigned = await bob.ask({ body, request: new Request(`${bob.observed}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body }) });
  assert.equal(unsigned.status, 401, unsigned.text);
  const crossed = await bob.write("alice's, at bob's", certificate);
  assert.equal(crossed.status, 401, crossed.text);
  const own = await bob.write("bob's", await bob.certified("tool:bead_create:/repos/bob", peer));
  assert.equal(own.status, 200, own.text);
  // So the peer bob's own authority names so has the one row its own call wrote.
  assert.equal(pageOf(await bob.disclosed(peer)).rows.length, 1);
  assert.deepEqual(pageOf(await alice.disclosed(peer)).rows, rows);
});

test("a tenant's gateway killed while it writes, and started again, discloses each write it answered, and another tenant's answers throughout (ADR-0030)", { timeout: 180_000 }, async (t) => {
  const { alice, bob } = await tenants(t, "a-tenant-killed");
  const peers = { alice: `sha256:${"a1".repeat(32)}`, bob: `sha256:${"b0".repeat(32)}` };
  const certificates = {
    alice: await alice.certified("tool:bead_create:/repos/alice", peers.alice),
    bob: await bob.certified("tool:bead_create:/repos/bob", peers.bob),
  };
  const digestOf = ({ text }) => JSON.parse(JSON.parse(text).result.content[0].text).content_hash;

  assert.equal((await alice.write("before", certificates.alice)).status, 200);
  assert.equal((await bob.write("before", certificates.bob)).status, 200);
  const before = { alice: pageOf(await alice.disclosed(peers.alice)), bob: await bob.disclosed(peers.bob) };

  // Four clients write to alice, each its next as soon as its last is
  // answered, so when the eighth answer arrives three wait for one of theirs.
  // The kill comes then. The gateway in front answers a call she never
  // answered, and an answer it had begun to relay breaks off.
  const answered = [];
  let killed;
  const client = async (name) => {
    for (let i = 0; killed === undefined; i++) {
      const wrote = await alice.write(`${name}-${i}`, certificates.alice).catch((error) => error);
      if (wrote.status === 200) {
        if (answered.push(digestOf(wrote)) === 8) killed = alice.kill();
      } else {
        assert.ok(wrote.status === 502 || wrote instanceof BrokenAnswer, wrote.text ?? wrote);
        assert.notEqual(killed, undefined, `alice was not killed yet: ${wrote.text ?? wrote}`);
      }
    }
  };
  await Promise.all(["one", "two", "three", "four"].map(client));
  assert.deepEqual(await killed, { code: null, signal: "SIGKILL" });

  // Alice answers nothing, and bob answers as he did, and takes a write.
  assert.equal((await alice.disclosed(peers.alice)).status, 502);
  assert.deepEqual(await bob.disclosed(peers.bob), before.bob);
  assert.equal((await bob.write("while alice is down", certificates.bob)).status, 200);

  // Started again, alice discloses what she had, then what she answered since.
  await alice.restart();
  const after = pageOf(await alice.disclosed(peers.alice));
  assert.deepEqual(after.rows.slice(0, before.alice.rows.length), before.alice.rows);
  assert.deepEqual(after.rows.map(({ seq }) => seq), after.rows.map((_, i) => i + 1));
  assert.deepEqual(after.rows.map((row) => row.prev_self_ref), [null, ...after.rows.map((row) => row.content_hash)].slice(0, -1));
  const disclosed = new Set(after.rows.map((row) => row.content_hash));
  assert.deepEqual(answered.filter((digest) => !disclosed.has(digest)), []);
  // She lists each bead she answered, and none whose attestation she holds
  // nowhere, the ones she was killed over among them (ADR-0012, amended
  // 2026-12-26).
  const listed = new Set((await alice.listed()).map((bead) => bead.content_hash));
  assert.deepEqual(answered.filter((digest) => !listed.has(digest)), []);
  const owed = new Set([...disclosed, ...after.pending.map((row) => row.content_hash)]);
  assert.deepEqual([...listed].filter((digest) => !owed.has(digest)), []);
  assert.ok(after.counter.seq >= before.alice.counter.seq + answered.length, `alice admitted ${answered.length} calls she answered after her count was ${before.alice.counter.seq}, and it is ${after.counter.seq}`);

  // And the next request goes on from there: her chain, and the count of what she admitted.
  const next = await alice.write("after", certificates.alice);
  assert.equal(next.status, 200, next.text);
  const last = pageOf(await alice.disclosed(peers.alice));
  assert.deepEqual(last.rows.slice(0, -1), after.rows);
  assert.equal(last.rows.at(-1).content_hash, digestOf(next));
  const folded = `${after.counter.last_chain_hash}${after.counter.last_cert_fp}${next.nonce}${next.ts}`;
  assert.equal(last.counter.seq, after.counter.seq + 1);
  assert.equal(last.counter.last_chain_hash, createHash("sha256").update(folded).digest("hex"));
});

test("a call of rosary's rsry_bead_create is attested whether its caller waits or leaves, and a gateway killed while rosary works leaves what it was asked (ADR-0012, amended 2026-12-27)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "an-attested-call");
  mkdirSync(dir);
  const { run, start, certified } = await admitting(t, dir);

  // Rosary, as its pinned release takes and answers the call
  // (rosary:src/serve/handlers/mod.rs). It holds its answer to a call whose
  // title the test names: `has` settles once it has the call, and `answer`
  // lets it answer.
  const held = new Map();
  const holding = (title) => {
    const [has, may] = [Promise.withResolvers(), Promise.withResolvers()];
    held.set(title, { has, may });
    return { has: has.promise, answer: may.resolve };
  };
  const created = (title) => ({ content: [{ type: "text", text: JSON.stringify({ id: `rosary-${title}`, title, priority: 2, owner: null }, null, 2) }] });
  const refused = (text) => ({ content: [{ type: "text", text: `Error: ${text}` }], isError: true });
  const rosary = mcpServer(["rsry_bead_create"], async ({ arguments: { scope, repo_path, title } }) => {
    held.get(title)?.has.resolve();
    await held.get(title)?.may.promise;
    if (typeof scope !== "string" && typeof repo_path !== "string") return refused("scope or repo_path required");
    return typeof title === "string" ? created(title) : refused("title required");
  });
  const ROSARY_BUNDLE = await listening(t, rosary, join(dir, "ROSARY_BUNDLE.sock"));

  const peer = `sha256:${"a1".repeat(32)}`;
  const writer = await certified("tool:rsry_bead_create:*", peer);
  const reader = await certified(`disclosure:${encodeURIComponent(peer)}`, `sha256:${"a0".repeat(32)}`);
  const calling = (title) => signedMcpRequest({
    url: "http://localhost/mcp", tsMs: Date.now(), nonce: randomBytes(16), certB64: writer,
    method: "tools/call", params: { name: "rsry_bead_create", arguments: { scope: "repo:cloister", title } },
  });
  const answerTo = (title) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: created(title) });

  // What the peer's page says of its calls: each row's content type, the
  // title its request gave, and which bytes its digest is of.
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const told = async () => {
    const { rows, pending } = pageOf(await send(run.sockets[0], await signedRequest({
      method: "GET", url: `http://localhost/interlace/peers/${peer}`, tsMs: Date.now(), nonce: randomBytes(16), certB64: reader,
    })));
    assert.deepEqual(pending, []);
    return rows.map((row) => {
      const request = Buffer.from(row.request_b64, "base64");
      const { title } = JSON.parse(request.toString().split("\n").slice(4).join("\n")).params.arguments;
      const bytes = { [sha256(request)]: "what it asked", [sha256(answerTo(title))]: "what it was answered" };
      return [row.content_type, title, bytes[row.content_hash]];
    });
  };
  const asked = (title) => ["request/v1", title, "what it asked"];
  const answered = (title) => ["answer/v1", title, "what it was answered"];
  /** Send the call that gives `title`, and wait until rosary has it. */
  const withRosary = async (title) => {
    const call = holding(title);
    const caller = asking(run.sockets[0], await calling(title));
    caller.on("error", () => {}); // What it is told of an answer it leaves without, or that never comes.
    await call.has;
    return { caller, answer: call.answer };
  };

  let workerd = await start({ ROSARY_BUNDLE });
  try {
    const { status, text } = await send(run.sockets[0], await calling("waits"));
    assert.deepEqual([status, text], [200, answerTo("waits")]);
    const waits = [asked("waits"), answered("waits")];
    assert.deepEqual(await told(), waits);

    // The caller leaves while rosary works. The gateway hears that it has gone
    // before it answers the next request, and what was asked is on record.
    const left = await withRosary("leaves");
    await new Promise((gone) => left.caller.on("close", gone).destroy());
    assert.deepEqual(await told(), [...waits, asked("leaves")]);
    left.answer();
    const leaves = [...waits, asked("leaves"), answered("leaves")];
    const until = Date.now() + 10_000;
    while ((await told()).length < leaves.length && Date.now() < until) await delay(100);
    assert.deepEqual(await told(), leaves);

    // The gateway is killed while rosary works, and started again.
    const cut = await withRosary("is cut off");
    workerd.signal("SIGKILL");
    assert.deepEqual(await workerd.exited, { code: null, signal: "SIGKILL" });
    cut.answer();
    for (const socket of run.sockets) rmSync(socket, { force: true });
    workerd = await start({ ROSARY_BUNDLE });
    assert.deepEqual(await told(), [...leaves, asked("is cut off")]);
  } finally {
    for (const { may } of held.values()) may.resolve();
    await stopWorkerd(workerd);
  }
});

test("this checkout's gateway answers a caller with no lease as it should, notme's health among the answers", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "no-lease");
  mkdirSync(dir);
  const notme = createServer((req, res) => (req.url === "/health" ? res.end("ok") : res.writeHead(404).end()));
  const NOTME = await listening(t, notme, join(dir, "NOTME.sock"));
  const run = cluster(dir);
  const workerd = await serve(run, { NOTME });
  try {
    const asked = () => answersWithNoLease(`unix:${run.sockets[0]}`, DECLARATION);
    const all = (identity) => [
      { ok: true, line: "with no lease, GET /health is answered 200" },
      { ok: true, line: "with no lease, GET /.well-known/mcp-registry/v0.1/servers is answered 200" },
      identity,
      { ok: true, line: "with no lease, POST /mcp is answered 503" },
    ];
    assert.deepEqual(await asked(), all({ ok: true, line: "with no lease, GET /identity/health is answered 200" }));
    // The health it read is notme's: with notme gone, the gateway has none to relay.
    await new Promise((closed) => notme.close(closed));
    assert.deepEqual(await asked(), all({ ok: false, line: 'with no lease, GET /identity/health is answered 502 "bad gateway", not 200 saying "ok"' }));
  } finally {
    await stopWorkerd(workerd);
  }
});

/**
 * An MCP server with sessions, which speaks the version it is asked to, lists
 * a tool for each of `names`, and answers a call with the result `called`
 * makes of its params.
 */
function mcpServer(names, called = async () => ({ content: [] })) {
  const session = randomUUID();
  return createServer((req, res) => {
    let message = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (message += chunk));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(message);
      const answer = (result, headers) => {
        res.writeHead(200, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      };
      if (method === "initialize") {
        answer(
          { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "a stand-in", version: "0" } },
          { "mcp-session-id": session },
        );
      } else if (req.headers["mcp-session-id"] !== session) {
        res.writeHead(400).end();
      } else if (method === "tools/list") {
        answer({ tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) });
      } else if (method === "tools/call") {
        called(params).then(answer, (error) => res.destroy(error));
      } else {
        res.writeHead(202).end();
      }
    });
  });
}

/**
 * An MCP server as `mcpServer` makes one, but that it answers no message of the
 * method `method` until `answer` is called. `asked` counts those it got, and
 * `got` settles once it has `count` of them.
 */
function holding(method, names, count) {
  const [all, may] = [Promise.withResolvers(), Promise.withResolvers()];
  const server = mcpServer(names, async ({ name }) => ({ content: [{ type: "text", text: `${name} is answered` }] }));
  const held = { server, asked: 0, got: all.promise, answer: may.resolve };
  const [answered] = server.listeners("request");
  server.removeListener("request", answered).on("request", async (req, res) => {
    if (req.headers["mcp-method"] === method) {
      held.asked += 1;
      if (held.asked === count) all.resolve();
      await may.promise;
    }
    answered(req, res);
  });
  return held;
}

/**
 * What the gateway of a cluster directory (this checkout's own, unless `from`
 * names another) answers a caller that lists its tools: `listed`, to one a
 * lease admits, and `unsigned`, to one with no lease. Each MCP server its host
 * dials is a stand-in that lists the tools the directory's backends claim of
 * it. `declared` is every tool the directory declares.
 */
async function listing(t, name, from = REPO) {
  const dir = join(work, name);
  mkdirSync(dir);
  const declaration = JSON.parse(readFileSync(join(from, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8"));
  const { run, start, certified } = await admitting(t, dir, {}, declaration, from);
  const kinds = declaration.routes.flatMap(({ kind }) => kind.mcp?.backends ?? []).map(({ kind }) => kind);
  // Each server lists the tools its backends claim of it.
  const servers = Map.groupBy(kinds.flatMap(({ mcpProxy }) => mcpProxy ?? []), ({ serviceBinding }) => serviceBinding);
  const addresses = {};
  for (const [binding, proxies] of servers) {
    addresses[binding] = await listening(t, mcpServer([...new Set(proxies.flatMap(({ claims }) => claims))]), join(dir, `${binding}.sock`));
  }
  const declared = kinds.flatMap(({ durableObject, mcpProxy }) => [
    ...(durableObject?.tools ?? []).map(({ name }) => name),
    ...(mcpProxy?.claims ?? []).map((claim) => `${mcpProxy.stripPrefix ?? ""}${claim}`),
  ]);
  const workerd = await start(addresses);
  const url = "http://localhost/mcp";
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  try {
    const listed = await send(run.sockets[0], await signedRequest({ url, body, tsMs: Date.now(), certB64: await certified("*") }));
    assert.equal(listed.status, 200, listed.text);
    const unsigned = await send(run.sockets[0], { body, request: new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body }) });
    return {
      listed: JSON.parse(listed.text).result.tools.map((tool) => tool.name).sort(),
      declared: declared.sort(),
      unsigned: [unsigned.status, JSON.parse(unsigned.text).error.code],
    };
  } finally {
    await stopWorkerd(workerd);
  }
}

test("a caller a lease admits is listed every tool this checkout declares, from each MCP server its gateway's host dials, and one with no lease is refused (ADR-0015, ADR-0053, ADR-0075 §14)", { timeout: 180_000 }, async (t) => {
  const { listed, declared, unsigned } = await listing(t, "listing");
  assert.deepEqual(listed, declared);
  assert.deepEqual(unsigned, [401, -32001]);
});

// The recipes that run an authority. A scaffold declares no authority's key, so
// it admits no call until its operator gives it one, as the run here does.
for (const recipe of ["agent-cluster", "rosary-dev"]) {
  test(`the gateway ${recipe} declares, given its authority's key, lists every tool the recipe's inputs name to a caller a lease admits`, { timeout: 180_000 }, async (t) => {
    const { listed, declared, unsigned } = await listing(t, recipe, join(REPO, "recipes", recipe));
    assert.deepEqual(listed, declared);
    assert.deepEqual(unsigned, [401, -32001]);
    for (const tool of ["mache_get_overview", "rsry_bead_create"]) assert.ok(listed.includes(tool), tool);
  });
}

test("the tools of a server whose server.json names none are listed under its input's name, and a call of one reaches the server by its own (ADR-0026, amended 2026-12-27)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "plain");
  const declared = join(dir, "declared");
  mkdirSync(declared, { recursive: true });
  const plain = join(dir, "server.json");
  writeFileSync(plain, JSON.stringify({ name: "io.github.acme/crumb", version: "1.0.0", remotes: [{ type: "streamable-http" }] }));
  writeFileSync(join(declared, "cluster.toml"), editToml(readFileSync(join(REPO, "cluster.toml"), "utf8"), (doc) => {
    // This checkout's gateway, with crumb its one input. The other inputs, and
    // the tools it attests the calls of, are another cluster's.
    doc.inputs = { crumb: { ref: pathToFileURL(plain).href, version: "1.0.0", serviceBinding: "CRUMB_MCP" } };
    delete doc.routes.find(({ path }) => path === "/mcp").mcp.attests;
  }));
  const said = [];
  t.mock.method(console, "warn", (line) => said.push(line));
  await resolveClusterInputs({ root: declared, fetchImpl: () => assert.fail("a file is not fetched"), log: () => {}, errLog: () => {} });
  assert.deepEqual(said.filter((line) => line.includes("input crumb")).length, 1);
  await generateClusterArtifacts({ root: declared, env: {}, warn: () => {} });

  const asked = [];
  const declaration = JSON.parse(readFileSync(join(declared, GATEWAY_DIRECTORY, GATEWAY_FILES.declaration), "utf8"));
  const { run, start, certified } = await admitting(t, dir, {}, declaration, declared);
  const CRUMB_MCP = await listening(t, mcpServer(["get", "crumb_get"], async (params) => {
    asked.push(params);
    return { content: [{ type: "text", text: `${params.name} is answered` }] };
  }), join(dir, "crumb.sock"));
  const workerd = await start({ CRUMB_MCP });
  try {
    const certB64 = await certified("*");
    const ask = async (method, params) => {
      const { text } = await send(run.sockets[0], await signedMcpRequest({ url: "http://localhost/mcp", tsMs: Date.now(), nonce: randomBytes(16), certB64, method, params }));
      return JSON.parse(text).result;
    };
    const { tools } = await ask("tools/list", {});
    assert.deepEqual(tools.map(({ name }) => name).filter((name) => name.startsWith("crumb_")).sort(), ["crumb_crumb_get", "crumb_get"]);
    for (const [name, own] of [["crumb_get", "get"], ["crumb_crumb_get", "crumb_get"]]) {
      assert.deepEqual((await ask("tools/call", { name, arguments: {} })).content, [{ type: "text", text: `${own} is answered` }], name);
    }
    assert.deepEqual(asked.map(({ name }) => name), ["get", "crumb_get"]);
  } finally {
    await stopWorkerd(workerd);
  }
});

test("a client that leaves while an MCP server is asked what every client needs keeps no other client waiting (ADR-0006, amended 2026-12-31)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "a-client-that-leaves");
  mkdirSync(dir);
  const { run, start, certified } = await admitting(t, dir);
  const proxies = DECLARATION.routes.flatMap(({ kind }) => kind.mcp?.backends ?? []).flatMap(({ kind }) => kind.mcpProxy ?? []);
  const asks = (binding, method) => {
    const its = proxies.filter(({ serviceBinding }) => serviceBinding === binding);
    return holding(method, its.flatMap(({ claims }) => claims), its.length);
  };
  // What each server is asked when the client leaves: to open a session for its
  // call, to open one for its listing, and to list its tools.
  const [hours, mache, rosary] = [asks("CANONICAL_HOURS_MCP", "initialize"), asks("MACHE_MCP", "initialize"), asks("ROSARY_BUNDLE", "tools/list")];
  const servers = { CANONICAL_HOURS_MCP: hours, MACHE_MCP: mache, ROSARY_BUNDLE: rosary, LSP_MCP: asks("LSP_MCP") };
  const addresses = {};
  for (const [binding, { server }] of Object.entries(servers)) addresses[binding] = await listening(t, server, join(dir, `${binding}.sock`));

  const [socket] = run.sockets;
  const certB64 = await certified("*");
  const ask = async (method, params) =>
    asking(socket, await signedMcpRequest({ url: "http://localhost/mcp", tsMs: Date.now(), nonce: randomBytes(16), certB64, method, params }));
  const workerd = await start(addresses);
  /**
   * What a client is answered that asks what another, which has left, asked
   * before it. The servers `asked` had that one's messages and answer once it
   * has gone.
   */
  const next = async (method, params, ...asked) => {
    const leaving = await ask(method, params);
    leaving.on("error", () => {}); // It is told that it left before its answer.
    await Promise.all(asked.map(({ got }) => got));
    const messages = asked.map((server) => server.asked);
    await new Promise((gone) => leaving.on("close", gone).destroy());
    // The gateway hears that it has gone before it answers what comes after.
    assert.equal((await getAs(socket, "/health", "localhost")).status, 200);
    const staying = await ask(method, params);
    for (const { answer } of asked) answer();
    try {
      const answered = wholeAnswer(staying).then(({ text }) => JSON.parse(text).result);
      return await Promise.race([answered, delay(20_000, "no answer in 20 s")]);
    } finally {
      staying.destroy();
      // Each was asked once: what the first client's request asked went on.
      assert.deepEqual(asked.map((server) => server.asked), messages);
    }
  };
  try {
    const [claim] = proxies.find(({ serviceBinding }) => serviceBinding === "CANONICAL_HOURS_MCP").claims;
    assert.deepEqual(await next("tools/call", { name: claim, arguments: {} }, hours), { content: [{ type: "text", text: `${claim} is answered` }] });
    const listed = await next("tools/list", {}, mache, rosary);
    const names = listed.tools?.map(({ name }) => name) ?? listed;
    for (const { stripPrefix = "", claims } of proxies) for (const name of claims) assert.ok(names.includes(`${stripPrefix}${name}`), `${stripPrefix}${name} of ${names}`);
  } finally {
    await stopWorkerd(workerd);
  }
});

test("a tool's request for input reaches the client that called it, and the client's answer the tool, over two runs of the gateway (ADR-0015, amended 2026-12-26)", { timeout: 180_000 }, async (t) => {
  const dir = join(work, "input");
  mkdirSync(dir);
  // This checkout's gateway with one of its upstreams on MCP 2026-07-28.
  const REVISION = "2026-07-28";
  const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
  const declaration = structuredClone(DECLARATION);
  const proxies = declaration.routes.flatMap(({ kind }) => kind.mcp?.backends ?? []).flatMap(({ kind }) => kind.mcpProxy ?? [])
    .filter(({ serviceBinding }) => serviceBinding === "MACHE_MCP");
  for (const proxy of proxies) proxy.protocolMode = "next";
  const [{ stripPrefix, claims: [claim] }] = proxies;

  // The upstream's one tool asks for the client's roots, and ends once it is
  // brought the state it gave.
  const WHERE = { where: { method: "roots/list" } };
  const ROOTS = { where: { roots: [{ uri: "file:///work" }] } };
  const STATE = 'step 1 of "π".';
  const asked = [];
  const upstream = createServer((req, res) => {
    let message = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (message += chunk));
    req.on("end", () => {
      const { id, method, params: { name, inputResponses, requestState, _meta } = {} } = JSON.parse(message);
      asked.push({ method, tool: name, inputResponses, requestState });
      const answer = _meta?.[CAPABILITIES]?.roots === undefined
        ? { error: { code: -32021, message: "where is the work?", data: { requiredCapabilities: { roots: {} } } } }
        : requestState === undefined
          ? { result: { resultType: "input_required", inputRequests: WHERE, requestState: STATE } }
          : { result: { resultType: "complete", content: [{ type: "text", text: "done" }] } };
      res.writeHead("error" in answer ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  const MACHE_MCP = await listening(t, upstream, join(dir, "MACHE_MCP.sock"));

  const { run, start, certified } = await admitting(t, dir, {}, declaration);
  const [alice, bob] = await Promise.all(["sha256:alice", "sha256:bob"].map((peer) => certified("*", peer)));
  /** The gateway's answer to a call of the tool by a client that declares `capabilities` and brings `brings`. */
  const call = async (certB64, capabilities, brings = {}) => {
    const params = {
      name: `${stripPrefix}${claim}`, ...brings,
      _meta: { "io.modelcontextprotocol/protocolVersion": REVISION, [CAPABILITIES]: capabilities },
    };
    const { status, text } = await send(run.sockets[0], await signedRequest({
      url: "http://localhost/mcp",
      body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })),
      tsMs: Date.now(), nonce: randomBytes(16), certB64, headers: { "mcp-protocol-version": REVISION },
    }));
    return { status, ...JSON.parse(text) };
  };

  let workerd = await start({ MACHE_MCP });
  let given;
  try {
    const { status, error } = await call(alice, {});
    assert.deepEqual({ status, error }, {
      status: 400, error: { code: -32021, message: "upstream refused the call: where is the work?", data: { requiredCapabilities: { roots: {} } } },
    });
    const { result } = await call(alice, { roots: {} });
    assert.deepEqual([result?.resultType, result?.inputRequests], ["input_required", WHERE]);
    given = result.requestState;
    assert.equal(given.slice(44), STATE);
  } finally {
    await stopWorkerd(workerd);
  }

  // The gateway kept nothing of the call but the key of the state's seal,
  // which its store has when it starts again.
  for (const socket of run.sockets) rmSync(socket, { force: true });
  workerd = await start({ MACHE_MCP });
  try {
    const brings = { inputResponses: ROOTS, requestState: given };
    const { error } = await call(bob, { roots: {} }, brings);
    assert.deepEqual(error, { code: -32602, message: "Invalid params: params.requestState is not one the gateway gave this client for this tool" });
    const { result } = await call(alice, { roots: {} }, brings);
    assert.deepEqual([result?.resultType, result?.content], ["complete", [{ type: "text", text: "done" }]]);
  } finally {
    await stopWorkerd(workerd);
  }
  const none = { inputResponses: undefined, requestState: undefined };
  assert.deepEqual(asked, [none, none, { inputResponses: ROOTS, requestState: STATE }].map((brought) => ({ method: "tools/call", tool: claim, ...brought })));
});

test("a call of a tool behind a companion reaches the companion its backend names, in a cluster that declares what the companion's page shows (ADR-0005, amended 2026-12-27)", { timeout: 180_000 }, async (t) => {
  // The page's three blocks: the bundles and their connections, the env row
  // of the gateway's host, and the backend. Each is added to this checkout's
  // cluster.toml, and the CLI renders the directory.
  const [added, row, route] = codeBlocks(readFileSync(join(REPO, "docs/tenants/notme-proxy-mcp.md"), "utf8"), "toml").map((block) => parseToml(block));
  const [companion] = row.bundles.external.env;
  const [{ udsForward }] = route.routes.mcp.backends;
  const dir = join(work, "companion");
  const declared = join(dir, "declared");
  mkdirSync(declared, { recursive: true });
  const authority = await testAuthority();
  const root = { name: "INTERLACE_ROOT_PUBKEY", value: authority.masterPubkeyB64Std };
  writeFileSync(join(declared, "cluster.toml"), editToml(readFileSync(join(REPO, "cluster.toml"), "utf8"), (doc) => {
    bundleIn(doc, "cloister-router").external.env.push(companion, root);
    doc.bundles.push(...added.bundles);
    doc.connections.push(...added.connections);
    doc.routes.find(({ path }) => path === "/mcp").mcp.backends.push(...route.routes.mcp.backends);
  }));
  cpSync(join(REPO, "cluster.lock.toml"), join(declared, "cluster.lock.toml"));
  await generateClusterArtifacts({ root: declared, warn: () => {} });
  // The socket the backend names is in a directory the companion is given.
  const { services } = readCompose(readFileSync(join(declared, "cluster.compose.yaml"), "utf8"));
  assert.ok(services[added.bundles[0].name].volumes.some((volume) => volume.endsWith(`:${dirname(udsForward.socketPath)}`)), JSON.stringify(services[added.bundles[0].name].volumes));

  const asked = [];
  const NOTME = await listening(t, givingOut(authority), join(dir, "NOTME.sock"));
  const address = await listening(t, createServer(async (req, res) => {
    const call = decodeToolCall(new Uint8Array(Buffer.concat(await Array.fromAsync(req))));
    asked.push({ ...call, argumentsJson: new TextDecoder().decode(call.argumentsJson), transport: req.headers["x-cloister-transport"], socket: req.headers["x-cloister-socket-path"] });
    res.end(encodeToolResult({ content: [{ kind: "text", text: "a crumb" }], isError: false }));
  }), join(dir, "companion.sock"));

  const [{ name: tool }] = udsForward.tools;
  const run = cluster(dir, declared);
  const workerd = await serve(run, { NOTME, [companion.name]: address }, { ...process.env, [root.name]: root.value });
  try {
    const { text } = await send(run.sockets[0], await signedMcpRequest({
      url: "http://localhost/mcp", tsMs: Date.now(), certB64: await authority.mint({ scope: `tool:${tool}:*` }, windowAt(Date.now(), 300)),
      method: "tools/call", params: { name: tool, arguments: { id: "7" } },
    }));
    assert.deepEqual(JSON.parse(text), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "a crumb" }] } });
    assert.deepEqual(asked, [{ upstreamId: "crumb", toolName: tool, argumentsJson: '{"id":"7"}', transport: "uds", socket: udsForward.socketPath }]);
  } finally {
    await stopWorkerd(workerd);
  }
});

test("the gateway stops at start when its host is not given the authorities, or is given what no placement writes (§18)", { timeout: 180_000 }, async () => {
  const { root } = stagedCode();
  const { [GATEWAY_BINDINGS.authorities]: _, ...unset } = process.env;
  const runs = [
    ["unset", unset, "CLOISTER_AUTHORITIES is not set in the environment of the gateway's host"],
    ["not JSON", { ...unset, [GATEWAY_BINDINGS.authorities]: "notme:8788" }, "CLOISTER_AUTHORITIES is not JSON"],
    ["an array", { ...unset, [GATEWAY_BINDINGS.authorities]: "[]" }, "CLOISTER_AUTHORITIES is an array"],
    ["an authority as no URL writes it", hostEnvironment({ NOTME: "Notme:80" }, unset), 'CLOISTER_AUTHORITIES gives binding "NOTME" something that is not an authority'],
  ];
  for (const [i, [label, env, says]] of runs.entries()) {
    const dir = join(work, `no-authorities-${i}`);
    mkdirSync(dir);
    const run = cluster(dir);
    const { code, output } = await runToExit([...imageArgs(root, run.config), ...run.flags], { env });
    assert.equal(code, 1, `${label}: ${output}`);
    assert.ok(output.includes(says), `${label}: ${output}`);
    // The message names no value it was given.
    if (label === "an authority as no URL writes it") assert.ok(!output.includes("Notme:80"), output);
  }
});

test("the gateway stops at start on a config rendered from another template, naming both (§6)", { timeout: 180_000 }, async () => {
  const { root } = stagedCode();
  const dir = join(work, "other-template");
  mkdirSync(dir);
  const run = cluster(dir);
  const edited = `${TEMPLATE}# an edit after the image was built\n`;
  const parsed = await parseTomlToCluster(readFileSync(join(REPO, "cluster.toml"), "utf8"));
  writeFileSync(run.config, renderGatewayConfig(edited, parsed, DECLARATION));
  const { code, output } = await runToExit([...imageArgs(root, run.config), ...run.flags]);
  assert.equal(code, 1, output);
  assert.ok(output.includes(`rendered from template ${templateDigest(edited)}`), output);
  assert.ok(output.includes(`built from template ${templateDigest(TEMPLATE)}`), output);
});

test("the gateway stops at start on a declaration its schema does not admit, and says where and what is wrong (§3)", { timeout: 180_000 }, async () => {
  const { root } = stagedCode();
  const dir = join(work, "other-shape");
  mkdirSync(dir);
  const run = cluster(dir);
  writeFileSync(join(run.mount, GATEWAY_FILES.declaration), JSON.stringify({ ...DECLARATION, metadata: { ...DECLARATION.metadata, name: 7 } }));
  const { code, output } = await runToExit([...imageArgs(root, run.config), ...run.flags], { env: hostEnvironment() });
  assert.equal(code, 1, output);
  // What is wrong is zod's to say, in the words the build keeps.
  assert.ok(output.includes("the gateway's declaration is not a Cloister.Gateway (manifest/cloister.capnp) at metadata.name: Invalid input: expected string, received number"), output);
});

test("the gateway stops at start on a config no render wrote, which gives its Worker no declaration", { timeout: 180_000 }, async () => {
  const { root } = stagedCode();
  const dir = join(work, "by-hand");
  mkdirSync(join(dir, "store"), { recursive: true });
  // The image's code, and none of the bindings the render writes.
  const config = join(dir, "config.capnp");
  writeFileSync(
    config,
    `using Workerd = import "/workerd/workerd.capnp";
using Code = import "${CODE_IMPORT}";

const config :Workerd.Config = (
  services = [
    ( name = "${GATEWAY_WORKER}",
      worker = (
        modules = Code.modules,
        compatibilityDate = Code.compatibilityDate,
        compatibilityFlags = Code.compatibilityFlags,
        durableObjectNamespaces = Code.durableObjectNamespaces,
        durableObjectStorage = (localDisk = "store"),
      ),
    ),
    ( name = "store", disk = ( path = "${join(dir, "store")}", writable = true ) ),
  ],
  sockets = [ ( name = "http", address = "unix:${join(dir, "http.sock")}", http = (), service = "${GATEWAY_WORKER}" ) ],
);
`,
  );
  const { code, output } = await runToExit(imageArgs(root, config));
  assert.equal(code, 1, output);
  assert.ok(output.includes(`gives its Worker no ${GATEWAY_BINDINGS.declaration}`), output);
});
