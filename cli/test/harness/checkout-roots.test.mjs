// SPDX-License-Identifier: AGPL-3.0-or-later
//
// No grant of a confined run reaches a tree the run is served from (ADR-0042,
// amended 2026-12-21), or a directory that holds the operator's credentials
// (amended 2026-12-22), or the directory runs keep the gateway's variables in
// (amended 2026-12-22), or the one they keep the receipts their harness shim
// verifies in (ADR-0040, amended 2026-12-24). The checkout `wrangler dev` runs the gateway from holds
// the vault's key (.env.local), the gateway's stored state
// (.wrangler/) and the code wrangler reloads when it changes, and a companion
// Worker's directory holds its own. A run once granted the directory it was
// started in when it was given none, and `task harness:dev` named the checkout
// itself. The sandbox applies grants alone, so a credential directory inside a
// grant cannot be carved out of it: the run's deny list of them was never
// applied.
//
// These hold a run and its dry run to the rule on a machine of the test's own:
// every root a command names, every grant every confined run is given, and
// every name of one directory (a link to it is the directory).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  describeRun, LaunchUsageError, PreconditionError, resolvePlan, validateWorkdirSet,
} from "../../lib/harness/launch.mjs";
import { servingTrees, withheldOverlaps } from "../../lib/harness/run-filesystem.mjs";
import { DEFAULT_TARGET, loadHarnessConfig } from "../../lib/harness/targets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
const NO_SYSTEM = { readDirectories: [], readWriteDirectories: [], readFiles: [] };

/** A directory of the test's own, removed when it ends. */
function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A machine of the test's own: a checkout, a home, a temporary directory and a
 * repository, each apart from the others, and a harness and confinement helper
 * at paths the plan only names.
 */
function machine(t) {
  const root = scratch(t, "checkout-roots-root-");
  const home = scratch(t, "checkout-roots-home-");
  const temporary = scratch(t, "checkout-roots-tmp-");
  const repo = scratch(t, "checkout-roots-repo-");
  const deps = {
    env: {},
    homedir: () => home,
    tmpdir: () => temporary,
    getuid: () => 4242,
    systemGrants: () => NO_SYSTEM,
    companionWorkers: () => [],
    loadHarnessConfig: async () => ({ ...SHIPPED, skills: [] }),
    exists: () => true,
    execFileSync: (/** @type {string} */ file) => {
      if (file === "which") return "/nonexistent-harness/bin/harness\n";
      return assert.fail(`a plan starts nothing: ${file}`);
    },
    realpathSync: (/** @type {string} */ path) => path,
    resolveNativeHelper: () => "/nonexistent-cloister/libexec/cloister-harness",
    writeFileSync: () => assert.fail("a plan writes nothing"),
    mkdirSync: () => assert.fail("a plan makes nothing"),
  };
  return { root, home, temporary, repo, deps };
}

/** A confined run's request, served from `root` and confined to `workdirs`. */
function request(root, workdirs, extra = {}) {
  return {
    root,
    targetName: null,
    setupOnly: true,
    wantsAudit: true,
    credentialEnv: {},
    sandbox: { provider: "nono", workdirs, label: "--repo" },
    ...extra,
  };
}

/** What `promise` rejects with; a failure when it resolves. */
async function refusal(promise, what) {
  return promise.then(() => assert.fail(`${what} was not refused`), (error) => error);
}

test("a --repo that is the checkout, lies inside it or holds it is refused, by a run and its dry run alike", async (t) => {
  const { root, deps } = machine(t);
  mkdirSync(join(root, "src"));
  const link = join(scratch(t, "checkout-roots-link-"), "checkout");
  symlinkSync(root, link);
  const cases = [
    [root, `--repo ${root} is the checkout that serves this run.`],
    [join(root, "src"), `--repo ${join(root, "src")} lies inside the checkout that serves this run (${root}).`],
    [dirname(root), `--repo ${dirname(root)} holds the checkout that serves this run (${root}).`],
    // A link to the checkout is the checkout.
    [link, `--repo ${link} is the checkout that serves this run.`],
    ["/", `--repo / holds the checkout that serves this run (${root}).`],
  ];
  for (const [repo, line] of cases) {
    const run = await refusal(resolvePlan(request(root, [repo]), deps), `--repo ${repo}`);
    // The command named it, so the command is what to change: exit 2.
    assert.ok(run instanceof LaunchUsageError, `--repo ${repo}: ${run}`);
    assert.ok(run.message.startsWith(`${line}\n`), run.message);
    assert.match(run.message, /\(ADR-0042\)\. To have an agent work on cloister itself, give it a checkout of its own \(git worktree add\)/);
    const dry = await refusal(describeRun(request(root, [repo]), deps), `a dry run with --repo ${repo}`);
    assert.ok(dry instanceof LaunchUsageError, `--repo ${repo}: ${dry}`);
    assert.equal(dry.message, run.message, "the dry run refuses in the run's words");
  }
});

