// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Node test runner says, last, which tests failed. Its output is several
// thousand lines and other suites print after it, so without that a failure
// is one line far above the exit status, and a log viewer that keeps only the
// tail does not show it.
//
// A run leaves nothing: what its tests leave in the temp directory fails it,
// and a run that is stopped kills its tests and removes what it made.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NODE_COMPILE_CACHE_NAME, REMOVAL_TRIES, SUN_PATH_BYTES, failedTests, runNodeTests, toolCacheNames, tsxCacheName,
} from "../../lib/dev/test-runner.mjs";
import { STOP_SIGNALS } from "../../lib/stop-signals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const TAP = [
  "TAP version 13",
  "# Subtest: fine",
  "ok 1 - fine",
  "  ---",
  "  duration_ms: 1",
  "  ...",
  "# Subtest: skipped on purpose",
  "ok 2 - skipped on purpose # SKIP no cluster here",
  "# Subtest: parent",
  "    # Subtest: the child that is wrong",
  "    not ok 1 - the child that is wrong",
  "      ---",
  "      error: 'expected 1, got 2'",
  "      code: 'ERR_ASSERTION'",
  "      ...",
  "    1..1",
  "not ok 3 - parent",
  "  ---",
  "  error: '1 subtest failed'",
  "  code: 'ERR_TEST_FAILURE'",
  "  ...",
  "# Subtest: wrong at the top",
  "not ok 4 - wrong at the top",
  "  ---",
  "  error: 'boom'",
  "  ...",
  "1..4",
].join("\n");

test("the failing tests are found, with what each one said", () => {
  const failures = failedTests(TAP);
  assert.equal(failures.length, 2);
  assert.match(failures[0], /not ok 1 - the child that is wrong[\s\S]*expected 1, got 2/);
  assert.match(failures[1], /^not ok 4 - wrong at the top[\s\S]*boom/);
});

test("a parent that failed only because a child did is not reported twice", () => {
  assert.ok(!failedTests(TAP).some((f) => f.includes("not ok 3 - parent")));
});

test("a skipped test and a passing one are not failures", () => {
  assert.deepEqual(failedTests("ok 1 - a\nok 2 - b # SKIP why\n1..2\n"), []);
});

/**
 * What stands in for the tests' process. It has no id, so nothing here can
 * signal a process of this machine: the runner asks it itself, and `kills`
 * holds what it was asked. It ends when `end` says so.
 */
function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); };
  child.end = (status, signal = null) => {
    child.exitCode = status;
    child.signalCode = signal;
    child.emit("exit", status, signal);
  };
  return child;
}

/** The file the runner asked for the results in. */
const tapFileOf = (args) => args
  .filter((a) => a.startsWith("--test-reporter-destination=")).map((a) => a.split("=")[1]).find((d) => d !== "stdout");

// A fake node: it writes the TAP file the runner asked for, and exits as told
// once the runner waits for it.
const fakeNode = (tap, status) => (_exe, args) => {
  writeFileSync(tapFileOf(args), tap);
  const child = fakeChild();
  setImmediate(() => child.end(status));
  return child;
};

/**
 * A run of this repository's tests, with what stands in for them. It hears
 * the signals of an emitter of its own, not this process's.
 */
const run = (options) => runNodeTests({ root: ROOT, signals: new EventEmitter(), ...options });

test("a failing run ends by naming the failing tests", async () => {
  const said = [];
  const status = await run({ spawn: fakeNode(TAP, 1), log: (line) => said.push(line) });
  assert.equal(status, 1);
  const text = said.join("\n");
  assert.match(text, /2 failing test\(s\):/);
  assert.match(text, /the child that is wrong/);
  assert.match(text, /wrong at the top/);
});

test("a passing run says nothing more", async () => {
  const said = [];
  assert.equal(await run({ spawn: fakeNode("ok 1 - a\n1..1\n", 0), log: (line) => said.push(line) }), 0);
  assert.deepEqual(said, []);
});

// A fake node that, before it writes its results, does what `leave` does in
// the temp directory it was given.
const leavingNode = (tap, status, leave) => (exe, args, opts) => {
  leave(opts.env.TMPDIR);
  return fakeNode(tap, status)(exe, args);
};

