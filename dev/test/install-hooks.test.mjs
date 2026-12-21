// dev/test/install-hooks.test.mjs
//
// `task install-hooks` installs each hook where git runs it: from a linked
// worktree as from the main checkout, and where core.hooksPath points. The
// tests push to a bare repository beside the fixture, so git itself decides
// which hook runs. The stand-in hook records the checkout it ran in and
// refuses the push, so nothing is sent.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { HOOKS, hooksDir, installedHook, installHooks, main } from "../install-hooks.mjs";

/** A hook that records the checkout it ran in, by `label`, and refuses the push. */
function standIn(label) {
  return `#!/bin/sh\nprintf '%s %s\\n' "${label}" "$(pwd -P)" >> "$HOOK_RECORD"\nexit 1\n`;
}

/**
 * A repository with dev/git-hooks/pre-push committed on main, a bare
 * repository to push to, and a linked worktree on a branch of its own.
 * Removed when the test `t` ends.
 */
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "install-hooks-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, "main");
  const worktree = join(dir, "worktree");
  const record = join(dir, "record");
  const env = {
    ...withoutRepositoryVariables(),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    HOOK_RECORD: record,
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  mkdirSync(join(main, HOOKS), { recursive: true });
  git(main, "-c", "init.defaultBranch=main", "init", "-q");
  writeFileSync(join(main, HOOKS, "pre-push"), standIn("main"));
  chmodSync(join(main, HOOKS, "pre-push"), 0o755);
  git(main, "add", "-A");
  // A fixture's commit needs no signature, and the test does not depend on
  // the machine's signing setup.
  git(main, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "hooks");
  git(dir, "init", "-q", "--bare", "remote.git");
  git(main, "remote", "add", "origin", join(dir, "remote.git"));
  git(main, "worktree", "add", "-q", "-b", "side", worktree);
  // The worktree's own hook differs from main's, as a branch's may.
  writeFileSync(join(worktree, HOOKS, "pre-push"), standIn("worktree"));

  /** Push `branch` from `cwd`; returns the lines the hooks recorded. */
  const push = (cwd, branch) => {
    rmSync(record, { force: true });
    const run = spawnSync("git", ["push", "-q", "origin", branch], { cwd, env, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(run.status, 0, "the stand-in hook refuses the push");
    return existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
  };
  return { dir, main, worktree, git, push };
}

test("from a linked worktree, the hook goes where git runs hooks, and each checkout runs its own", (t) => {
  const { main: checkout, worktree, git, push } = fixture(t);
  assert.notEqual(git(worktree, "rev-parse", "--git-dir").trim(), git(worktree, "rev-parse", "--git-common-dir").trim(), "the worktree is a linked one");

  const written = installHooks(worktree);
  assert.deepEqual(written, [join(checkout, ".git", "hooks", "pre-push")], "installed in the directory every worktree shares");
  assert.equal(readFileSync(written[0], "utf8"), installedHook("pre-push"));

  assert.deepEqual(push(worktree, "side"), [`worktree ${worktree}`], "a push from the worktree runs the worktree's hook");
  assert.deepEqual(push(checkout, "main"), [`main ${checkout}`], "a push from the main checkout runs its own");

  git(checkout, "worktree", "remove", "--force", worktree);
  assert.deepEqual(push(checkout, "main"), [`main ${checkout}`], "removing the worktree that installed it leaves the hook working");
});

test("a link this task installed before is replaced, and the file it points to is left as it was", (t) => {
  const { main: checkout, push } = fixture(t);
  const target = join(hooksDir(checkout), "pre-push");
  const linked = join(checkout, HOOKS, "pre-push");
  const before = readFileSync(linked, "utf8");
  mkdirSync(hooksDir(checkout), { recursive: true });
  symlinkSync(linked, target);

  installHooks(checkout);
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(readFileSync(target, "utf8"), installedHook("pre-push"));
  assert.equal(readFileSync(linked, "utf8"), before, "the script is not written through the link");
  assert.deepEqual(push(checkout, "main"), [`main ${checkout}`]);

  installHooks(checkout);
  assert.equal(readFileSync(target, "utf8"), installedHook("pre-push"), "running it again replaces its own script");
});

test("a hook this task did not install is left as it is, and the task fails naming it", (t) => {
  const { main: checkout } = fixture(t);
  const target = join(hooksDir(checkout), "pre-push");
  mkdirSync(hooksDir(checkout), { recursive: true });
  writeFileSync(target, "#!/bin/sh\necho mine\n");

  assert.throws(() => installHooks(checkout), (error) => error.message.startsWith(`${target} is a hook this task did not install`));
  assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho mine\n");

  const written = [];
  const collect = { write: (text) => written.push(text) };
  assert.equal(main(checkout, { out: collect, err: collect }), 1);
  assert.match(written.join(""), /^install-hooks: .* is a hook this task did not install/);
});

test("with core.hooksPath set, the hook goes there, made if it is not there yet", (t) => {
  const { dir, main: checkout, git, push } = fixture(t);
  const elsewhere = join(dir, "hooks", "elsewhere");
  git(checkout, "config", "core.hooksPath", elsewhere);

  assert.deepEqual(installHooks(checkout), [join(elsewhere, "pre-push")]);
  assert.deepEqual(push(checkout, "main"), [`main ${checkout}`]);
});
