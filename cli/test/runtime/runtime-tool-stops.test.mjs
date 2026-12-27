// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The commands that wait on a program to its end (docs/ARCHITECTURE.md, "A
// run owns its processes"): `runtime import` (the host runtime's
// `import-oci`, either form), `runtime install` and `cloister install`
// (pnpm's install of the dependencies, cargo, the worker's download, the host
// runtime's `provision-cas`, the installed command's checks), and `artifacts
// pull` (the container runtime's pulls). Each program runs in a process group
// of its own, which the first request to stop ends, and the command ends with
// the request's status, having recorded nothing; cloister then ends by the
// signal that asked (`endWith`, cli/lib/child-processes.mjs). Real processes:
// cli/test/fixtures/fake-tool.mjs stands in for each
// program and starts a helper in its group, as cargo starts rustc. A request
// to stop comes from an emitter that stands in for the process's signals,
// except where cloister itself is started and sent one. Each wait on the code
// under test is bounded (`within`), and what a stand-in started is ended
// after its test, however the test ended.
//
// Run with: node --test cli/test/runtime/runtime-tool-stops.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { InstallError, installDependencies, main as installMain } from "../../commands/install.mjs";
import { main as pullMain } from "../../commands/artifacts-pull.mjs";
import { main as runtimeMain } from "../../commands/runtime.mjs";
import { StopRequested } from "../../lib/child-processes.mjs";
import { resolveInstallLayout } from "../../lib/install-layout.mjs";
import {
  CompatibilityRuntimeError,
  runHostRuntime,
  waitForCompatibilityJson,
} from "../../lib/runtime/compatibility-client.mjs";
import { defaultFetchKrunWorker, installCompatibilityProvider } from "../../lib/runtime/install-compatibility.mjs";
import { LOCK_FILE, sha256 } from "../../lib/runtime/llo-release.mjs";
import { STOP_SIGNALS, signalStatus } from "../../lib/stop-signals.mjs";
import { nodeProgram, stillRuns, within } from "../fixtures/stand-ins.mjs";

const HERE = import.meta.dirname;
const REPO = join(HERE, "../../..");
const CLOISTER = join(REPO, "bin/cloister.mjs");
const FAKE = join(HERE, "../fixtures/fake-tool.mjs");
const IMAGE = `sha256:${"a".repeat(64)}`;
const IMPORT_ARGS = ["import-oci", "--layout", "/layouts/app", "--image", IMAGE, "--symlinks", "preserve"];

/**
 * A directory of the test's own, and what to end before it is removed after
 * the test: one hook, so nothing it ends has lost its record first.
 *
 * @param {import("node:test").TestContext} t
 */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-tool-stops-"));
  /** @type {(() => void)[]} */
  const ends = [];
  t.after(() => {
    try {
      for (const end of ends) end();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, ends };
}

/**
 * Resolves once `probe` holds; fails, saying what `what` says, after ten seconds.
 *
 * @param {() => boolean} probe
 * @param {() => string} what
 */
async function until(probe, what) {
  const deadline = Date.now() + 10_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * The fake tool as the program at `name` in the scratch directory, run in
 * `mode`, with what it did. The ids it started are ended after the test,
 * should the test have failed before the code under test ended them.
 *
 * @param {{dir: string, ends: (() => void)[]}} space
 * @param {string} name
 * @param {string} mode
 * @param {string} [answer]
 */
function fakeTool(space, name, mode, answer) {
  const path = join(space.dir, name);
  mkdirSync(dirname(path), { recursive: true });
  const log = `${path}.log`;
  writeFileSync(log, "");
  nodeProgram(path, FAKE);
  /** @type {Record<string, string>} */
  const env = { FAKE_TOOL: mode, FAKE_LOG: log, ...(answer === undefined ? {} : { FAKE_ANSWER: answer }) };
  const read = () => readFileSync(log, "utf8");
  const events = () => read().split("\n").filter(Boolean).map((line) => {
    const [pid, what, ...rest] = line.split(" ");
    return { pid: Number(pid), what, rest: rest.join(" ") };
  });
  space.ends.push(() => {
    for (const { pid, what, rest } of events()) {
      const id = what === "helper" ? Number(rest) : pid;
      if (stillRuns(id)) process.kill(id, "SIGKILL");
    }
  });
  return {
    path,
    env,
    read,
    /** The arguments of each run, in order. */
    runs: () => events().filter((e) => e.what === "start").map((e) => JSON.parse(e.rest)),
    /** The directory each run started in, in order. */
    cwds: () => events().filter((e) => e.what === "cwd").map((e) => e.rest),
    /** Resolves with the ids of the tool and its helper once the helper has started. */
    held: async () => {
      await until(() => events().some((e) => e.what === "helper"), () => `the fake tool did:\n${read()}`);
      const seen = events();
      return {
        tool: /** @type {{pid: number}} */ (seen.find((e) => e.what === "start")).pid,
        helper: Number(/** @type {{rest: string}} */ (seen.find((e) => e.what === "helper")).rest),
      };
    },
  };
}

/**
 * Resolves once the tool and its helper have both ended: a stop ends the
 * group, the helper in it.
 *
 * @param {{tool: number, helper: number}} ids
 */
function bothEnded({ tool, helper }) {
  return until(
    () => !stillRuns(tool) && !stillRuns(helper),
    () => `still running: tool ${tool} ${stillRuns(tool)}, helper ${helper} ${stillRuns(helper)}`,
  );
}

/**
 * Resolves once `stop` is aborted.
 *
 * @param {AbortSignal} stop
 */
function aborted(stop) {
  return stop.aborted
    ? Promise.resolve()
    : new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }));
}

