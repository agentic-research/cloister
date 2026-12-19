// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";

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

export function runNodeTests({
  root = process.cwd(),
  env = process.env,
  spawn = spawnSync,
  log = console.error,
} = {}) {
  const tests = discoverNodeTests(root);
  if (tests.length === 0) {
    throw new Error(`no Node tests found under ${resolve(root)}`);
  }
  // The same TAP goes to the terminal and to a file. The file is read back
  // only to say, last, WHICH tests failed: this run prints several thousand
  // lines and `task lint` interleaves other suites after it, so a failure is
  // otherwise one `not ok` line thousands of lines above the exit status. A
  // CI log viewer that keeps only the tail does not show it at all.
  const scratch = mkdtempSync(join(tmpdir(), "cloister-node-tests-"));
  const tapFile = join(scratch, "results.tap");
  // Every temp file the tests make goes to a directory of this run's own:
  // TMPDIR, which os.tmpdir() reads, is set to it. What is left there when
  // the run ends was left by a test, and fails the run: a test that leaves
  // its directory fills the disk one run at a time. The bundle test left 47
  // MB a run, unnoticed, until 6 GB of them had filled a machine and failed
  // a test that writes the workerd binary. A child a test starts with an
  // environment of its own does not inherit TMPDIR, and is not held to it.
  const { outer, temp } = runTempDirectory();
  try {
    const result = spawn(
      process.execPath,
      [
        "--import", "tsx", "--test",
        "--test-reporter=tap", "--test-reporter-destination=stdout",
        "--test-reporter=tap", `--test-reporter-destination=${tapFile}`,
        ...tests,
      ],
      { cwd: resolve(root), env: { ...env, TMPDIR: temp }, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    const status = result.signal ? 1 : (result.status ?? 1);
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
    rmSync(scratch, { recursive: true, force: true });
    // Recursive removal unlinks the cache's link; it does not follow it.
    rmSync(outer, { recursive: true, force: true });
  }
}