test("the tests run with a temp directory of the run's own, which holds each tool's cache as a link and is removed after", async () => {
  let seen;
  const status = await run({
    spawn: leavingNode("ok 1 - a\n1..1\n", 0, (temp) => {
      const entries = readdirSync(temp).sort();
      seen = { temp, entries, links: entries.map((name) => readlinkSync(join(temp, name))) };
    }),
    log: () => {},
  });
  assert.equal(status, 0);
  assert.notEqual(seen.temp, tmpdir());
  assert.deepEqual(toolCacheNames(), [tsxCacheName(), NODE_COMPILE_CACHE_NAME]);
  assert.deepEqual(seen.entries, toolCacheNames().sort());
  assert.deepEqual(seen.links, seen.entries.map((name) => join(tmpdir(), name)));
  assert.equal(existsSync(seen.temp), false);
});

// A node started as a test starts one, inheriting the run's TMPDIR, that
// turns Node's compile cache on and names no directory for it. npm does this,
// TypeScript's tsc does, and so does a pnpm 10 before it switches to the
// release package.json pins: with that pnpm first on PATH, the test that
// starts pnpm left `node-compile-cache` in the run's temp directory and
// failed the run, and with the pinned pnpm first it left nothing.
const compileCachingNode = (tap, status, seen) => (exe, args, opts) => {
  const env = { ...opts.env };
  // Either one moves or turns off the cache this test is about.
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const child = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(require('node:module').enableCompileCache()))"],
    { env, encoding: "utf8" },
  );
  seen.temp = opts.env.TMPDIR;
  seen.child = { status: child.status, stderr: child.stderr, said: child.stdout };
  return fakeNode(tap, status)(exe, args);
};

test("a process that turns on Node's compile cache leaves nothing in the run's temp directory", async () => {
  const said = [];
  const seen = {};
  const status = await run({
    spawn: compileCachingNode("ok 1 - a\n1..1\n", 0, seen),
    log: (line) => said.push(line),
  });
  assert.equal(seen.child.status, 0, seen.child.stderr);
  const enabled = JSON.parse(seen.child.said);
  // Node kept the cache under the name the run links: were the name another,
  // the link would hold nothing and the cache would be left beside it.
  assert.equal(enabled.status, 1, `Node did not turn its compile cache on: ${seen.child.said}`);
  assert.equal(enabled.directory, join(seen.temp, NODE_COMPILE_CACHE_NAME));
  assert.deepEqual(said, []);
  assert.equal(status, 0);
  // It is kept where the shell's temp directory holds it, for the next run.
  assert.equal(existsSync(join(tmpdir(), NODE_COMPILE_CACHE_NAME)), true);
});

test("a run whose tests leave anything in the temp directory fails, naming each entry", async () => {
  const said = [];
  const status = await run({
    spawn: leavingNode("ok 1 - a\n1..1\n", 0, (temp) => {
      mkdirSync(join(temp, "cloister-leaky-Ab12Cd"));
      writeFileSync(join(temp, "stray.txt"), "");
    }),
    log: (line) => said.push(line),
  });
  assert.equal(status, 1);
  const text = said.join("\n");
  assert.match(text, /left 2 entries in the temp directory/);
  assert.match(text, /^ {2}cloister-leaky-Ab12Cd$/m);
  assert.match(text, /^ {2}stray\.txt$/m);
});

test("a failing run that also leaves something keeps its status, and says both", async () => {
  const said = [];
  const status = await run({
    spawn: leavingNode(TAP, 3, (temp) => writeFileSync(join(temp, "stray.txt"), "")),
    log: (line) => said.push(line),
  });
  assert.equal(status, 3);
  const text = said.join("\n");
  assert.match(text, /2 failing test\(s\):/);
  assert.match(text, /left 1 entry in the temp directory/);
});

// A child that binds a unix socket at the path it is given, and says what
// became of the listen.
const LISTEN = [
  'const server = require("node:net").createServer();',
  'server.on("error", (e) => { console.log(e.code); process.exit(0); });',
  'server.listen(process.argv[1], () => { console.log("listening"); server.close(); });',
].join("\n");