// ── The host runtime's commands ──────────────────────────────────────────

test("a stop ends the host runtime's import, its process group with it, and the call ends with the stop", async (t) => {
  const importer = fakeTool(scratch(t), "host-runtime", "hold");
  const stopping = new AbortController();
  /** @type {string[]} */
  const said = [];
  const call = runHostRuntime(IMPORT_ARGS, {
    env: { CLOISTER_HOST_RUNTIME_BIN: importer.path, ...importer.env },
    errLog: (m) => said.push(m),
    stop: stopping.signal,
  });
  const ids = await importer.held();
  const stop = new StopRequested("SIGINT");
  stopping.abort(stop);
  await assert.rejects(within(call, importer.read), (error) => error === stop);
  await bothEnded(ids);
  assert.deepEqual(importer.runs(), [IMPORT_ARGS]);
  assert.deepEqual(said, []);
});

test("the import's status is the host runtime's, and one a signal ended is 128 plus its number", async (t) => {
  const space = scratch(t);
  const failing = fakeTool(space, "failing", "exit-3");
  assert.equal(await within(runHostRuntime(IMPORT_ARGS, { env: { CLOISTER_HOST_RUNTIME_BIN: failing.path, ...failing.env }, errLog: () => {} }), failing.read), 3);

  const killed = fakeTool(space, "killed", "hold");
  /** @type {string[]} */
  const said = [];
  const call = runHostRuntime(IMPORT_ARGS, { env: { CLOISTER_HOST_RUNTIME_BIN: killed.path, ...killed.env }, errLog: (m) => said.push(m) });
  const ids = await killed.held();
  process.kill(ids.tool, "SIGKILL");
  assert.equal(await within(call, killed.read), signalStatus("SIGKILL"));
  assert.deepEqual(said, ["cloister: the host runtime was ended by SIGKILL"]);
});

test("a command that answers in JSON is read once it ends, and a stop ends it the same way", async (t) => {
  const space = scratch(t);
  const answering = fakeTool(space, "answering", "answer", JSON.stringify({ rootfs: { algorithm: "blake3-256", value: "b".repeat(64) } }));
  const answer = await within(waitForCompatibilityJson(IMPORT_ARGS, { env: { CLOISTER_HOST_RUNTIME_BIN: answering.path, ...answering.env } }), answering.read);
  assert.deepEqual(answer.data, { rootfs: { algorithm: "blake3-256", value: "b".repeat(64) } });
  assert.equal(answer.command, answering.path);

  const failing = fakeTool(space, "failing", "exit-3");
  await assert.rejects(
    within(waitForCompatibilityJson(IMPORT_ARGS, { env: { CLOISTER_HOST_RUNTIME_BIN: failing.path, ...failing.env } }), failing.read),
    (error) => error instanceof CompatibilityRuntimeError &&
      error.message === "compatibility runtime exited with status 3: fake tool: failed as asked",
  );

  const held = fakeTool(space, "held", "hold");
  const stopping = new AbortController();
  const call = waitForCompatibilityJson(IMPORT_ARGS, { env: { CLOISTER_HOST_RUNTIME_BIN: held.path, ...held.env }, stop: stopping.signal });
  const ids = await held.held();
  const stop = new StopRequested("SIGTERM");
  stopping.abort(stop);
  await assert.rejects(within(call, held.read), (error) => error === stop);
  await bothEnded(ids);
});

// ── runtime import ──────────────────────────────────────────────────────

for (const signal of STOP_SIGNALS) {
  test(`runtime import stopped by ${signal} ends its import and ends with ${signalStatus(signal)}`, async (t) => {
    const importer = fakeTool(scratch(t), "host-runtime", "hold");
    const signals = new EventEmitter();
    /** @type {string[]} */
    const said = [];
    const run = runtimeMain(["import", "--layout", "/layouts/app", "--image", IMAGE], {
      env: { CLOISTER_HOST_RUNTIME_BIN: importer.path, ...importer.env },
      log: () => {},
      errLog: (m) => said.push(m),
      signals,
      streams: [],
    });
    const ids = await importer.held();
    signals.emit(signal);
    assert.equal(await within(run, importer.read), signalStatus(signal));
    await bothEnded(ids);
    assert.deepEqual(said, [`cloister runtime import: ${signal}: stopping the import; nothing is recorded`]);
  });
}

