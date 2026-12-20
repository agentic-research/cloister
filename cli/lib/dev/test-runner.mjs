// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { constants, tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";

import { STOP_SIGNALS } from "../stop-signals.mjs";

function discoverIn(root, directory, accepts) {
  const absolute = resolve(root, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isFile() && accepts(entry.name))
    .map((entry) => `${directory}/${entry.name}`);
}

/** As discoverIn, and one level of area subdirectories (cli/test/<area>/). */
function discoverWithAreas(root, directory, accepts) {
  const absolute = resolve(root, directory);
  if (!existsSync(absolute)) return [];
  const areas = readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "fixtures")
    .map((entry) => `${directory}/${entry.name}`);
  return [directory, ...areas].flatMap((dir) => discoverIn(root, dir, accepts));
}

/**
 * Discover the repository's Node test suites by convention.
 *
 * Each area keeps its tests beside it, in its own `test/` directory; cli/test is
 * grouped once more by the part of the CLI under test. The nono checks stay next
 * to the native harness they exercise and use a `nono-` prefix. The separately
 * built harness-binary test is intentionally owned by `task harness:binary:test`.
 */
/** Where Node test suites live: one `test/` per area, beside the code it tests. */
export const NODE_TEST_DIRS = Object.freeze(["cli/test", "lint/test", "gen/test", "dev/test"]);

export function discoverNodeTests(root = process.cwd()) {
  return [
    ...NODE_TEST_DIRS.flatMap((dir) => discoverWithAreas(root, dir, (name) => name.endsWith(".test.mjs"))),
    ...discoverIn(
      root,
      "tools/harness-sandbox/test",
      (name) => name.startsWith("nono-") && name.endsWith(".test.mjs"),
    ),
  ].sort();
}

/**
 * The failing tests in a TAP stream: each `not ok` line with the block under
 * it, up to the line that closes the block. A skipped or todo test is `ok`.
 */
export function failedTests(tap) {
  const failures = [];
  let open = null;
  for (const line of tap.split("\n")) {
    if (/^\s*not ok \d+/.test(line)) {
      if (open) failures.push(open);
      open = [line];
    } else if (open) {
      open.push(line);
      if (line.trim() === "...") { failures.push(open); open = null; }
    }
  }
  if (open) failures.push(open);
  // A failing subtest fails its parent too: report the innermost, once.
  return failures.filter((f) => !/subtestsFailed|[0-9]+ subtests? failed/.test(f.join("\n"))).map((f) => f.join("\n"));
}

/**
 * The directory tsx keeps its transform cache in, under the temp directory:
 * `tsx-<effective uid>`, or the user's name where there is no uid
 * (tsx's dist/temporary-directory module).
 */
export const tsxCacheName = () => `tsx-${process.geteuid ? process.geteuid() : userInfo().username}`;

/**
 * The directory Node keeps its compile cache in, under the temp directory,
 * for a process that calls `module.enableCompileCache()` and names no other
 * (and NODE_COMPILE_CACHE names none). npm turns the cache on, TypeScript's
 * `tsc` does, and so does a pnpm 10 before it switches to the release
 * package.json pins.
 */
export const NODE_COMPILE_CACHE_NAME = "node-compile-cache";

/**
 * The caches the toolchain keeps under the temp directory, by name. Each is
 * a tool's own, kept from one run to the next, and nothing a test made.
 */
export const toolCacheNames = () => [tsxCacheName(), NODE_COMPILE_CACHE_NAME];

/**
 * The bytes a unix socket's path is given, `sockaddr_un.sun_path`: 108 on
 * Linux, 104 on macOS.
 */
export const SUN_PATH_BYTES = 108;

/**
 * A temp directory for one run, which the run fails for leaving anything in
 * (`runNodeTests`). In it, each cache the toolchain keeps under the temp
 * directory (`toolCacheNames`) is a link to the one the shell's temp
 * directory holds, so a run starts with it warm, and the link is the run's
 * own, not something a test left. Without the link, which tool is on PATH
 * decides whether a run fails: a test that starts pnpm left Node's compile
 * cache here when the pnpm found first was a pnpm 10.
 *
 * Its path is SUN_PATH_BYTES long or longer, so no unix socket beneath it
 * fits sun_path, on any machine. A test that binds a socket makes its
 * directory under /tmp, as `cluster up` does (makeChannelDir,
 * cli/lib/cluster/up.mjs): the shell's temp directory is some 50 bytes deep
 * on macOS and deeper in a sandbox, so a socket beneath it fits on one machine
 * and not on the next. Node binds a path too long for sun_path at as much of
 * it as fits: on Linux, this directory's own path, so the listen fails
 * (EADDRINUSE); where sun_path is shorter, a name beside this directory, in
 * `outer`, which the run reports.
 *
 * @returns {{ outer: string, temp: string }} the directory the run removes, and TMPDIR, in it
 */