test("the temp directory is as deep as sun_path, so a socket bound beneath it is never bound at its path", async () => {
  let seen;
  await run({
    spawn: leavingNode("ok 1 - a\n1..1\n", 0, (temp) => {
      const socket = join(temp, "edge-Ab12Cd", "dolt.mysql.sock");
      mkdirSync(dirname(socket));
      const bound = spawnSync(process.execPath, ["-e", LISTEN, socket], { encoding: "utf8" });
      seen = { bytes: Buffer.byteLength(temp), said: bound.stdout.trim(), there: existsSync(socket) };
      rmSync(dirname(socket), { recursive: true });
    }),
    log: () => {},
  });
  assert.ok(seen.bytes >= SUN_PATH_BYTES, `${seen.bytes} bytes`);
  assert.equal(seen.there, false);
  // Linux binds as much of the path as sun_path holds, the temp directory's
  // own path, where a directory already is.
  if (process.platform === "linux") assert.equal(seen.said, "EADDRINUSE");
});

test("a run whose tests make anything beside the temp directory fails, naming each path", async () => {
  const said = [];
  let beside;
  const status = await run({
    spawn: leavingNode("ok 1 - a\n1..1\n", 0, (temp) => {
      beside = join(dirname(temp), "tttt");
      writeFileSync(beside, "");
    }),
    log: (line) => said.push(line),
  });
  assert.equal(status, 1);
  const text = said.join("\n");
  assert.match(text, /made 1 entry beside the temp directory/);
  assert.ok(said.includes(`  ${beside}`), text);
  assert.equal(existsSync(beside), false, "the run removes it with its directory");
});

test("the terminal still gets the full results, as before", async () => {
  let seen;
  await run({ spawn: (_exe, args) => { seen = args; return fakeNode("1..0\n", 0)(_exe, args); }, log: () => {} });
  assert.ok(seen.includes("--test-reporter-destination=stdout"));
  assert.equal(seen.filter((a) => a === "--test-reporter=tap").length, 2);
});

// ── a run that is stopped ────────────────────────────────────────────────

// A fake node whose tests are under way: what the runner started it with is
// kept, and `then` says what happens next.
const runningNode = (seen, then) => (exe, args, opts) => {
  const child = fakeChild();
  Object.assign(seen, { child, exe, args, opts, temp: opts.env.TMPDIR, scratch: dirname(tapFileOf(args)) });
  setImmediate(() => then(child));
  return child;
};

test("the tests are started in a process group of their own, and write where the run does", async () => {
  const seen = {};
  await run({ spawn: runningNode(seen, (child) => child.end(0)), log: () => {} });
  assert.equal(seen.opts.detached, true);
  assert.equal(seen.opts.stdio, "inherit");
});

test("a run listens for each stop signal while it is under way, and for none once it has ended", async () => {
  const signals = new EventEmitter();
  const seen = {};
  let during;
  await run({
    signals,
    spawn: runningNode(seen, (child) => {
      during = STOP_SIGNALS.map((signal) => signals.listenerCount(signal));
      child.end(0);
    }),
    log: () => {},
  });
  assert.deepEqual(during, STOP_SIGNALS.map(() => 1));
  assert.deepEqual(STOP_SIGNALS.map((signal) => signals.listenerCount(signal)), STOP_SIGNALS.map(() => 0));
});

for (const signal of STOP_SIGNALS) {
  test(`${signal} kills the tests, removes what the run made, and ends the run with the signal's status`, async () => {
    const signals = new EventEmitter();
    const said = [];
    const seen = {};
    const status = await run({
      signals,
      spawn: runningNode(seen, (child) => {
        // A test has made a directory and has not removed it yet, and one has
        // failed, when the signal comes.
        mkdirSync(join(seen.temp, "half-done-Ab12Cd"));
        writeFileSync(tapFileOf(seen.args), TAP);
        // It dies of the SIGKILL it is sent, as a process does.
        child.kill = (sent) => { child.kills.push(sent); child.end(null, sent); };
        signals.emit(signal, signal);
      }),
      log: (line) => said.push(line),
    });
    assert.equal(status, 128 + constants.signals[signal]);
    assert.deepEqual(seen.child.kills, ["SIGKILL"]);
    assert.equal(existsSync(seen.temp), false, "the run's temp directory");
    assert.equal(existsSync(dirname(seen.temp)), false, "and the directory that holds it");
    assert.equal(existsSync(seen.scratch), false, "and the one that held the results");
    // One line, and nothing of the tests: a killed test failed nothing and left nothing.
    assert.equal(said.length, 1, said.join("\n"));
    assert.equal(said[0], `\ncloister dev test: stopped by ${signal}: the tests were killed before they ended. The run reports no result.`);
    assert.deepEqual(STOP_SIGNALS.map((name) => signals.listenerCount(name)), STOP_SIGNALS.map(() => 0));
  });
}

