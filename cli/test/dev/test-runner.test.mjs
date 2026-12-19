// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Node test runner says, last, which tests failed. Its output is several
// thousand lines and other suites print after it, so without that a failure
// is one line far above the exit status, and a log viewer that keeps only the
// tail does not show it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  NODE_COMPILE_CACHE_NAME, SUN_PATH_BYTES, failedTests, runNodeTests, toolCacheNames, tsxCacheName,
} from "../../lib/dev/test-runner.mjs";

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

// A fake node: it writes the TAP file the runner asked for, and exits as told.
const fakeNode = (tap, status) => (_exe, args) => {
  const dest = args.filter((a) => a.startsWith("--test-reporter-destination=")).map((a) => a.split("=")[1]).find((d) => d !== "stdout");
  writeFileSync(dest, tap);
  return { status, signal: null };
};

test("a failing run ends by naming the failing tests", () => {
  const said = [];
  const status = runNodeTests({ root: ROOT, spawn: fakeNode(TAP, 1), log: (line) => said.push(line) });
  assert.equal(status, 1);
  const text = said.join("\n");
  assert.match(text, /2 failing test\(s\):/);
  assert.match(text, /the child that is wrong/);
  assert.match(text, /wrong at the top/);
});

test("a passing run says nothing more", () => {
  const said = [];
  assert.equal(runNodeTests({ root: ROOT, spawn: fakeNode("ok 1 - a\n1..1\n", 0), log: (line) => said.push(line) }), 0);
  assert.deepEqual(said, []);
});

// A fake node that, before it writes its results, does what `leave` does in
// the temp directory it was given.
const leavingNode = (tap, status, leave) => (exe, args, opts) => {
  leave(opts.env.TMPDIR);
  return fakeNode(tap, status)(exe, args);
};

test("the tests run with a temp directory of the run's own, which holds each tool's cache as a link and is removed after", () => {
  let seen;
  const status = runNodeTests({
    root: ROOT,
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

test("a process that turns on Node's compile cache leaves nothing in the run's temp directory", () => {
  const said = [];
  const seen = {};
  const status = runNodeTests({
    root: ROOT,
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

test("a run whose tests leave anything in the temp directory fails, naming each entry", () => {
  const said = [];
  const status = runNodeTests({
    root: ROOT,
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

test("a failing run that also leaves something keeps its status, and says both", () => {
  const said = [];
  const status = runNodeTests({
    root: ROOT,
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

test("the temp directory is as deep as sun_path, so a socket bound beneath it is never bound at its path", () => {
  let seen;
  runNodeTests({
    root: ROOT,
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

test("a run whose tests make anything beside the temp directory fails, naming each path", () => {
  const said = [];
  let beside;
  const status = runNodeTests({
    root: ROOT,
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

test("the terminal still gets the full results, as before", () => {
  let seen;
  runNodeTests({ root: ROOT, spawn: (_exe, args) => { seen = args; return fakeNode("1..0\n", 0)(_exe, args); }, log: () => {} });
  assert.ok(seen.includes("--test-reporter-destination=stdout"));
  assert.equal(seen.filter((a) => a === "--test-reporter=tap").length, 2);
});