function runTempDirectory() {
  const outer = mkdtempSync(join(tmpdir(), "cloister-tmp-"));
  const temp = join(outer, "t".repeat(Math.max(1, SUN_PATH_BYTES - Buffer.byteLength(outer) - 1)));
  mkdirSync(temp);
  for (const name of toolCacheNames()) {
    const cache = join(tmpdir(), name);
    mkdirSync(cache, { recursive: true });
    symlinkSync(cache, join(temp, name));
  }
  return { outer, temp };
}

/** How many times a directory of the run's is removed before the run says it cannot be (`removeAll`). */
export const REMOVAL_TRIES = 10;

/**
 * Remove a directory of the run's, and all in it. A process that is killed
 * finishes the system call it is in, so an entry can appear in a directory
 * after every process that writes there was killed, and after the removal
 * listed it. The directory is then not empty when its own turn comes
 * (ENOTEMPTY). A thread that was killed adds one entry at most, so the whole
 * removal is done again, which removes what appeared.
 *
 * Node's own retry (`maxRetries`) is not that on every Node the package runs
 * on. Node 22 tries the directory again without removing what appeared in
 * it, so it waits, and fails as before.
 *
 * A process the run did not kill may add without end: one a test gave a
 * group of its own. So the removals are counted, and the run then ends with
 * an error that names the directory.
 *
 * @param {string} directory
 * @param {typeof rmSync} remove
 */
function removeAll(directory, remove) {
  for (let tries = 1; ; tries += 1) {
    try {
      remove(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== "ENOTEMPTY") throw error;
      if (tries === REMOVAL_TRIES) {
        throw new Error(
          `${directory} is not removed: an entry was added to it during each of ${REMOVAL_TRIES} removals, so a process is still writing there (${error.message})`,
          { cause: error },
        );
      }
    }
  }
}

/** The status a shell gives a process that a signal ended: 128 plus the signal's number. */
const signalStatus = (signal) => 128 + constants.signals[signal];

/**
 * Kill the tests: every process of the group their process leads, which is
 * the tests' runner, each test file's process, and what a test started
 * without giving it a group of its own. SIGKILL, which no process hears: once
 * the leader has ended, every process of the group has been killed, so the
 * run waits for nothing more and no grace period is counted. A test's own
 * cleanup does not run. What a test made in the temp directory is removed
 * with that directory. What one made elsewhere is left: a socket's directory
 * under /tmp, and a process it gave a group of its own.
 *
 * Only while the leader is this run's child. Its id is the group's, and once
 * it has been reaped the id names nothing this run started, and may come to
 * name another program's group (signalGroup, dev/cluster-dev.mjs).
 *
 * @returns {string | null} why the tests could not be killed, or null
 */