test("runtime import asked to stop as its import ends ends with the signal's status, whatever the import's", async () => {
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = await within(runtimeMain(["import", "--layout", "/layouts/app", "--image", IMAGE], {
    env: {},
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    // The importer had finished when the request arrived.
    runHostRuntime: async () => { signals.emit("SIGHUP"); return 0; },
  }), () => said.join("\n"));
  assert.equal(status, signalStatus("SIGHUP"));
  assert.deepEqual(said, ["cloister runtime import: SIGHUP: stopping the import; nothing is recorded"]);
});

test("cloister runtime import, sent SIGINT alone, ends its import and ends by SIGINT", async (t) => {
  const importer = fakeTool(scratch(t), "host-runtime", "hold");
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, CLOISTER_HOST_RUNTIME_BIN: importer.path, ...importer.env };
  // LLO's socket, named, makes LLO the provider.
  delete env.CLOISTER_LLO_CONTROL_SOCKET;
  // It leads a process group of its own, as a terminal's job does, and the
  // signal is sent to it alone.
  const cloister = spawn(process.execPath, [CLOISTER, "runtime", "import", "--layout", "/layouts/app", "--image", IMAGE], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stderr = "";
  cloister.stderr.on("data", (d) => { stderr += d; });
  cloister.stdout.resume();
  /** @type {Promise<{code: number | null, signal: string | null}>} */
  const exit = new Promise((resolve) => cloister.on("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => { if (cloister.exitCode === null && cloister.signalCode === null) cloister.kill("SIGKILL"); });
  const ids = await importer.held();
  cloister.kill("SIGINT");
  assert.deepEqual(await within(exit, () => `cloister did not end\n${stderr}`), { code: null, signal: "SIGINT" }, stderr);
  await bothEnded(ids);
  assert.match(stderr, /cloister runtime import: SIGINT: stopping the import; nothing is recorded/);
});

// ── runtime install, cloister install ───────────────────────────────────

/**
 * A checkout to install from, a layout to install into with a previous
 * install in it, and what that install holds.
 *
 * @param {string} dir
 */
function installFixture(dir) {
  const root = join(dir, "checkout");
  mkdirSync(root, { recursive: true });
  const env = {
    CLOISTER_BIN_DIR: join(dir, "bin"),
    CLOISTER_LIBEXEC_DIR: join(dir, "libexec"),
    CLOISTER_STATE_DIR: join(dir, "state"),
  };
  const layout = resolveInstallLayout({ env, home: dir, checkoutRoot: root });
  mkdirSync(layout.libexecDir, { recursive: true });
  writeFileSync(layout.providerRecord, "the previous install's record\n");
  return { root, env, layout };
}

test("a stop ends the build the install waits on, starts no other, and leaves the installed files as they were", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, layout } = installFixture(dir);
  // cargo, found on the PATH the install is given.
  const cargo = fakeTool(space, "tools/cargo", "hold");
  const stopping = new AbortController();
  const install = installCompatibilityProvider({
    root,
    layout,
    env: { PATH: join(dir, "tools"), ...cargo.env },
    platform: "linux",
    arch: "x64",
    stop: stopping.signal,
  });
  const ids = await cargo.held();
  const stop = new StopRequested("SIGTERM");
  stopping.abort(stop);
  await assert.rejects(within(install, cargo.read), (error) => error === stop);
  await bothEnded(ids);
  assert.equal(cargo.runs().length, 1, "the second build never started");
  assert.equal(readFileSync(layout.providerRecord, "utf8"), "the previous install's record\n");
  assert.equal(existsSync(layout.hostRuntime), false);
});

test("a request that arrives as the last step ends leaves the installed files as they were", async (t) => {
  const { dir } = scratch(t);
  const { root, layout } = installFixture(dir);
  const stopping = new AbortController();
  const stop = new StopRequested("SIGTERM");
  const install = installCompatibilityProvider({
    root,
    layout,
    env: {},
    platform: "linux",
    arch: "x64",
    // Each build writes what it builds, and the second had finished when the
    // request arrived.
    spawn: async (/** @type {string} */ _command, /** @type {string[]} */ args) => {
      const built = args.includes("tools/harness-sandbox/Cargo.toml")
        ? join(root, "tools/harness-sandbox/target/release/cloister-harness")
        : join(root, "rs/target/release/cloister-host-runtime");
      mkdirSync(dirname(built), { recursive: true });
      writeFileSync(built, "built\n", { mode: 0o755 });
      if (args.includes("rs/Cargo.toml")) stopping.abort(stop);
      return { status: 0, signal: null };
    },
    stop: stopping.signal,
  });
  await assert.rejects(within(install, () => "the install"), (error) => error === stop);
  assert.equal(readFileSync(layout.providerRecord, "utf8"), "the previous install's record\n");
  for (const path of [layout.nativeHelper, layout.hostRuntime]) assert.equal(existsSync(path), false, path);
});