test("a signal that follows the first kills the tests again, and the first names the status", async () => {
  const signals = new EventEmitter();
  const seen = {};
  const status = await run({
    signals,
    spawn: runningNode(seen, (child) => {
      signals.emit("SIGINT", "SIGINT");
      // The tests have not ended yet, and another signal comes.
      signals.emit("SIGTERM", "SIGTERM");
      child.end(null, "SIGKILL");
      // Their process is no longer this run's child, and is sent nothing more.
      signals.emit("SIGHUP", "SIGHUP");
    }),
    log: () => {},
  });
  assert.equal(status, 128 + constants.signals.SIGINT);
  assert.deepEqual(seen.child.kills, ["SIGKILL", "SIGKILL"]);
});

test("tests that cannot be killed are waited for, and the run says so", async () => {
  const signals = new EventEmitter();
  const said = [];
  const seen = {};
  const status = await run({
    signals,
    spawn: runningNode(seen, (child) => {
      child.kill = () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); };
      signals.emit("SIGTERM", "SIGTERM");
      setImmediate(() => child.end(0));
    }),
    log: (line) => said.push(line),
  });
  assert.equal(status, 128 + constants.signals.SIGTERM);
  assert.equal(said.length, 2, said.join("\n"));
  assert.match(said[0], /SIGTERM: the tests could not be killed .*: kill EPERM/);
  // They ended by themselves, and the run does not say it killed them.
  assert.equal(said[1], "\ncloister dev test: stopped by SIGTERM. The run reports no result.");
  assert.equal(existsSync(seen.temp), false);
});

test("a group with no process left is not a failure to kill it: the tests' exit follows", async () => {
  const signals = new EventEmitter();
  const said = [];
  const seen = {};
  const status = await run({
    signals,
    spawn: runningNode(seen, (child) => {
      child.kill = () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); };
      signals.emit("SIGINT", "SIGINT");
      child.end(0);
    }),
    log: (line) => said.push(line),
  });
  assert.equal(status, 128 + constants.signals.SIGINT);
  assert.deepEqual(said, ["\ncloister dev test: stopped by SIGINT. The run reports no result."]);
});

test("tests a signal ended that the run did not send: the run fails, and reports nothing of them", async () => {
  const said = [];
  const seen = {};
  const status = await run({
    spawn: runningNode(seen, (child) => {
      mkdirSync(join(seen.temp, "half-done-Ab12Cd"));
      writeFileSync(tapFileOf(seen.args), TAP);
      child.end(null, "SIGKILL");
    }),
    log: (line) => said.push(line),
  });
  assert.equal(status, 1);
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /SIGKILL ended the tests' process, and this run did not send it/);
  assert.equal(existsSync(seen.temp), false);
  assert.equal(existsSync(seen.scratch), false);
});

test("tests that cannot be started: the run ends with the error, and leaves nothing", async () => {
  const signals = new EventEmitter();
  const seen = {};
  await assert.rejects(
    run({
      signals,
      spawn: runningNode(seen, (child) => child.emit("error", new Error("spawn node ENOENT"))),
      log: () => {},
    }),
    /spawn node ENOENT/,
  );
  assert.equal(existsSync(seen.temp), false);
  assert.equal(existsSync(seen.scratch), false);
  assert.deepEqual(STOP_SIGNALS.map((name) => signals.listenerCount(name)), STOP_SIGNALS.map(() => 0));
});

// ── removing what the run made ───────────────────────────────────────────

// What the runner removes a directory with, where `refuses` says what one
// removal of a directory ends with instead: an error's code, or nothing.
// `removals` holds each directory it was asked to remove, in order.
const removing = (removals, refuses) => (directory, options) => {
  removals.push(directory);
  const code = refuses(directory, removals.filter((asked) => asked === directory).length);
  if (code) throw Object.assign(new Error(`${code}: rmdir '${directory}'`), { code });
  rmSync(directory, options);
};

