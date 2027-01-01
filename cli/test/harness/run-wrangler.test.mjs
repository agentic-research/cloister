// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A `wrangler dev` started as a run starts one (ADR-0042, amended 2026-12-23):
// the checkout's wrangler, by its bin with this Node (`wranglerBin`), given the
// environment the run states for it (`wranglerEnvironment`) from an operator's
// environment of the test's own, on a Worker of the test's own. It serves the
// Worker, keeps Miniflare's files in the run's temporary directory and records
// the Worker in the run's dev registry; and nothing the operator's environment
// holds besides reaches it, or the workerd it starts. The Worker reaches a
// server on the host's loopback address, as the run's gateway reaches the
// run's receipt signer (cli/lib/harness/receipt-signer.mjs). The environment's
// exact values are held in cli/test/harness/environment.test.mjs. Named a port
// something holds, it serves nowhere and ends, which is why a run names each
// of its own its port. Told where to listen, it listens there alone, whatever
// the Worker's config says, which is why a run tells each companion Worker,
// whose config is another repository's (ADR-0078 §5, amended 2026-12-26). And
// with the environment a run states its port answers as the Worker alone, and
// no record of its requests is kept, where wrangler left to itself serves its
// explorer there too, and keeps what the explorer shows (ADR-0042, amended
// twice 2027-01-01).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { stopGroup } from "../../lib/child-processes.mjs";
import { wranglerBin } from "../../lib/dev/wrangler-bin.mjs";
import { listenArgs } from "../../lib/dev/wrangler-listen.mjs";
import { wranglerEnvironment } from "../../lib/harness/environment.mjs";
import { anotherAddress, freePort, freePorts } from "../cluster/free-ports.mjs";
import { eventually } from "../fixtures/stand-ins.mjs";

/** This checkout, whose wrangler a run starts. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** The Worker's name, which its dev registry records. */
const WORKER = "run-wrangler-fixture";

/**
 * The body `url` answers with, once it answers, within `ms`, or null when the
 * process `ended` first.
 *
 * @param {string} url
 * @param {number} ms
 * @param {() => boolean} ended
 */
async function firstAnswer(url, ms, ended) {
  const until = Date.now() + ms;
  while (Date.now() < until && !ended()) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return { status: answer.status, body: await answer.text() };
    } catch {
      await new Promise((done) => setTimeout(done, 200));
    }
  }
  return null;
}

/**
 * The pids of the processes in process group `pgid` whose command is `comm`,
 * read from /proc.
 *
 * @param {number} pgid
 * @param {string} comm
 */
function groupProcesses(pgid, comm) {
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).filter((pid) => {
    try {
      // The fields after the command, which is parenthesised and may hold spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(fields[2]) === pgid && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === comm;
    } catch {
      return false; // it ended while the listing was read
    }
  });
}

/** The names a process's environment holds (never their values). */
function environmentNamesOf(/** @type {string} */ pid) {
  return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((entry) => entry.slice(0, entry.indexOf("=")));
}

/** A Worker of the test's own, a home, and the directories a run gives its wranglers, beneath one the caller removes. */
function runDirectories() {
  const installed = wranglerBin(REPO);
  assert.ok(installed, "the checkout has a wrangler installed");
  const dir = mkdtempSync(join(tmpdir(), "run-wrangler-"));
  const home = join(dir, "home");
  const worker = join(dir, "worker");
  const dirs = { tmpDir: join(dir, "run", "tmp"), registryDir: join(dir, "run", "registry") };
  for (const made of [home, worker, dirs.tmpDir, dirs.registryDir]) mkdirSync(made, { recursive: true });
  writeFileSync(join(worker, "wrangler.toml"), [
    `name = "${WORKER}"`, 'main = "index.mjs"', 'compatibility_date = "2025-01-01"', "send_metrics = false", "",
  ].join("\n"));
  // It answers with the names of the bindings it is given, or, asked for
  // `?to=<url>`, with what that URL answers.
  writeFileSync(join(worker, "index.mjs"), [
    "export default {",
    "  async fetch(request, env) {",
    "    const to = new URL(request.url).searchParams.get(\"to\");",
    "    return to === null ? Response.json(Object.keys(env)) : new Response(await (await fetch(to)).text());",
    "  },",
    "};",
    "",
  ].join("\n"));
  // The update check's answer, as recent: were it asked, it asks no registry.
  mkdirSync(join(dirs.tmpDir, "update-check"));
  writeFileSync(join(dirs.tmpDir, "update-check", "wrangler-latest.json"),
    JSON.stringify({ latest: installed.version, lastUpdate: Date.now() }));
  return { installed, dir, home, worker, dirs };
}