test("a stop ends the CAS volume's provisioning, and nothing is swapped into place", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, layout } = installFixture(dir);
  // The host runtime the build makes, which provisions the volume.
  const hostRuntime = fakeTool(space, "checkout/rs/target/release/cloister-host-runtime", "hold");
  const firmware = join(dir, "lib/libkrunfw.5.dylib");
  mkdirSync(dirname(firmware), { recursive: true });
  writeFileSync(firmware, "guest kernel\n");
  const worker = join(dir, "download/leyline-krun-worker");
  mkdirSync(dirname(worker), { recursive: true });
  writeFileSync(worker, "krun worker\n");
  const stopping = new AbortController();
  const install = installCompatibilityProvider({
    root,
    layout,
    env: { ...hostRuntime.env },
    platform: "darwin",
    arch: "arm64",
    // The builds: the native helper is written, and the host runtime is the fake.
    spawn: async (/** @type {string} */ _command, /** @type {string[]} */ args) => {
      if (args.includes("tools/harness-sandbox/Cargo.toml")) {
        const helper = join(root, "tools/harness-sandbox/target/release/cloister-harness");
        mkdirSync(dirname(helper), { recursive: true });
        writeFileSync(helper, "native helper\n", { mode: 0o755 });
      }
      return { status: 0, signal: null };
    },
    findLibkrunfw: () => firmware,
    fetchKrunWorker: async () => worker,
    stop: stopping.signal,
  });
  const ids = await hostRuntime.held();
  assert.deepEqual(hostRuntime.runs(), [["provision-cas", "--state-dir", layout.stateDir]]);
  const stop = new StopRequested("SIGHUP");
  stopping.abort(stop);
  await assert.rejects(within(install, hostRuntime.read), (error) => error === stop);
  await bothEnded(ids);
  assert.equal(readFileSync(layout.providerRecord, "utf8"), "the previous install's record\n");
  for (const path of [layout.nativeHelper, layout.hostRuntime, layout.krunWorker]) assert.equal(existsSync(path), false, path);
});

test("a stop ends the worker's download, and nothing is swapped into place", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, layout } = installFixture(dir);
  const firmware = join(dir, "lib/libkrunfw.5.dylib");
  mkdirSync(dirname(firmware), { recursive: true });
  writeFileSync(firmware, "guest kernel\n");
  const stopping = new AbortController();
  const stop = new StopRequested("SIGINT");
  const install = installCompatibilityProvider({
    root,
    layout,
    env: {},
    platform: "darwin",
    arch: "arm64",
    spawn: async () => ({ status: 0, signal: null }),
    findLibkrunfw: () => firmware,
    // The download, which the request arrives during.
    fetchKrunWorker: async (/** @type {string} */ _root, /** @type {string} */ _target, /** @type {{stop: AbortSignal}} */ options) => {
      assert.equal(options.stop, stopping.signal);
      stopping.abort(stop);
      await aborted(options.stop);
      throw options.stop.reason;
    },
    provisionCas: () => assert.fail("nothing is provisioned once the install is stopped"),
    stop: stopping.signal,
  });
  await assert.rejects(within(install, () => "the install"), (error) => error === stop);
  assert.equal(readFileSync(layout.providerRecord, "utf8"), "the previous install's record\n");
  for (const path of [layout.nativeHelper, layout.hostRuntime, layout.krunWorker]) assert.equal(existsSync(path), false, path);
});

test("the worker's download is the checkout's pinned asset, which the install's stop ends", async (t) => {
  const { dir } = scratch(t);
  const worker = Buffer.from("krun worker");
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify({
    repo: "example/release",
    version: "v9.9.9",
    binaries: { "leyline-krun-worker": { "darwin-arm64": sha256(worker) } },
  }));
  const stopping = new AbortController();
  /** @type {unknown[][]} */
  const asked = [];
  // A fetch as the platform's is: it rejects with the reason its signal was
  // aborted with.
  const fetchImpl = async (/** @type {string} */ url, /** @type {{signal: AbortSignal}} */ options) => {
    asked.push([url, options.signal]);
    stopping.abort(new StopRequested("SIGTERM"));
    options.signal.throwIfAborted();
    throw new Error("unreachable");
  };
  await assert.rejects(
    within(defaultFetchKrunWorker(dir, "darwin-arm64", { stop: stopping.signal, fetchImpl }), () => "the download"),
    (error) => error instanceof StopRequested && error.signal === "SIGTERM",
  );
  assert.deepEqual(asked, [[
    "https://github.com/example/release/releases/download/v9.9.9/leyline-krun-worker-darwin-arm64",
    stopping.signal,
  ]]);
});