test("a directory an entry was added to while it was removed is removed again, whole, and a stop is heard until it is gone", async () => {
  const signals = new EventEmitter();
  const seen = {};
  const removals = [];
  const heard = [];
  const status = await run({
    signals,
    spawn: runningNode(seen, (child) => child.end(0)),
    // A process that was killed finished what it was in: the first two
    // removals of the run's temp directory find it not empty.
    remove: removing(removals, (directory, nth) => {
      heard.push(STOP_SIGNALS.map((name) => signals.listenerCount(name)));
      return directory === dirname(seen.temp) && nth <= 2 ? "ENOTEMPTY" : null;
    }),
    log: () => {},
  });
  assert.equal(status, 0);
  assert.deepEqual(removals, [seen.scratch, dirname(seen.temp), dirname(seen.temp), dirname(seen.temp)]);
  assert.deepEqual(heard, removals.map(() => STOP_SIGNALS.map(() => 1)));
  assert.equal(existsSync(dirname(seen.temp)), false);
  assert.equal(existsSync(seen.scratch), false);
  assert.deepEqual(STOP_SIGNALS.map((name) => signals.listenerCount(name)), STOP_SIGNALS.map(() => 0));
});

test("a directory that something is added to at every removal: the run ends with an error that names it", async (t) => {
  const signals = new EventEmitter();
  const seen = {};
  const removals = [];
  t.after(() => rmSync(dirname(seen.temp), { recursive: true, force: true }));
  await assert.rejects(
    run({
      signals,
      spawn: runningNode(seen, (child) => child.end(0)),
      remove: removing(removals, (directory) => (directory === dirname(seen.temp) ? "ENOTEMPTY" : null)),
      log: () => {},
    }),
    (error) => {
      assert.equal(
        error.message,
        `${dirname(seen.temp)} is not removed: an entry was added to it during each of ${REMOVAL_TRIES} removals, so a process is still writing there (ENOTEMPTY: rmdir '${dirname(seen.temp)}')`,
      );
      assert.equal(error.cause.code, "ENOTEMPTY");
      return true;
    },
  );
  assert.equal(removals.filter((asked) => asked === dirname(seen.temp)).length, REMOVAL_TRIES);
  // The other directory was removed before it, and no signal is heard after.
  assert.equal(existsSync(seen.scratch), false);
  assert.deepEqual(STOP_SIGNALS.map((name) => signals.listenerCount(name)), STOP_SIGNALS.map(() => 0));
});

test("a directory that cannot be removed for another reason: the error is the run's at once, and the rest is done all the same", async (t) => {
  const signals = new EventEmitter();
  const seen = {};
  const removals = [];
  t.after(() => rmSync(seen.scratch, { recursive: true, force: true }));
  await assert.rejects(
    run({
      signals,
      spawn: runningNode(seen, (child) => child.end(0)),
      remove: removing(removals, (directory) => (directory === seen.scratch ? "EACCES" : null)),
      log: () => {},
    }),
    (error) => error.code === "EACCES",
  );
  assert.deepEqual(removals, [seen.scratch, dirname(seen.temp)]);
  assert.equal(existsSync(dirname(seen.temp)), false);
  assert.deepEqual(STOP_SIGNALS.map((name) => signals.listenerCount(name)), STOP_SIGNALS.map(() => 0));
});

// ── a real run, stopped ──────────────────────────────────────────────────

// A test that is still running when its run is stopped. It has made a
// directory, and started a process as a test starts one: in the tests' group.
// Both it and that process end by themselves in a minute, whatever becomes of
// the run, which is longer than the run is given to end them in.
const SLOW_TEST_MS = 60_000;
const SLOW_TEST = `
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("still running when the run is stopped", async () => {
  const made = mkdtempSync(join(tmpdir(), "made-by-a-test-"));
  const started = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${SLOW_TEST_MS})"], { stdio: "ignore" });
  writeFileSync(process.env.CLOISTER_STOPPED_RUN_SEEN, JSON.stringify({
    runner: process.ppid, file: process.pid, started: started.pid, made,
  }));
  await new Promise((resolve) => setTimeout(resolve, ${SLOW_TEST_MS}));
});
`;

/**
 * A checkout that holds SLOW_TEST alone, the temp directory its run is given
 * as the shell's, and the file the test says what it started in.
 */