test("a run's wrangler dev serves its Worker with the environment the run states, keeps its files in the run's directories, and holds nothing else of the operator's", async (t) => {
  const { installed, dir, home, worker, dirs } = runDirectories();
  // A server on the host's loopback address, as a run's receipt signer listens.
  const loopbackAsked = [];
  const loopback = createHttpServer((request, response) => {
    loopbackAsked.push(request.url);
    response.end("reached");
  });
  await new Promise((done) => loopback.listen(0, "127.0.0.1", () => done(undefined)));
  t.after(() => new Promise((done) => {
    loopback.close(() => done(undefined));
    loopback.closeAllConnections();
  }));
  const loopbackPort = /** @type {import("node:net").AddressInfo} */ (loopback.address()).port;
  // Loaded by any Node that NODE_OPTIONS reaches, which then leaves a mark.
  const preload = join(dir, "preload.cjs");
  const marked = join(dir, "node-options-reached");
  writeFileSync(preload, `require("node:fs").writeFileSync(${JSON.stringify(marked)}, "");\n`);
  const configDump = join(dir, "workerd-config.txt");

  const operatorEnv = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    FAKE_SECRET: "fixture-not-a-secret",
    FAKE_TOKEN: "fixture-not-a-token",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
    MINIFLARE_WORKERD_CONFIG_DEBUG: configDump,
    NODE_OPTIONS: `--require ${preload}`,
    WRANGLER_REGISTRY_PATH: join(dir, "operator-registry"),
    TMPDIR: join(dir, "operator-tmp"),
  };
  const env = wranglerEnvironment(operatorEnv, dirs);
  // What would send a request off this machine is turned off before anything
  // starts: the `cf` object's fetch, the banner's update check, metrics and
  // error reports.
  for (const [name, value] of Object.entries({
    CLOUDFLARE_CF_FETCH_ENABLED: "false", WRANGLER_HIDE_BANNER: "true",
    WRANGLER_SEND_METRICS: "false", WRANGLER_SEND_ERROR_REPORTS: "false",
  })) assert.equal(env[name], value, name);

  const port = await freePort();
  const inspectorPort = await freePort();
  const child = spawn(process.execPath, [
    installed.bin, "dev", "--config", join(worker, "wrangler.toml"),
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspectorPort),
  ], { cwd: worker, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  let exited = false;
  child.once("exit", () => { exited = true; });
  // Stopped as a run stops what it started, if the test ends first.
  t.after(async () => {
    await stopGroup(child);
    rmSync(dir, { recursive: true, force: true });
  });

  const answer = await firstAnswer(`http://127.0.0.1:${port}/`, 90_000, () => exited);
  assert.ok(answer, `wrangler dev served the Worker:\n${output}`);
  assert.deepEqual(answer, { status: 200, body: "[]" }, "the Worker is given no binding, and no variable of the process");
  // Miniflare's network for a Worker allows private addresses, which workerd
  // reads as a superset of local ones, so the loopback address is reached.
  const reached = await fetch(
    `http://127.0.0.1:${port}/?to=${encodeURIComponent(`http://127.0.0.1:${loopbackPort}/receipt-facts`)}`,
    { signal: AbortSignal.timeout(10_000) },
  );
  assert.deepEqual({ status: reached.status, body: await reached.text() }, { status: 200, body: "reached" });
  assert.deepEqual(loopbackAsked, ["/receipt-facts"]);

  // The run's directories, and no other.
  assert.deepEqual(readdirSync(dirs.registryDir), [WORKER], "the run's dev registry records the Worker");
  assert.ok(readdirSync(dirs.tmpDir).some((entry) => entry.startsWith("miniflare-")), "Miniflare keeps its files in the run's temporary directory");
  assert.equal(existsSync(operatorEnv.WRANGLER_REGISTRY_PATH), false, "no other registry");
  assert.equal(existsSync(operatorEnv.TMPDIR), false, "no other temporary directory");
  assert.equal(existsSync(configDump), false, "Miniflare wrote no copy of the config it started workerd with");
  assert.equal(existsSync(marked), false, "NODE_OPTIONS reached no Node");
  assert.equal(output.includes("\u26C5"), false, "no banner, so no update check");
  // wrangler keeps its configuration under the home, and writes no log there.
  assert.equal(existsSync(join(home, ".config", ".wrangler", "logs")), false, "no log file");

  if (process.platform === "linux") {
    // Each workerd Miniflare starts, the Worker's and the one wrangler serves
    // it through, is given Miniflare's environment and its own settings.
    const workerds = groupProcesses(child.pid, "workerd");
    assert.notDeepEqual(workerds, [], "a workerd in the wrangler's group");
    for (const pid of workerds) {
      const names = environmentNamesOf(pid);
      assert.deepEqual(names.filter((name) => Object.hasOwn(operatorEnv, name) && !Object.hasOwn(env, name)), [],
        "workerd holds no variable of the operator's the run does not state");
    }
  }

  // It ends on the run's stop, within the grace a run gives it.
  assert.equal(await stopGroup(child), "ended");
});