test("runtime install, asked to stop, ends with the signal's status and says the installed files were left as they were", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, env } = installFixture(dir);
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = await within(runtimeMain(["install"], {
    root,
    env,
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    // The install, which the request arrives during, ends by the stop it is given.
    installCompatibilityProvider: async (/** @type {{stop: AbortSignal}} */ { stop }) => {
      assert.equal(stop.aborted, false);
      signals.emit("SIGINT");
      signals.emit("SIGTERM");
      await aborted(stop);
      throw stop.reason;
    },
  }), () => said.join("\n"));
  assert.equal(status, 130);
  assert.deepEqual(said, [
    "cloister runtime install: SIGINT: stopping the install",
    "cloister runtime install: SIGTERM again: still stopping the install",
    "cloister runtime install: stopped; the installed files were left as they were",
  ]);
});

test("cloister install, asked to stop while it builds, ends with the signal's status and leaves the installed files as they were", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, env, layout } = installFixture(dir);
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = await within(installMain(["install"], {
    root,
    env,
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    // pnpm has installed the dependencies.
    installDependencies: async () => {},
    generateClusterArtifacts: async () => {},
    // The install, which the request arrives during, ends by the stop it is given.
    installCompatibilityProvider: async (/** @type {{stop: AbortSignal}} */ { stop }) => {
      assert.equal(stop.aborted, false);
      signals.emit("SIGQUIT");
      await aborted(stop);
      throw stop.reason;
    },
  }), () => said.join("\n"));
  assert.equal(status, signalStatus("SIGQUIT"));
  assert.deepEqual(said, [
    "cloister install: SIGQUIT: stopping the install",
    "cloister install: stopped; the installed files were left as they were",
  ]);
  assert.equal(existsSync(layout.cliLink), false);
});

test("cloister install asked to stop as the runtime's install ends links nothing, and says what is installed", async (t) => {
  const space = scratch(t);
  const { root, env, layout } = installFixture(space.dir);
  // A command the install could link, and whose checks would pass.
  const command = fakeTool(space, "checkout/bin/cloister.mjs", "answer");
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = await within(installMain(["install"], {
    root,
    env: { ...env, ...command.env },
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    // pnpm has installed the dependencies.
    installDependencies: async () => {},
    generateClusterArtifacts: async () => {},
    // The runtime's install had finished when the request arrived.
    installCompatibilityProvider: async () => {
      signals.emit("SIGINT");
      return { provider: "compatibility", maturity: "experimental" };
    },
  }), () => said.join("\n"));
  assert.equal(status, 130);
  assert.equal(existsSync(layout.cliLink), false);
  assert.deepEqual(command.runs(), []);
  assert.deepEqual(said, [
    "cloister install: SIGINT: stopping the install",
    `cloister install: stopped; the runtime in ${layout.libexecDir} is installed, and the installed command was not checked`,
  ]);
});

test("cloister install, asked to stop while it checks the installed command, ends the check and says what is installed", async (t) => {
  const space = scratch(t);
  const { dir } = space;
  const { root, env, layout } = installFixture(dir);
  // The command the install links to, which the check runs.
  const command = fakeTool(space, "checkout/bin/cloister.mjs", "hold");
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = installMain(["install"], {
    root,
    env: { ...env, ...command.env },
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    // pnpm has installed the dependencies.
    installDependencies: async () => {},
    generateClusterArtifacts: async () => {},
    installCompatibilityProvider: async () => ({ provider: "compatibility", maturity: "experimental" }),
  });
  const ids = await command.held();
  assert.deepEqual(command.runs(), [["--help"]]);
  signals.emit("SIGINT");
  assert.equal(await within(status, command.read), 130);
  await bothEnded(ids);
  assert.deepEqual(said, [
    "cloister install: SIGINT: stopping the install",
    `cloister install: stopped; the runtime in ${layout.libexecDir} and ${layout.cliLink} are installed, and the installed command was not checked`,
  ]);
});

// ── cloister install's dependencies ─────────────────────────────────────

/** The pnpm this repository pins, which a fixture's checkout pins too. */
const PNPM = String(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).packageManager);

/**
 * A checkout whose package.json names `packageManager`, in the scratch
 * directory's `name`, with a layout to install into, and pnpm as the fake tool
 * in `mode`, found on the PATH the install is given. The tool prints nothing,
 * so the test's output is the test runner's alone.
 *
 * @param {{dir: string, ends: (() => void)[]}} space
 * @param {string} mode
 * @param {{name?: string, packageManager?: string}} [options]
 */