function slowCheckout(t) {
  const dir = mkdtempSync(join(tmpdir(), "stopped-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "checkout");
  mkdirSync(join(root, "cli/test"), { recursive: true });
  // A checkout is a directory whose package.json names this package
  // (cli/lib/dev/checkout.mjs), and the run imports tsx from it.
  const { name } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "cli/test/slow.test.mjs"), SLOW_TEST);
  const temp = join(dir, "tmp");
  mkdirSync(temp);
  return { root, temp, seen: join(dir, "seen.json") };
}

/**
 * Whether a process is running. One that has ended and has not been reaped
 * still has an id, and a signal can still be sent to it, so its state is
 * read: `Z` is a process that has ended. An orphan stays one where the first
 * process of the machine reaps nothing, as in some containers.
 */
function isRunning(pid) {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  assert.equal(ps.error, undefined, `ps did not run: ${ps.error}`);
  const state = ps.stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

/** `found()`, once it is true, or the failure `otherwise` words when `ms` have passed. */
async function eventually(found, ms, otherwise) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (found()) return;
    if (Date.now() > deadline) assert.fail(otherwise());
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// What a terminal sends, and what a supervisor does. Each is sent to the run's
// own process alone, which is all a supervisor signals: Task passes on none of
// the signals it is sent.
for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`cloister dev test, sent ${signal} while its tests run: every process of theirs is killed, nothing is left, and it exits with the signal's status`, async (t) => {
    const { root, temp, seen } = slowCheckout(t);
    const env = { ...process.env, TMPDIR: temp, CLOISTER_STOPPED_RUN_SEEN: seen };
    // A run started from a test file is told it is one, and runs no file
    // (tools/harness-sandbox/test/nono-isolation-outer-sandbox.test.mjs).
    delete env.NODE_TEST_CONTEXT;
    const cli = spawn(process.execPath, [join(ROOT, "bin/cloister.mjs"), "dev", "test", "--dir", root], {
      env, stdio: ["ignore", "ignore", "pipe"],
    });
    // A test that fails leaves no run under way.
    t.after(() => { if (cli.exitCode === null && cli.signalCode === null) cli.kill("SIGKILL"); });
    let stderr = "";
    cli.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
    const over = new Promise((resolveOver, reject) => {
      cli.once("error", reject);
      cli.once("close", (status, by) => resolveOver({ status, signal: by }));
    });

    await eventually(() => existsSync(seen) || cli.exitCode !== null, 120_000, () => `the run's test did not start:\n${stderr}`);
    assert.equal(cli.exitCode, null, `the run ended before its test had started:\n${stderr}`);
    const { runner, file, started, made } = JSON.parse(readFileSync(seen, "utf8"));
    for (const pid of [runner, file, started]) assert.equal(isRunning(pid), true, `process ${pid} is running before the signal`);
    assert.equal(existsSync(made), true);

    // The run ends because its tests were killed, not because they ended: it
    // is given half the time they would take to end by themselves.
    cli.kill(signal);
    const late = new Promise((resolveLate) => {
      const timer = setTimeout(() => resolveLate(`the run had not ended ${SLOW_TEST_MS / 2000} seconds after ${signal}`), SLOW_TEST_MS / 2);
      t.after(() => clearTimeout(timer));
    });
    assert.deepEqual(await Promise.race([over, late]), { status: 128 + constants.signals[signal], signal: null }, stderr);

    // The tests' runner, the test file's process, and the process the test
    // started: each was killed before the run ended, and a killed process is
    // given ten seconds to be seen to have ended.
    await eventually(
      () => ![runner, file, started].some(isRunning),
      10_000,
      () => `still running after the run ended: ${[runner, file, started].filter(isRunning).join(", ")}`,
    );
    // The shell's temp directory holds the toolchain's caches, and nothing of the run's.
    assert.deepEqual(readdirSync(temp).filter((entry) => !toolCacheNames().includes(entry)), []);
    assert.equal(existsSync(made), false, "what the test made went with the run's temp directory");
    assert.ok(stderr.includes(`cloister dev test: stopped by ${signal}: the tests were killed before they ended.`), stderr);
    assert.doesNotMatch(stderr, /failing test|left \d+ entr|beside the temp directory/);
  });
}
