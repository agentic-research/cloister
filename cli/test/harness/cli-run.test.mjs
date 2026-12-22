// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister run` — the verb that makes the confined-harness flow one command.
//
// These test the two things a wrapper can get wrong in ways the underlying
// machinery cannot catch for it:
//
//   1. the ARGUMENTS, because --repo IS the security boundary. A relative path
//      silently resolved against cwd confines the harness to the wrong tree and
//      still looks like it worked.
//   2. the DELEGATION, because the whole design of this verb is that it does not
//      reimplement mint-and-confine. It calls cli/lib/harness/launch.mjs
//      IN-PROCESS; if it ever stops passing a sandbox, or passes the wrong
//      workdirs, the command still runs — just unconfined, or confined to the
//      wrong place. Neither failure is loud.
//
//      This used to be checked by inspecting the env of a spawned subprocess.
//      It is now checked on the LaunchRequest itself, which is the change: the
//      confinement shape is an argument with a type, not JSON in an env var.
//
// The kernel enforcement itself is covered by
// tools/harness-sandbox/test/nono-isolation.test.mjs, which asserts EPERM on
// ~/.ssh and a $HOME decoy. Not duplicated here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, validateRepo, validateRepos, main, RunUsageError } from "../../commands/run.mjs";
import { StopRequested } from "../../lib/child-processes.mjs";
import { surveySkills } from "../../commands/skills.mjs";
import { digestSkillDir } from "../../lib/harness/skills.mjs";
import { DEFAULT_TARGET, loadHarnessConfig } from "../../lib/harness/targets.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The checkout's own declaration, which `cloister run` reads. */
const SHIPPED = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

