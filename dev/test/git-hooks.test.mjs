// dev/test/git-hooks.test.mjs
//
// Contract tests for local git hooks. The hook is read as text on purpose:
// it should stay a small shell script, while the test pins the operational
// invariants that caused real push friction. One test runs it, with
// stand-ins for pnpm and Task, to see what the gate is given. The Taskfile is
// read by its parser (`taskGraph`).

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { taskGraph } from "../../lint/lib/taskfiles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

function read(rel) {
  return readFileSync(resolve(REPO_ROOT, rel), "utf8");
}

test("pre-push hook honors package.json packageManager before running Task", () => {
  const hook = read("dev/git-hooks/pre-push");

  assert.match(hook, /package\.json/, "hook must read package.json");
  assert.match(hook, /packageManager/, "hook must honor packageManager");
  assert.match(hook, /pnpm@\$\{EXPECTED_PNPM_VERSION\}|\$PACKAGE_MANAGER/, "hook must derive/use the pinned pnpm spec");
  assert.match(hook, /corepack/, "hook should use Corepack when a matching pnpm is not already on PATH");
  assert.match(hook, /mktemp -d/, "hook should isolate selected pnpm in a temp shim dir");
  // Only pnpm gets exposed — prepending the whole install dir would also
  // shadow whichever `node`/`task` the hook resolves.
  assert.match(hook, /"\$PNPM_SHIM_DIR\/pnpm"/, "hook should place only pnpm in the shim dir");
  assert.match(
    hook,
    /export PATH="\$PNPM_SHIM_DIR:\$PATH"/,
    "hook should prepend only the shim dir, not the pnpm install dir",
  );
  // The shim must EXEC the resolved pnpm by ABSOLUTE path, never symlink to
  // it. The standalone pnpm launcher locates its payload via `dirname "$0"`,
  // so a symlink into a temp dir resolves to a non-existent
  // `.tools/pnpm/<ver>/...` and the launcher dies before printing a version —
  // which surfaced as the baffling `expected <the pinned pnpm> after
  // activation, got pnpm ` (empty version). Regression guard for that push
  // failure.
  assert.match(
    hook,
    /exec "%s" "\$@"/,
    "hook shim must exec the resolved pnpm by absolute path",
  );
  assert.doesNotMatch(
    hook,
    /ln -s .*PNPM_BIN/,
    'hook must NOT symlink the pnpm launcher — dirname "$0" payload resolution breaks',
  );
  assert.match(hook, /pnpm --version|\$PNPM_BIN --version|\$candidate" --version/, "hook must verify the selected pnpm version");
  // Non-regex substring checks (operator standing rule): the hook runs the
  // pre-push Taskfile target without --force, which would run again every
  // check that passed on the tree being pushed (dev/tree-stamp.mjs).
  // cloister-8e40ad, cloister-ca2582.
  assert.ok(hook.includes("task pre-push"), "hook runs the pre-push Taskfile target");
  assert.ok(!hook.includes("task --force pre-push"), "hook must NOT force every task to run again");
});

test("the gate is given no variable that names a repository, so git run in a fixture writes the fixture's", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pre-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const stubs = join(dir, "bin");
  const record = join(dir, "record");
  for (const d of [repo, stubs, record]) mkdirSync(d);
  const clean = withoutRepositoryVariables();
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: clean, encoding: "utf8" }).split("\n").filter(Boolean);

  // The checkout being pushed: the pnpm package.json names, and one file in its index.
  const { packageManager } = JSON.parse(read("package.json"));
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ packageManager })}\n`);
  git(repo, "init", "-q");
  git(repo, "add", "package.json");

  // A pnpm that reports that version, and a Task that records what it is
  // given, then does what a test does in a fixture of its own.
  const stub = (name, lines) => {
    writeFileSync(join(stubs, name), `#!/bin/sh\n${lines.join("\n")}\n`);
    chmodSync(join(stubs, name), 0o755);
  };
  stub("pnpm", [`echo ${packageManager.slice("pnpm@".length)}`]);
  stub("task", [
    "set -e",
    `node -e 'process.stdout.write(JSON.stringify({ cwd: process.cwd(), env: process.env }))' > "$HOOK_RECORD/run.json"`,
    'mkdir "$HOOK_RECORD/fixture"',
    'cd "$HOOK_RECORD/fixture"',
    "git init -q",
    "echo planted > planted",
    "git add -A",
  ]);

  // What git exports to a hook: run from a worktree, GIT_DIR names the
  // worktree's directory, and a commit's hooks are given GIT_INDEX_FILE.
  const run = spawnSync(join(REPO_ROOT, "dev/git-hooks/pre-push"), [], {
    cwd: repo,
    env: {
      ...clean,
      PATH: `${stubs}${delimiter}${process.env.PATH}`,
      HOOK_RECORD: record,
      GIT_DIR: join(repo, ".git"),
      GIT_INDEX_FILE: join(repo, ".git", "index"),
      GIT_PREFIX: "",
    },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);

  const given = JSON.parse(readFileSync(join(record, "run.json"), "utf8"));
  const local = git(repo, "rev-parse", "--local-env-vars");
  assert.deepEqual(local.filter((name) => name in given.env), [], "no variable git names as local to a repository reaches the gate");
  assert.equal(given.cwd, realpathSync(repo), "the gate runs at the checkout's root");
  assert.deepEqual(git(repo, "ls-files"), ["package.json"], "the checkout's index is as it was");
  assert.deepEqual(git(join(record, "fixture"), "ls-files"), ["planted"], "the fixture's git wrote the fixture's own repository");
});

test("Taskfile pre-push runs the strict gate once instead of lint plus verify twice", () => {
  const graph = taskGraph(REPO_ROOT);
  const ci = graph.get("ci");
  const prePush = graph.get("pre-push");
  assert.ok(ci && prePush, "the root Taskfile must declare ci and pre-push");

  const ciRuns = [...ci.deps, ...ci.calls];
  assert.ok(
    !(ciRuns.includes("lint") && ciRuns.includes("verify")),
    "ci must not invoke lint and then verify; verify already depends on lint",
  );
  assert.deepEqual(prePush.deps, ["verify"], "pre-push should depend directly on the strict verify gate");
  assert.ok(
    ![...prePush.deps, ...prePush.calls].includes("ci"),
    "pre-push should not route through ci when ci exists for human/CI mirroring",
  );
});