test("a checkout that does not exist yet is held by where it would be", async (t) => {
  const { root, deps } = machine(t);
  const absent = join(root, "not-yet");
  const run = await refusal(resolvePlan(request(absent, [root]), deps), "a --repo holding a missing checkout");
  assert.ok(run instanceof LaunchUsageError, String(run));
  assert.ok(run.message.startsWith(`--repo ${root} holds the checkout that serves this run (${absent}).\n`), run.message);
});

test("a --repo apart from the checkout is planned, and every grant is held, not only the roots", async (t) => {
  const { root, repo, deps } = machine(t);
  const plan = await resolvePlan(request(root, [repo]), deps);
  assert.deepEqual(plan.sandbox.workdirs, [repo]);
  assert.deepEqual(
    plan.sandbox.filesystem.grants.filter((grant) => grant.workspace).map((grant) => grant.path),
    [repo],
    "the roots the command names are the grants a refusal blames on it",
  );
  assert.deepEqual(plan.companions, []);
  const described = await describeRun(request(root, [repo]), deps);
  assert.equal(described.confined.withheld, null);
});

test("a directory every confined run is granted that reaches the checkout refuses a run, and the dry run reports it", async (t) => {
  const { root, repo, deps } = machine(t);
  const held = {
    ...deps,
    systemGrants: () => ({ ...NO_SYSTEM, readDirectories: [dirname(root)] }),
  };
  const line =
    `the system directory ${dirname(root)}, which every confined run may read, holds the checkout ` +
    `that serves this run (${root}).`;
  const run = await refusal(resolvePlan(request(root, [repo]), held), "a system grant holding the checkout");
  // The machine's, not the command's: a precondition, exit 2.
  assert.ok(run instanceof PreconditionError && !(run instanceof LaunchUsageError), String(run));
  assert.equal(run.exitCode, 2);
  assert.ok(run.message.startsWith(`${line}\n`), run.message);
  // The dry run reports what it finds of the machine, in the run's words, and
  // refuses nothing.
  const described = await describeRun(request(root, [repo]), held);
  assert.equal(described.confined.withheld, run.message);
});

test("a --repo that is, holds or lies inside a directory that holds credentials is refused", async (t) => {
  const { root, home, deps } = machine(t);
  mkdirSync(join(home, ".ssh"));
  const why = "A directory that holds your credentials is reached by no grant of a confined run";
  // The home holds all three, whether each exists or not, and the directories
  // runs keep the gateway's variables and their receipts in, which are
  // cloister's state there.
  const run = await refusal(resolvePlan(request(root, [home]), deps), "--repo $HOME");
  assert.ok(run instanceof LaunchUsageError, String(run));
  assert.ok(
    run.message.startsWith([
      `--repo ${home} holds a directory that holds your credentials (${join(home, ".ssh")}).`,
      `--repo ${home} holds a directory that holds your credentials (${join(home, ".aws")}).`,
      `--repo ${home} holds a directory that holds your credentials (${join(home, ".config/gcloud")}).`,
      `--repo ${home} holds the directory runs keep the gateway's variables in (${join(home, ".local/state/cloister/harness-runs")}).`,
      `--repo ${home} holds the directory runs keep the receipts their harness shim verifies in (${join(home, ".local/state/cloister/harness-receipts")}).`,
      why,
    ].join("\n")),
    run.message,
  );
  const inside = await refusal(resolvePlan(request(root, [join(home, ".ssh")]), deps), "--repo ~/.ssh");
  assert.ok(inside instanceof LaunchUsageError, String(inside));
  assert.ok(inside.message.startsWith(`--repo ${join(home, ".ssh")} is a directory that holds your credentials.\n${why}`), inside.message);
  const dry = await refusal(describeRun(request(root, [home]), deps), "a dry run with --repo $HOME");
  assert.equal(dry.message, run.message, "the dry run refuses in the run's words");
});