function killTests(child) {
  if (child.exitCode !== null || child.signalCode !== null) return null;
  try {
    // A process that was started has an id. What stands in for one in a
    // test has none, and is asked itself.
    if (typeof child.pid === "number") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch (error) {
    // ESRCH: every process of the group has ended, and the leader's exit follows.
    if (error.code !== "ESRCH") return error.message;
  }
  return null;
}

/**
 * Run the Node tests, and say last what the run found.
 *
 * The tests run in a process group of their own, so a signal from the
 * terminal reaches this process alone, which decides what becomes of them,
 * as `cloister cluster up` decides for its runs. A signal that asks a command
 * to stop (STOP_SIGNALS) kills the tests, removes the run's directories and
 * ends the run with the signal's status.
 *
 * The run waits for the tests without blocking, because a Node process hears
 * no signal inside a synchronous call: a signal ends it there, with its
 * directories left and, when the signal was sent to it alone, its tests
 * still running. Killed outright (SIGKILL), it still leaves both.
 *
 * @param {object} [o]
 * @param {string} [o.root] the checkout
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {typeof nodeSpawn} [o.spawn]
 * @param {{on: Function, off: Function}} [o.signals] where a stop signal is heard
 * @param {typeof rmSync} [o.remove] what removes a directory and all in it, once
 * @param {(line: string) => void} [o.log]
 * @returns {Promise<number>} the run's exit status
 */
export async function runNodeTests({
  root = process.cwd(),
  env = process.env,
  spawn = nodeSpawn,
  signals = process,
  remove = rmSync,
  log = console.error,
} = {}) {
  const tests = discoverNodeTests(root);
  if (tests.length === 0) {
    throw new Error(`no Node tests found under ${resolve(root)}`);
  }
  // A stop is heard from here, before the run has made anything, until what
  // it made is removed. The first signal is the one the run's status names;
  // one that follows while the tests are ending kills them again, which
  // changes nothing.
  let stopped = null;
  let child = null;
  const onStop = (signal) => {
    stopped ??= signal;
    const problem = child === null ? null : killTests(child);
    if (problem !== null) log(`\ncloister dev test: ${signal}: the tests could not be killed (process group ${child.pid}): ${problem}`);
  };
  for (const signal of STOP_SIGNALS) signals.on(signal, onStop);
  let scratch = null;
  let outer = null;
  try {
    // The same TAP goes to the terminal and to a file. The file is read back
    // only to say, last, WHICH tests failed: this run prints several thousand
    // lines and `task lint` interleaves other suites after it, so a failure is
    // otherwise one `not ok` line thousands of lines above the exit status. A
    // CI log viewer that keeps only the tail does not show it at all.
    scratch = mkdtempSync(join(tmpdir(), "cloister-node-tests-"));
    const tapFile = join(scratch, "results.tap");
    // Every temp file the tests make goes to a directory of this run's own:
    // TMPDIR, which os.tmpdir() reads, is set to it. What is left there when
    // the tests end was left by a test, and fails the run: a test that leaves
    // its directory fills the disk one run at a time. The bundle test left 47
    // MB a run, unnoticed, until 6 GB of them had filled a machine and failed
    // a test that writes the workerd binary. A child a test starts with an
    // environment of its own does not inherit TMPDIR, and is not held to it.
    const made = runTempDirectory();
    outer = made.outer;
    const { temp } = made;
    child = spawn(
      process.execPath,
      [
        "--import", "tsx", "--test",
        "--test-reporter=tap", "--test-reporter-destination=stdout",
        "--test-reporter=tap", `--test-reporter-destination=${tapFile}`,
        ...tests,
      ],
      // detached: a session and a process group of the tests' own. They have
      // no controlling terminal, as in CI, and still write to this one.
      { cwd: resolve(root), env: { ...env, TMPDIR: temp }, stdio: "inherit", detached: true },
    );
    const result = await new Promise((ended) => {
      child.once("error", (error) => ended({ error }));
      child.once("exit", (status, signal) => ended({ status, signal }));
    });
    if (result.error) throw result.error;
    // Tests that did not run to their end are not reported on: one that was
    // killed failed nothing, and what it had made by then it did not leave.
    if (stopped !== null) {
      const killed = result.signal === "SIGKILL" ? ": the tests were killed before they ended" : "";
      log(`\ncloister dev test: stopped by ${stopped}${killed}. The run reports no result.`);
      return signalStatus(stopped);
    }
    if (result.signal) {
      log(`\ncloister dev test: ${result.signal} ended the tests' process, and this run did not send it. The run reports no result, and a test's process may still be running.`);
      return 1;
    }
    const status = result.status ?? 1;
    if (status !== 0) {
      const failures = existsSync(tapFile) ? failedTests(readFileSync(tapFile, "utf8")) : [];
      log(`\ncloister dev test: ${failures.length} failing test(s)${failures.length ? ":" : " found in the results; the run itself failed (see above)"}`);
      for (const failure of failures) log(`\n${failure}`);
    }
    const caches = toolCacheNames();
    const left = readdirSync(temp).filter((name) => !caches.includes(name)).sort();
    if (left.length > 0) {
      log(`\ncloister dev test: the tests left ${left.length} entr${left.length === 1 ? "y" : "ies"} in the temp directory, which a test removes when it is done with it (each name begins with the prefix the test gave mkdtemp):`);
      for (const name of left) log(`  ${name}`);
    }
    // The run makes nothing beside TMPDIR. A socket bound beneath it is bound
    // here, at as much of its path as sun_path holds.
    const beside = readdirSync(outer).filter((name) => name !== basename(temp)).sort();
    if (beside.length > 0) {
      log(`\ncloister dev test: the tests made ${beside.length} entr${beside.length === 1 ? "y" : "ies"} beside the temp directory: a unix socket bound beneath it, whose path sun_path cannot hold, is bound at as much of the path as fits. A test binds a socket under /tmp, as \`cluster up\` does (makeChannelDir, cli/lib/cluster/up.mjs):`);
      for (const name of beside) log(`  ${join(outer, name)}`);
    }
    if (left.length > 0 || beside.length > 0) return status === 0 ? 1 : status;
    return status;
  } finally {
    // Each of the three is done whatever becomes of the one before it, and a
    // directory that is not removed is the error the run ends with. The
    // signals are heard until both are gone.
    try {
      if (scratch !== null) removeAll(scratch, remove);
    } finally {
      try {
        // Recursive removal unlinks the cache's link; it does not follow it.
        if (outer !== null) removeAll(outer, remove);
      } finally {
        for (const signal of STOP_SIGNALS) signals.off(signal, onStop);
      }
    }
  }
}