function scratchDir(t) {
  const d = mkdtempSync(join(tmpdir(), "cli-run-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

// ── --repo is the security boundary, so it is validated, not resolved ──────

test("a RELATIVE --repo is rejected rather than resolved against cwd", () => {
  // The load-bearing case. Resolving it would produce a real, plausible, WRONG
  // boundary — the harness confined to whatever directory the command happened
  // to be typed in, with nothing to indicate it.
  assert.throws(() => validateRepo("relative/path"), RunUsageError);
  assert.throws(() => validateRepo("./repo"), /must be absolute/);
});

test("a missing --repo names what it is for, not just that it is missing", async () => {
  assert.throws(() => validateRepo(null), /ONLY directory the harness may touch/);
  // At the command line too, where the declaration's parser refuses it first.
  const said = [];
  assert.equal(await main(["--dry-run"], { log: () => {}, errLog: (line) => said.push(line) }), 2);
  assert.match(said[0], /^cloister run: --repo is required: name the ONLY directory the harness may touch$/);
});

test("a nonexistent or non-directory --repo is rejected", (t) => {
  assert.throws(() => validateRepo("/nope/does/not/exist"), /does not exist/);
  const d = scratchDir(t);
  const f = join(d, "a-file");
  writeFileSync(f, "x");
  assert.throws(() => validateRepo(f), /not a directory/);
});

test("an absolute existing directory is accepted and returned resolved", (t) => {
  const d = scratchDir(t);
  assert.equal(validateRepo(d), d);
});

// ── argument parsing ──────────────────────────────────────────────────────

test("parseArgs: a flag missing its value is a usage error, not a silent skip", () => {
  assert.throws(() => parseArgs(["--repo"]), /--repo requires a value/);
  assert.throws(() => parseArgs(["--repo", "--harness"]), /--repo requires a value/);
});

test("parseArgs: an unknown option is rejected rather than ignored", () => {
  // Ignoring it would let a typo'd --sandbox quietly leave confinement on the
  // default — the wrong direction to be silent about.
  assert.throws(() => parseArgs(["--sandbxo"]), /unknown option/);
});

test("parseArgs: --setup-only and --audit pass through untouched", () => {
  const a = parseArgs(["--repo", "/r", "--setup-only", "--audit"]);
  assert.deepEqual(a.passthrough, ["--setup-only", "--audit"]);
});

test("parseArgs: what follows -- is the harness's, verbatim, and --harness and --target must agree", () => {
  const a = parseArgs(["--repo", "/r", "--harness", "codex", "--", "-p", "--help", "--repo"]);
  assert.deepEqual(a.harnessArgs, ["-p", "--help", "--repo"]);
  assert.deepEqual(a.repos, ["/r"]);
  assert.equal(a.harness, "codex");
  assert.equal(parseArgs(["--repo", "/r", "--harness", "codex", "--target", "codex"]).harness, "codex");
  assert.throws(() => parseArgs(["--repo", "/r", "--harness", "codex", "--target", "claude-code"]), /cannot select different harnesses/);
});

test("--target remains a deprecated spelling of --harness during migration", async (t) => {
  const d = scratchDir(t);
  let request;
  const warnings = [];
  const code = await main(["--repo", d, "--target", "codex"], {
    launch: async (value) => { request = value; return { session: null }; },
    log: () => {},
    errLog: (line) => warnings.push(line),
  });
  assert.equal(code, 0);
  assert.equal(request.targetName, "codex");
  assert.equal(warnings.filter((line) => line.includes("deprecated")).length, 1);
});

// ── delegation: the point of the verb ─────────────────────────────────────

test("launching passes the workdirs and a sandbox on the LaunchRequest", async (t) => {
  const d = scratchDir(t);
  let request = null;
  const code = await main(["--repo", d, "--harness", "claude-code"], {
    launch: async (req) => { request = req; return { session: null }; },
    log: () => {}, errLog: () => {},
  });

  assert.equal(code, 0);
  assert.ok(request, "must delegate rather than reimplement mint-and-confine");
  // The two that matter. Losing either is silent: no sandbox runs unconfined,
  // wrong workdirs confine to the wrong tree.
  assert.deepEqual(request.sandbox.workdirs, [d]);
  assert.equal(request.sandbox.provider, "nono");
  assert.equal(request.targetName, "claude-code");
});

test("every --repo reaches the request, in the order given", async (t) => {
  // Order is load-bearing: the first root becomes the harness's cwd, so sorting
  // or de-duplicating here would silently change what a relative path means
  // inside the harness.
  const a = scratchDir(t), b = scratchDir(t);
  let request = null;
  await main(["--repo", a, "--repo", b], {
    launch: async (req) => { request = req; return { session: null }; },
    log: () => {}, errLog: () => {},
  });
  assert.deepEqual(request.sandbox.workdirs, [a, b]);
});

test("--no-sandbox omits the sandbox and warns — confinement is the default", async (t) => {
  const d = scratchDir(t);
  let request = null, warned = "";
  await main(["--repo", d, "--no-sandbox"], {
    launch: async (req) => { request = req; return { session: null }; },
    log: () => {}, errLog: (m) => { warned += m; },
  });
  // null, not `{enabled:false}` — absence is the only "off", so there is no
  // boolean a mis-read could leave unapplied.
  assert.equal(request.sandbox, null, "--no-sandbox must not silently still confine");
  assert.match(warned, /DANGEROUS|full user/i, "removing the sandbox must be loud");
});

test("the verb does NOT spawn a second node to re-parse its own flags", async (t) => {
  // The regression this file's rewrite exists for. `cloister run` used to
  // serialize its parsed arguments into environment variables and spawn
  // `node dev/harness-dev.mjs` to parse them back — so the confinement
  // shape depended on a JSON blob surviving an env var whose name had to match
  // on both sides. A typo in that name is a silently unconfined run.
  const d = scratchDir(t);
  let spawned = false;
  await main(["--repo", d], {
    launch: async () => { return { session: null }; },
    spawn: () => { spawned = true; return { on: () => {} }; },
    log: () => {}, errLog: () => {},
  });
  assert.equal(spawned, false, "the orchestration is called in-process, not re-launched");
});

// ── how a run's status is decided ─────────────────────────────────────────

test("a run's status is its harness's, or the stop's", async (t) => {
  const d = scratchDir(t);
  const run = (launch) => main(["--repo", d], { launch, log: () => {}, errLog: () => {} });
  assert.equal(await run(async () => ({ session: { done: Promise.resolve({ code: 3, signal: null }) } })), 3);
  assert.equal(await run(async () => ({ session: { done: Promise.resolve({ code: 143, signal: "SIGTERM" }) } })), 143);
});

test("a run stopped before its harness ran exits as the signal ends a command, and says no more", async (t) => {
  // The launch said it was stopping; an error after that would say the run
  // failed, which it did not.
  const d = scratchDir(t);
  const said = [];
  const code = await main(["--repo", d], {
    launch: async () => { throw new StopRequested("SIGINT"); },
    log: () => {},
    errLog: (line) => said.push(line),
  });
  assert.equal(code, 130);
  assert.deepEqual(said, []);
});

// ── multi-root argument validation ────────────────────────────────────────

test("validateRepos: a duplicate --repo is refused, not silently collapsed", () => {
  // Collapsing would hide the command's error: one tree is one grant, and the
  // run's confinement document states it once.
  const d = mkdtempSync(join(tmpdir(), "cli-run-dup-"));
  try {
    assert.throws(() => validateRepos([d, d]), /given twice/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("validateRepos: a nested --repo is refused in either order", () => {
  const outer = mkdtempSync(join(tmpdir(), "cli-run-nest-"));
  const inner = join(outer, "inner");
  try {
    mkdirSync(inner);
    assert.throws(() => validateRepos([outer, inner]), /is inside/);
    assert.throws(() => validateRepos([inner, outer]), /is inside/);
  } finally { rmSync(outer, { recursive: true, force: true }); }
});

test("validateRepos: a sibling whose path is a string prefix is NOT nested", () => {
  // `/tmp/repo` and `/tmp/repo-two`: a substring check would call the second
  // nested inside the first and refuse a legitimate pair.
  const base = mkdtempSync(join(tmpdir(), "cli-run-sib-"));
  try {
    const a = join(base, "repo"), b = join(base, "repo-two");
    mkdirSync(a); mkdirSync(b);
    assert.deepEqual(validateRepos([a, b]), [a, b]);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("validateRepos: no --repo at all still names what the flag is FOR", () => {
  assert.throws(() => validateRepos([]), /ONLY directory the harness may touch/);
});

// ── no-side-effect paths ──────────────────────────────────────────────────

test("--help and --dry-run never spawn anything", async (t) => {
  const d = scratchDir(t);
  let spawned = false;
  const fakeSpawn = () => {
    spawned = true;
    return { on: (evt, cb) => { if (evt === "close") queueMicrotask(() => cb(0)); } };
  };

  assert.equal(await main(["--help"], { spawn: fakeSpawn, log: () => {} }), 0);
  assert.equal(spawned, false, "--help must mint nothing and launch nothing");

  const home = scratchDir(t);
  const launch = () => assert.fail("--dry-run launches nothing");
  assert.equal(await main(["--repo", d, "--dry-run"], {
    spawn: fakeSpawn, launch, log: () => {}, launchDeps: { homedir: () => home },
  }), 0);
  assert.equal(spawned, false, "--dry-run must be answerable without launching");
});

// ── the dry run says what a run would do ──────────────────────────────────
//
// It reads the declaration a run reads and the skills as a run reads them
// (`describeRun`; ADR-0061, amended 2026-12-20). It printed the same lines
// whatever was asked: a harness nobody named as "(declared default)", the
// kernel's denials for a run with --no-sandbox, and no word of the declared
// skills, which a run refuses to start without.

/**
 * A dry run in a home directory and against a declaration of the test's own:
 * the shipped harness targets, with `skills` declared and `held` in the
 * default harness's skills directory. `skills` may be a function of each held
 * skill's digest. Each skill in `broken` is held with a link to nothing in
 * it, so it cannot be read.
 */
async function dryRun(t, argv, { skills = [], held = [], broken = [], launchDeps = {} } = {}) {
  const repo = scratchDir(t);
  const home = scratchDir(t);
  const target = SHIPPED.targets.find((row) => row.name === DEFAULT_TARGET);
  const skillsDir = join(home, target.stateDir, "skills");
  for (const name of [...held, ...broken]) {
    mkdirSync(join(skillsDir, name), { recursive: true });
    writeFileSync(join(skillsDir, name, "SKILL.md"), name);
  }
  for (const name of broken) symlinkSync("nowhere", join(skillsDir, name, "gone.md"));
  const declared = typeof skills === "function" ? skills((name) => digestSkillDir(join(skillsDir, name))) : skills;
  const out = [];
  const err = [];
  const code = await main(["--repo", repo, "--dry-run", ...argv], {
    log: (line) => out.push(line),
    errLog: (line) => err.push(line),
    launch: () => assert.fail("a dry run launches nothing"),
    launchDeps: {
      homedir: () => home,
      env: {},
      loadHarnessConfig: async () => ({ ...SHIPPED, skills: declared }),
      writeFileSync: () => assert.fail("a dry run writes nothing"),
      execFileSync: () => assert.fail("a dry run starts nothing"),
      mkdirSync: () => assert.fail("a dry run makes nothing"),
      // What the machine grants every confined run is the test's, so what the
      // dry run reports of the machine is what the test placed there.
      systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
      ...launchDeps,
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), repo, home, target, skillsDir, declared };
}

const NO_SUCH_PIN = `sha256:${"0".repeat(64)}`;

test("--dry-run states the boundary, including what is DENIED", async (t) => {
  const run = await dryRun(t, []);
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.includes(`  workspace:    ${run.repo}   rw`), "must name the workspace");
  assert.match(run.out, /denied/i, "stating only what is ALLOWED is how people misread a sandbox");
  assert.match(run.out, /127\.0\.0\.1/, "must say cloister is the only egress");
});

test("--dry-run names the harness's whole environment, in each mode its harness declares", async (t) => {
  // The harness keeps these of the operator's environment and is given what
  // the run sets, and no other variable (ADR-0064, amended 2026-12-22). The
  // names are written out here, so a change to what a run keeps has to say so.
  const run = await dryRun(t, []);
  assert.equal(run.code, 0, run.err);
  const lines = run.out.split("\n");
  const from = lines.findIndex((line) => line.startsWith("  environment:  "));
  const to = lines.findIndex((line) => line.startsWith("  attested:"));
  assert.ok(from > 0 && to > from, run.out);
  const block = lines.slice(from, to);
  for (const line of block) assert.ok(line.length <= 80, `wider than 80 columns: ${line}`);
  const kept = ["HOME", "LOGNAME", "MAIL", "SHELL", "USER", "PATH", "TERM", "COLORTERM",
    "LANG", "LANGUAGE", "LINGUAS", "LC_ALL", "LC_CTYPE", "LC_NUMERIC", "LC_TIME", "LC_COLLATE",
    "LC_MONETARY", "LC_MESSAGES", "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE",
    "LC_MEASUREMENT", "LC_IDENTIFICATION", "TZ"];
  const { target } = run;
  assert.ok(target.authModes.includes("audit") && target.subscriptionTokenEnv !== "",
    "the default harness keeps a subscription token in audit, which the block names");
  assert.equal(block.map((line) => line.slice(16)).join(" ").replace(/\s+/g, " "), [
    `yours, reduced to ${kept.join(", ")}`,
    `and in audit, ${target.subscriptionTokenEnv}`,
    `set by the run: ${target.baseUrlEnv}, TMPDIR, TMP, TEMP`,
    "and no other variable",
  ].join(" "));
});

test("--dry-run names the harness the declaration resolves and the state directory a run grants", async (t) => {
  const byDefault = await dryRun(t, []);
  assert.ok(byDefault.out.includes(`  harness:      ${DEFAULT_TARGET}\n`), byDefault.out);
  const stateDir = join(byDefault.home, byDefault.target.stateDir);
  assert.ok(byDefault.out.includes(`  state:        ${stateDir}   rw   (the harness's own state)\n`), byDefault.out);
  assert.ok(byDefault.out.includes(`                ${stateDir}.json   rw   (its config file)\n`), byDefault.out);
  // The agent's TMPDIR: a directory the run makes for itself and removes.
  assert.match(
    byDefault.out,
    /\n  scratch:      \/.*\/cloister-run-<id>   rw   \(TMPDIR: made for the run, removed when the harness ends\)\n/,
  );
  assert.doesNotMatch(byDefault.out, /declared default/);

  // Another declared harness, by its flag or by the variable a run reads.
  const other = SHIPPED.targets.find((row) => row.name !== DEFAULT_TARGET);
  for (const run of [
    await dryRun(t, ["--harness", other.name]),
    await dryRun(t, [], { launchDeps: { env: { HARNESS_TARGET: other.name } } }),
  ]) {
    assert.equal(run.code, 0, run.err);
    assert.ok(run.out.includes(`  harness:      ${other.name}\n`), run.out);
    assert.ok(run.out.includes(`  skills:       ${join(run.home, other.stateDir, "skills")}`), run.out);
  }
});

test("--dry-run gives each declared skill the state `cloister skills list` gives it", async (t) => {
  const run = await dryRun(t, [], {
    held: ["held", "loose", "moved", "extra-1", "extra-2"],
    // What cannot be read is a state too, declared or not, so the dry run
    // says what a run would do with it.
    broken: ["sealed", "extra-3"],
    skills: (digest) => [
      { name: "held", digest: digest("held") },
      { name: "loose", digest: "" },
      { name: "moved", digest: NO_SUCH_PIN },
      { name: "sealed", digest: NO_SUCH_PIN },
      { name: "gone", digest: NO_SUCH_PIN },
    ],
  });
  assert.equal(run.code, 0, "a dry run reports the machine; it fails on the command and the declaration");
  assert.ok(run.out.includes(`  skills:       ${run.skillsDir}`), run.out);
  const survey = surveySkills(run.skillsDir, run.declared);
  for (const row of survey.filter((skill) => skill.state !== "undeclared")) {
    assert.ok(run.out.includes(`                ${row.state.padEnd(10)} ${row.name}\n`), `${row.name} is ${row.state}:\n${run.out}`);
  }
  assert.deepEqual(
    survey.map((row) => `${row.name}=${row.state}`),
    [
      "extra-1=undeclared", "extra-2=undeclared", "extra-3=undeclared", "gone=ABSENT", "held=pinned",
      "loose=unpinned", "moved=CHANGED", "sealed=UNREADABLE",
    ],
  );
  assert.ok(run.out.includes("3 more in the directory, declared by no [[gateway.skills]] row"), run.out);
  // What a run would do with them, in the order declared.
  assert.ok(
    run.out.includes("A run refuses to start: moved is CHANGED, sealed is UNREADABLE, gone is ABSENT (ADR-0061)."),
    run.out,
  );
});

test("--dry-run says nothing of a refusal when every declared skill is as declared", async (t) => {
  const run = await dryRun(t, [], {
    held: ["held", "loose"],
    skills: (digest) => [{ name: "held", digest: digest("held") }, { name: "loose", digest: "" }],
  });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /pinned\s+held\n/);
  assert.match(run.out, /unpinned\s+loose/);
  assert.doesNotMatch(run.out, /refuses/);
  assert.doesNotMatch(run.out, /more in the directory/);

  const none = await dryRun(t, []);
  assert.ok(none.out.includes("none declared ([[gateway.skills]])"), none.out);
  assert.doesNotMatch(none.out, /refuses/);
});

test("--dry-run --no-sandbox says nothing is held, and reads no skill", async (t) => {
  const run = await dryRun(t, ["--no-sandbox"], {
    skills: [{ name: "gone", digest: NO_SUCH_PIN }],
    launchDeps: { readdirSync: () => assert.fail("an unconfined run verifies no skill") },
  });
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /confinement:\s+NONE — --no-sandbox/);
  assert.match(run.out, /no path is denied and no connection refused/);
  assert.match(run.out, /skills:\s+not verified/);
  // Nothing a confined run's kernel does is claimed for this one.
  assert.doesNotMatch(run.out, /kernel-denied|attested|workspace:|refuses to start/);
  assert.equal(run.err, "", "the warning is a run's; a dry run starts nothing to warn of");
});

test("--dry-run refuses what a run refuses of the command and the declaration", async (t) => {
  const custodyOnly = SHIPPED.targets.find((row) => !row.authModes.includes("audit"));
  assert.ok(custodyOnly, "the shipped declaration has a target with no audit mode");
  for (const [argv, refusal, options] of [
    [["--harness", "nope"], /^cloister run: unknown harness target "nope" \(declared: /],
    [["--harness", custodyOnly.name, "--audit"], /^cloister run: target .* does not support --audit/],
    [["--harness-bin", "relative/bin"], /^cloister run: --harness-bin must be absolute/],
    [[], /^cloister run: harness target .* names service "gone-service", which no \[\[gateway\.vaultProxyServices\]\]/, {
      launchDeps: {
        loadHarnessConfig: async () => ({
          ...SHIPPED,
          targets: SHIPPED.targets.map((row) => ({ ...row, service: "gone-service" })),
        }),
      },
    }],
  ]) {
    const run = await dryRun(t, argv, options);
    assert.equal(run.code, 2, `${argv.join(" ")}: ${run.out}`);
    assert.match(run.err, refusal);
    assert.equal(run.out, "", "a refused dry run describes no boundary");
  }
});

test("--dry-run reads the checkout's own declaration when none is injected", async (t) => {
  // The door as it ships: `cloister install` runs this as its confined-run
  // check. Only the home directory is the test's.
  const repo = scratchDir(t);
  const home = scratchDir(t);
  const out = [];
  const code = await main(["--repo", repo, "--dry-run"], {
    log: (line) => out.push(line),
    errLog: (line) => assert.fail(line),
    launch: () => assert.fail("a dry run launches nothing"),
    launchDeps: { homedir: () => home, env: {} },
  });
  assert.equal(code, 0);
  const said = out.join("\n");
  assert.ok(said.includes(`  harness:      ${DEFAULT_TARGET}\n`), said);
  // An empty home holds no skill, so each one the checkout declares is ABSENT.
  for (const skill of SHIPPED.skills) {
    assert.ok(said.includes(`                ${"ABSENT".padEnd(10)} ${skill.name}`), said);
  }
  assert.equal(said.includes("A run refuses to start:"), SHIPPED.skills.length > 0);
});

test("--help exits 0 BEFORE --repo validation", async () => {
  // Ordering: asking for help must work even when the rest of the line is
  // wrong, otherwise you cannot learn the syntax from the tool itself.
  assert.equal(await main(["--help", "--repo", "relative"], { log: () => {} }), 0);
});