test("a --repo that holds the directories runs keep their variables and receipts in is refused, and the state directory moves them", async (t) => {
  const { root, home, repo, deps } = machine(t);
  const state = join(home, ".local/state");
  const runs = join(state, "cloister/harness-runs");
  const receipts = join(state, "cloister/harness-receipts");
  const lines = [
    `--repo ${state} holds the directory runs keep the gateway's variables in (${runs}).`,
    `--repo ${state} holds the directory runs keep the receipts their harness shim verifies in (${receipts}).`,
  ];
  const run = await refusal(resolvePlan(request(root, [state]), deps), "--repo ~/.local/state");
  assert.ok(run instanceof LaunchUsageError, String(run));
  assert.ok(run.message.startsWith(`${lines.join("\n")}\nEach run keeps what it gives the gateway, in custody the harness's key, in a directory of its own there`), run.message);
  assert.ok(run.message.includes("\nEach run keeps there the gateway's receipts its harness shim verifies, with what each commits to"), run.message);
  const dry = await refusal(describeRun(request(root, [state]), deps), "a dry run with --repo ~/.local/state");
  assert.equal(dry.message, run.message, "the dry run refuses in the run's words");
  // One that lies inside either is refused too.
  const inside = await refusal(resolvePlan(request(root, [join(runs, "a-run")]), deps), "--repo inside the runs directory");
  assert.ok(inside instanceof LaunchUsageError, String(inside));
  mkdirSync(join(receipts, "a-run"), { recursive: true });
  const insideReceipts = await refusal(resolvePlan(request(root, [join(receipts, "a-run")]), deps), "--repo inside the receipts directory");
  assert.ok(insideReceipts instanceof LaunchUsageError, String(insideReceipts));
  assert.ok(insideReceipts.message.startsWith(
    `--repo ${join(receipts, "a-run")} lies inside the directory runs keep the receipts their harness shim verifies in (${receipts}).\n`,
  ), insideReceipts.message);
  // Moved, they are withheld where they are, and the directory they left is a grant.
  const moved = { ...deps, env: { CLOISTER_STATE_DIR: join(repo, "state") } };
  const plan = await resolvePlan(request(root, [state]), moved);
  assert.equal(dirname(plan.runDir), join(repo, "state/harness-runs"));
  assert.equal(dirname(plan.receiptLog), join(repo, "state/harness-receipts"));
  assert.equal(basename(plan.receiptLog), `${basename(plan.runDir)}.jsonl`, "a run's log is named for the run");
  const held = await refusal(resolvePlan(request(root, [repo]), moved), "--repo holding the moved state directory");
  assert.ok(held.message.startsWith([
    `--repo ${repo} holds the directory runs keep the gateway's variables in (${join(repo, "state/harness-runs")}).`,
    `--repo ${repo} holds the directory runs keep the receipts their harness shim verifies in (${join(repo, "state/harness-receipts")}).`,
  ].join("\n") + "\n"), held.message);
});

test("a directory every confined run is granted that holds credentials refuses a run, which the dry run reports", async (t) => {
  const { root, home, repo, deps } = machine(t);
  const held = { ...deps, systemGrants: () => ({ ...NO_SYSTEM, readDirectories: [home] }) };
  const run = await refusal(resolvePlan(request(root, [repo]), held), "a system grant holding the home");
  // The machine's, not the command's: a precondition, exit 2.
  assert.ok(run instanceof PreconditionError && !(run instanceof LaunchUsageError), String(run));
  assert.equal(run.exitCode, 2);
  assert.ok(
    run.message.startsWith(
      `the system directory ${home}, which every confined run may read, holds a directory that holds ` +
      `your credentials (${join(home, ".ssh")}).\n`,
    ),
    run.message,
  );
  const described = await describeRun(request(root, [repo]), held);
  assert.equal(described.confined.withheld, run.message);
});

test("a home inside the checkout puts the harness's state there, which a run refuses", async (t) => {
  const { root, repo, deps } = machine(t);
  const inside = { ...deps, homedir: () => join(root, "home") };
  const target = SHIPPED.targets.find((row) => row.name === DEFAULT_TARGET);
  const run = await refusal(resolvePlan(request(root, [repo]), inside), "a home in the checkout");
  assert.ok(run instanceof PreconditionError && !(run instanceof LaunchUsageError), String(run));
  const stateDir = join(root, "home", target.stateDir);
  assert.ok(
    run.message.includes(`the harness's state directory ${stateDir} lies inside the checkout that serves this run (${root}).`),
    run.message,
  );
  assert.ok(
    run.message.includes(`the harness's config file ${stateDir}.json lies inside the checkout that serves this run (${root}).`),
    run.message,
  );
});