test("a Worker's port answers as the Worker alone under the environment a run states, and wrangler keeps no record of its requests, where it does both when it is asked to", async (t) => {
  const { installed, dir, home, worker, dirs } = runDirectories();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Where wrangler serves its explorer, and where it keeps what the explorer
  // shows of past requests. The Worker answers every path it is asked for alike.
  const explorer = "/cdn-cgi/local/explorer/";
  const record = join(worker, ".wrangler", "state", "v3", "observability");
  const asked = "asked-of-the-worker";
  // lint-allow-rawparse: each file of the record is looked through for one text, whatever its format.
  const recorded = () => readdirSync(record, { recursive: true, withFileTypes: true })
    .some((entry) => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(asked));
  /** What a `wrangler dev` started with `env` answers at the explorer's path, once the Worker has answered and `seen` has settled. */
  const answer = async (/** @type {Record<string, string>} */ env, seen = async () => {}) => {
    const [port, inspectorPort] = await freePorts(2);
    const child = spawn(process.execPath, [
      installed.bin, "dev", "--config", join(worker, "wrangler.toml"),
      "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspectorPort),
    ], { cwd: worker, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    let exited = false;
    child.once("exit", () => { exited = true; });
    try {
      assert.ok(await firstAnswer(`http://127.0.0.1:${port}/?${asked}`, 90_000, () => exited), `wrangler dev served the Worker:\n${output}`);
      const response = await fetch(`http://127.0.0.1:${port}${explorer}`, { signal: AbortSignal.timeout(10_000) });
      const body = await response.text();
      await seen();
      return { type: response.headers.get("content-type"), body };
    } finally {
      await stopGroup(child);
    }
  };

  // The operator's shell asks for both, and a run hands that on to none.
  const env = wranglerEnvironment({ HOME: home, PATH: process.env.PATH ?? "", X_LOCAL_EXPLORER: "true", X_LOCAL_OBSERVABILITY: "true" }, dirs);
  assert.deepEqual(await answer(env), { type: "application/json", body: "[]" });
  assert.equal(existsSync(record), false);

  // The control: the same wrangler, asked to, serves its page and keeps the URL.
  const { type } = await answer({ ...env, X_LOCAL_EXPLORER: "true", X_LOCAL_OBSERVABILITY: "true" },
    async () => { await eventually(recorded, () => `wrangler ${installed.version} keeps what it was asked for somewhere else than in ${record}, or reads another variable`, 30_000); });
  assert.match(type ?? "", /^text\/html/, `wrangler ${installed.version} serves its explorer somewhere else than at ${explorer}, or reads another variable`);
});

test("a wrangler dev named a port something holds serves nowhere, says which address it could not bind, and ends", async (t) => {
  const { installed, dir, home, worker, dirs } = runDirectories();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The port is held by a server that answers nothing: a run's health check
  // would ask it in the gateway's place.
  const holder = createServer();
  await new Promise((done, fail) => { holder.once("error", fail); holder.listen(0, "127.0.0.1", () => done(undefined)); });
  t.after(() => holder.close());
  const { port } = /** @type {import("node:net").AddressInfo} */ (holder.address());
  const child = spawn(process.execPath, [
    installed.bin, "dev", "--config", join(worker, "wrangler.toml"),
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()),
  ], { cwd: worker, env: wranglerEnvironment({ HOME: home, PATH: process.env.PATH ?? "" }, dirs), stdio: ["ignore", "pipe", "pipe"], detached: true });
  t.after(() => stopGroup(child));
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const [code, signal] = await once(child, "close", { signal: AbortSignal.timeout(90_000) });
  assert.deepEqual({ code, signal }, { code: 1, signal: null }, output);
  assert.ok(output.includes(`Address already in use (127.0.0.1:${port})`), output);
  assert.equal(output.includes("Ready on"), false, output);
});

test("a Worker whose config moves it and its debugger to another address of this host listens at 127.0.0.1 alone when it is told to, as a run tells each companion", async (t) => {
  const { installed, dir, home, worker, dirs } = runDirectories();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A Mac on no network has one beside 127.0.0.1: its loopback's `::1`.
  const elsewhere = await anotherAddress() ?? "::1";
  const config = join(worker, "wrangler.toml");
  appendFileSync(config, `[dev]\nip = "${elsewhere}"\ninspector_ip = "${elsewhere}"\n`);
  const url = (/** @type {string} */ host, /** @type {number} */ port, path = "/") =>
    `http://${isIPv6(host) ? `[${host}]` : host}:${port}${path}`;
  /** The status `at` answers with, or the code of what kept it from answering. */
  const asked = (/** @type {string} */ at) => fetch(at, { signal: AbortSignal.timeout(5_000) })
    .then(({ status }) => status, (error) => error.cause?.code ?? error.name);

  // Told nothing, the Worker and its debugger listen where the config says. Told
  // where, both listen there. Whichever address answers first, that is where: the
  // ports are the test's own at both, so nothing but this wrangler answers there.
  for (const [told, at, notAt] of /** @type {[string[], string, string][]} */ ([
    [[], elsewhere, "127.0.0.1"],
    [listenArgs(installed.version), "127.0.0.1", elsewhere],
  ])) {
    const [port, inspectorPort] = await freePorts(2);
    const child = spawn(process.execPath, [
      installed.bin, "dev", "--config", config, ...told, "--port", String(port), "--inspector-port", String(inspectorPort),
    ], { cwd: worker, env: wranglerEnvironment({ HOME: home, PATH: process.env.PATH ?? "" }, dirs), stdio: ["ignore", "pipe", "pipe"], detached: true });
    t.after(() => stopGroup(child));
    let output = `told ${told.join(" ") || "nothing"}\n`;
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    let exited = false;
    child.once("exit", () => { exited = true; });
    const answer = async (/** @type {string} */ host) => ({ host, ...await firstAnswer(url(host, port), 90_000, () => exited) });
    assert.deepEqual(await Promise.race([answer(at), answer(notAt)]), { host: at, status: 200, body: "[]" }, output);
    assert.deepEqual({
      itsDebugger: await asked(url(at, inspectorPort, "/json/version")),
      elsewhere: [await asked(url(notAt, port)), await asked(url(notAt, inspectorPort, "/json/version"))],
    }, { itsDebugger: 200, elsewhere: ["ECONNREFUSED", "ECONNREFUSED"] }, output);
    assert.equal(await stopGroup(child), "ended");
  }
});