function pnpmFixture(space, mode, { name = "install", packageManager = PNPM } = {}) {
  const { root, env, layout } = installFixture(join(space.dir, name));
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ packageManager })}\n`);
  const pnpm = fakeTool(space, `${name}/tools/pnpm`, mode, "");
  return { root, layout, pnpm, env: { ...env, PATH: join(space.dir, name, "tools"), ...pnpm.env } };
}

test("the dependencies are pnpm's frozen install, run in the checkout with the command's environment", async (t) => {
  const { root, pnpm, env } = pnpmFixture(scratch(t), "answer");
  await within(installDependencies({ root, env, spawn }), pnpm.read);
  // The tool records where FAKE_LOG says, so it was given the command's environment.
  assert.deepEqual(pnpm.runs(), [["install", "--frozen-lockfile"]]);
  assert.deepEqual(pnpm.cwds(), [realpathSync(root)]);
});

test("a stop ends pnpm's install, its process group with it, and the install ends with the stop", async (t) => {
  const { root, pnpm, env } = pnpmFixture(scratch(t), "hold");
  const stopping = new AbortController();
  const install = installDependencies({ root, env, spawn, stop: stopping.signal });
  const ids = await pnpm.held();
  const stop = new StopRequested("SIGTERM");
  stopping.abort(stop);
  await assert.rejects(within(install, pnpm.read), (error) => error === stop);
  await bothEnded(ids);
});

test("the dependencies' install fails with pnpm's status, with 2 when no pnpm is pinned or it cannot start, and with 128 plus the number of a signal that ends it", async (t) => {
  const space = scratch(t);
  /**
   * @param {ReturnType<typeof pnpmFixture>} fixture
   * @param {Promise<void>} install
   * @param {number} status
   * @param {RegExp | string} message  the message, or the text it starts with
   */
  const failsWith = (fixture, install, status, message) => assert.rejects(
    within(install, fixture.pnpm.read),
    (error) => error instanceof InstallError && error.status === status &&
      (typeof message === "string" ? error.message.startsWith(message) : message.test(error.message)),
  );

  const failing = pnpmFixture(space, "exit-3", { name: "failing" });
  await failsWith(failing, installDependencies({ root: failing.root, env: failing.env, spawn }), 3, /^pnpm exited 3\.$/);

  const unpinned = pnpmFixture(space, "answer", { name: "unpinned", packageManager: "npm@10.0.0" });
  await failsWith(unpinned, installDependencies({ root: unpinned.root, env: unpinned.env, spawn }), 2, /^package\.json must pin pnpm, got "npm@10\.0\.0"\.$/);
  assert.deepEqual(unpinned.pnpm.runs(), []);

  const unread = pnpmFixture(space, "answer", { name: "unread" });
  rmSync(join(unread.root, "package.json"));
  await failsWith(unread, installDependencies({ root: unread.root, env: unread.env, spawn }), 2, /^cannot read package\.json: /);
  assert.deepEqual(unread.pnpm.runs(), []);

  const absent = pnpmFixture(space, "answer", { name: "absent" });
  // A PATH that holds no pnpm.
  const noPnpm = { ...absent.env, PATH: absent.root };
  await failsWith(absent, installDependencies({ root: absent.root, env: noPnpm, spawn }), 2, `could not start pnpm (${PNPM}): `);

  const killed = pnpmFixture(space, "hold", { name: "killed" });
  const install = installDependencies({ root: killed.root, env: killed.env, spawn });
  const ids = await killed.pnpm.held();
  process.kill(ids.tool, "SIGKILL");
  await failsWith(killed, install, signalStatus("SIGKILL"), /^pnpm was ended by SIGKILL\.$/);
});

test("cloister install refuses a flag, and answers --help, before pnpm installs anything", async (t) => {
  const { root, env } = pnpmFixture(scratch(t), "answer");
  /** @type {string[]} */
  const steps = [];
  /** @type {string[]} */
  const said = [];
  /** @type {string[]} */
  const shown = [];
  const deps = {
    root,
    env,
    log: (/** @type {string} */ m) => shown.push(m),
    errLog: (/** @type {string} */ m) => said.push(m),
    signals: new EventEmitter(),
    streams: [],
    installDependencies: async () => { steps.push("dependencies"); },
  };
  assert.equal(await installMain(["install", "--frozen"], deps), 2);
  assert.equal(said.length, 1);
  assert.match(said[0], /^cloister install: /);
  assert.equal(await installMain(["install", "--help"], deps), 0);
  assert.equal(shown.length, 1);
  assert.match(shown[0], /cloister install/);
  assert.deepEqual(steps, []);
});

test("cloister install ends with the dependencies' status when their install fails, and starts nothing after it", async (t) => {
  const { root, layout, pnpm, env } = pnpmFixture(scratch(t), "exit-3");
  /** @type {string[]} */
  const said = [];
  /** @type {string[]} */
  const after = [];
  const status = await within(installMain(["install"], {
    root,
    env,
    log: () => {},
    errLog: (m) => said.push(m),
    signals: new EventEmitter(),
    streams: [],
    generateClusterArtifacts: async () => { after.push("generate"); },
    installCompatibilityProvider: async () => { after.push("runtime"); return { provider: "compatibility", maturity: "experimental" }; },
  }), pnpm.read);
  assert.equal(status, 3);
  assert.deepEqual(after, []);
  assert.deepEqual(said, ["cloister install: pnpm exited 3."]);
  assert.equal(existsSync(layout.cliLink), false);
});

test("cloister install, asked to stop while pnpm installs the dependencies, ends pnpm, starts nothing after it, and leaves the installed files as they were", async (t) => {
  const { root, layout, pnpm, env } = pnpmFixture(scratch(t), "hold");
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  /** @type {string[]} */
  const after = [];
  const status = installMain(["install"], {
    root,
    env,
    log: () => {},
    errLog: (m) => said.push(m),
    signals,
    streams: [],
    generateClusterArtifacts: async () => { after.push("generate"); },
    installCompatibilityProvider: async () => { after.push("runtime"); return { provider: "compatibility", maturity: "experimental" }; },
  });
  const ids = await pnpm.held();
  signals.emit("SIGTERM");
  assert.equal(await within(status, pnpm.read), signalStatus("SIGTERM"));
  await bothEnded(ids);
  assert.deepEqual(after, []);
  assert.deepEqual(pnpm.runs(), [["install", "--frozen-lockfile"]]);
  assert.equal(readFileSync(layout.providerRecord, "utf8"), "the previous install's record\n");
  assert.equal(existsSync(layout.cliLink), false);
  assert.deepEqual(said, [
    "cloister install: SIGTERM: stopping the install",
    "cloister install: stopped while pnpm was installing the dependencies; the installed files were left as they were",
  ]);
});

test("cloister install, sent SIGTERM alone while pnpm installs the dependencies, ends pnpm's group and ends by SIGTERM", async (t) => {
  const space = scratch(t);
  // A checkout of its own, which holds no dependencies, as one does before its
  // first install: the command, and a package.json that pins pnpm. Nothing the
  // test starts runs in this checkout.
  const root = join(space.dir, "checkout");
  const tests = join(REPO, "cli", "test");
  for (const path of ["bin", "cli"]) {
    cpSync(join(REPO, path), join(root, path), { recursive: true, filter: (source) => source !== tests });
  }
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ packageManager: PNPM })}\n`);
  const pnpm = fakeTool(space, "tools/pnpm", "hold", "");
  // It leads a process group of its own, as a terminal's job does, and the
  // signal is sent to it alone.
  const cloister = spawn(process.execPath, [join(root, "bin", "cloister.mjs"), "install"], {
    env: {
      PATH: join(space.dir, "tools"),
      HOME: space.dir,
      CLOISTER_BIN_DIR: join(space.dir, "bin"),
      CLOISTER_LIBEXEC_DIR: join(space.dir, "libexec"),
      CLOISTER_STATE_DIR: join(space.dir, "state"),
      ...pnpm.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  space.ends.push(() => { if (cloister.exitCode === null && cloister.signalCode === null) cloister.kill("SIGKILL"); });
  let stderr = "";
  cloister.stderr.on("data", (d) => { stderr += d; });
  cloister.stdout.resume();
  /** @type {Promise<{code: number | null, signal: string | null}>} */
  const exit = new Promise((resolve) => cloister.on("exit", (code, signal) => resolve({ code, signal })));
  const ids = await pnpm.held();
  cloister.kill("SIGTERM");
  assert.deepEqual(await within(exit, () => `cloister did not end\n${stderr}`), { code: null, signal: "SIGTERM" }, stderr);
  await bothEnded(ids);
  assert.deepEqual(pnpm.runs(), [["install", "--frozen-lockfile"]]);
  assert.deepEqual(pnpm.cwds(), [realpathSync(root)]);
  assert.equal(stderr, [
    "cloister install: SIGTERM: stopping the install",
    "cloister install: stopped while pnpm was installing the dependencies; the installed files were left as they were",
    "",
  ].join("\n"));
});

// ── artifacts pull ───────────────────────────────────────────────────────

/** Two images, each pinned by its digest, as a lockfile pins them. */
const PULLED = [`ghcr.io/example/one@sha256:${"1".repeat(64)}`, `ghcr.io/example/two@sha256:${"2".repeat(64)}`];

/**
 * A cluster.toml in the scratch directory whose two inputs name the two
 * images, and its lock, which pins them: the two settings that name them.
 *
 * @param {{dir: string}} space
 */
function pulledCluster(space) {
  const env = { CLOISTER_CLUSTER_TOML: join(space.dir, "cluster.toml"), CLOISTER_LOCKFILE: join(space.dir, "cluster.lock.toml") };
  const inputs = [["one", "1"], ["two", "2"]];
  writeFileSync(env.CLOISTER_CLUSTER_TOML, [
    "[metadata]", 'name = "pulled"', 'version = "0.0.0"',
    ...inputs.flatMap(([name]) => [`[inputs.${name}]`, `ref = "file:///${name}/server.json"`]),
    "",
  ].join("\n"));
  writeFileSync(env.CLOISTER_LOCKFILE, [
    'schema = "cloister/lockfile/v2"',
    ...inputs.flatMap(([name, digit]) => [
      `[inputs.${name}]`, `ref = "file:///${name}/server.json"`, `fetchedFrom = "file:///${name}/server.json"`,
      `[inputs.${name}.oci]`, `identifier = "ghcr.io/example/${name}"`, `digest = "sha256:${digit.repeat(64)}"`,
    ]),
    "",
  ].join("\n"));
  return env;
}

test("artifacts pull, asked to stop between two pulls, starts no other and says how many it pulled", async (t) => {
  const space = scratch(t);
  const runtime = fakeTool(space, "container-runtime", "answer", "");
  const signals = new EventEmitter();
  /** @type {string[]} */
  const said = [];
  const status = await within(pullMain(["--yes"], {
    env: { ...pulledCluster(space), CONTAINER_CMD: runtime.path, ...runtime.env },
    // The request arrives as the second pull is about to start.
    log: (/** @type {string} */ line) => { if (line === `pull-inputs: ${runtime.path} pull ${PULLED[1]}`) signals.emit("SIGHUP"); },
    warn: () => {},
    error: (/** @type {string} */ line) => said.push(line),
    signals,
    streams: [],
  }), runtime.read);
  assert.equal(status, signalStatus("SIGHUP"));
  assert.deepEqual(runtime.runs(), [["pull", PULLED[0]]]);
  assert.deepEqual(said, [
    "pull-inputs: SIGHUP: stopping the pull",
    "pull-inputs: stopped; pulled 1 of 2 image(s)",
  ]);
});

test("cloister artifacts pull, sent SIGINT alone while it pulls, ends the pull's group, starts no other, and ends by SIGINT", async (t) => {
  const space = scratch(t);
  const runtime = fakeTool(space, "container-runtime", "hold", "");
  // It leads a process group of its own, as a terminal's job does, and the
  // signal is sent to it alone.
  const cloister = spawn(process.execPath, [CLOISTER, "artifacts", "pull", "--yes"], {
    env: { ...process.env, ...pulledCluster(space), CONTAINER_CMD: runtime.path, ...runtime.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  space.ends.push(() => { if (cloister.exitCode === null && cloister.signalCode === null) cloister.kill("SIGKILL"); });
  let stderr = "";
  cloister.stderr.on("data", (d) => { stderr += d; });
  cloister.stdout.resume();
  /** @type {Promise<{code: number | null, signal: string | null}>} */
  const exit = new Promise((resolve) => cloister.on("exit", (code, signal) => resolve({ code, signal })));
  const ids = await runtime.held();
  cloister.kill("SIGINT");
  assert.deepEqual(await within(exit, () => `cloister did not end\n${stderr}`), { code: null, signal: "SIGINT" }, stderr);
  await bothEnded(ids);
  assert.deepEqual(runtime.runs(), [["pull", PULLED[0]]]);
  assert.match(stderr, /^pull-inputs: SIGINT: stopping the pull$/m);
  assert.match(stderr, /^pull-inputs: stopped; pulled 0 of 2 image\(s\)$/m);
});

test("a script that runs cloister artifacts pull, given Ctrl-C, ends where the pull did and runs nothing after it", async (t) => {
  const space = scratch(t);
  const runtime = fakeTool(space, "container-runtime", "hold", "");
  // bash runs the pull as a script's command, and leads the job a terminal
  // sends Ctrl-C to, so the signal reaches bash and cloister both. bash waits
  // for cloister, and ends the script there only when a signal ended it: one
  // that handled Ctrl-C and exited 130 would let the script run on.
  const script = spawn("bash", ["-c", '"$@"; echo "the script ran on"', "bash", process.execPath, CLOISTER, "artifacts", "pull", "--yes"], {
    env: { ...process.env, ...pulledCluster(space), CONTAINER_CMD: runtime.path, ...runtime.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  space.ends.push(() => { if (script.exitCode === null && script.signalCode === null) process.kill(-script.pid, "SIGKILL"); });
  let stdout = "";
  let stderr = "";
  script.stdout.on("data", (d) => { stdout += d; });
  script.stderr.on("data", (d) => { stderr += d; });
  /** @type {Promise<{code: number | null, signal: string | null}>} */
  const exit = new Promise((resolve) => script.on("close", (code, signal) => resolve({ code, signal })));
  const ids = await runtime.held();
  process.kill(-script.pid, "SIGINT");
  assert.deepEqual(await within(exit, () => `the script did not end\n${stderr}`), { code: null, signal: "SIGINT" }, stderr);
  assert.doesNotMatch(stdout, /the script ran on/);
  await bothEnded(ids);
  assert.match(stderr, /^pull-inputs: SIGINT: stopping the pull$/m);
});