test("a companion Worker's directory serves the run as the checkout does", async (t) => {
  const { root, deps } = machine(t);
  const companion = scratch(t, "checkout-roots-companion-");
  const served = {
    ...deps,
    companionWorkers: () => [
      { binding: "PEER", service: "peer-worker", dir: companion, envVar: "CLOISTER_WORKER_DIR_PEER_WORKER", port: 8788 },
      // One no directory is given for starts nothing, and serves nothing.
      { binding: "IDLE", service: "idle-worker", dir: null, envVar: "CLOISTER_WORKER_DIR_IDLE_WORKER", port: 8789 },
    ],
  };
  const run = await refusal(
    resolvePlan(request(root, [companion], { setupOnly: false }), served),
    "a --repo that is a companion's directory",
  );
  assert.ok(run instanceof LaunchUsageError, String(run));
  assert.ok(
    run.message.startsWith(
      `--repo ${companion} is the directory companion Worker peer-worker runs from (CLOISTER_WORKER_DIR_PEER_WORKER).\n`,
    ),
    run.message,
  );
});

test("one directory named twice, through a link, is given twice", (t) => {
  const repo = scratch(t, "checkout-roots-twice-");
  const link = join(scratch(t, "checkout-roots-twice-link-"), "again");
  symlinkSync(repo, link);
  assert.throws(
    () => validateWorkdirSet([repo, link], "--repo"),
    (error) => error instanceof LaunchUsageError && error.message.startsWith(`--repo ${repo} given twice (as ${link}).`),
  );
  mkdirSync(join(repo, "inner"));
  assert.throws(
    () => validateWorkdirSet([join(link, "inner"), repo], "--repo"),
    (error) => error instanceof LaunchUsageError &&
      error.message.startsWith(`--repo ${join(link, "inner")} is inside --repo ${repo}.`),
  );
});

test("two names the file system gives one directory are one directory", () => {
  // A bind mount, or a name in another case on a volume that ignores case: no
  // link joins the two names, and the file system says they are one file.
  const files = new Map([
    ["/", "1:2"], ["/srv", "1:10"], ["/srv/cloister", "1:11"], ["/mnt", "1:20"], ["/mnt/again", "1:11"],
  ]);
  const io = {
    realpath: (/** @type {string} */ path) => {
      if (files.has(path)) return path;
      throw Object.assign(new Error(`no ${path}`), { code: "ENOENT" });
    },
    stat: (/** @type {string} */ path) => {
      const [dev, ino] = String(files.get(path)).split(":");
      return { dev: BigInt(dev), ino: BigInt(ino) };
    },
  };
  /** @param {string} path */
  const root = (path) => ({ path, access: /** @type {const} */ ("readwrite"), type: /** @type {const} */ ("directory"),
    what: `--repo ${path}`, workspace: true });
  const trees = servingTrees("/srv/cloister", []);
  const lines = (/** @type {string} */ path) => withheldOverlaps([root(path)], trees, io).map(({ line }) => line);
  assert.deepEqual(lines("/mnt/again"), ["--repo /mnt/again is the checkout that serves this run."]);
  assert.deepEqual(lines("/srv"), ["--repo /srv holds the checkout that serves this run (/srv/cloister)."]);
  // What a path lies beneath is read along its own ancestors, so the
  // directory a second mount of the tree is made in is not found to hold it.
  // A limit of this check, which ADR-0042's amendment states.
  assert.deepEqual(lines("/mnt"), []);
});

test("a harness executable the run cannot resolve is refused, since its install tree is a grant", async (t) => {
  const { root, repo, deps } = machine(t);
  const dangling = {
    ...deps,
    realpathSync: (/** @type {string} */ path) => {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
  };
  const run = await refusal(resolvePlan(request(root, [repo]), dangling), "an executable that does not resolve");
  assert.ok(run instanceof PreconditionError && !(run instanceof LaunchUsageError), String(run));
  assert.equal(run.exitCode, 2);
  assert.equal(run.message, "the harness's executable /nonexistent-harness/bin/harness cannot be resolved (ENOENT).");
  // A grant that reaches a served tree is named first: it is the machine's
  // to change whatever the executable is.
  const held = { ...dangling, systemGrants: () => ({ ...NO_SYSTEM, readDirectories: [root] }) };
  const first = await refusal(resolvePlan(request(root, [repo]), held), "both at once");
  assert.ok(first.message.startsWith(`the system directory ${root}, which every confined run may read, is the checkout`), first.message);
});
