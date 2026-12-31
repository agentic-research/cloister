// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for the declared harness profiles (cloister-742e19, ADR-0057). The rail
// that keeps provider literals out of code is tested beside it, in
// lint/test/harness-target-literals.test.mjs.
//
// The profiles live in cluster.toml under [[gateway.harnessTargets]]; this
// suite reads the SHIPPED file rather than a fixture, so it asserts the real
// declaration is coherent and cannot pass vacuously against invented data.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { commandOnPath } from "../../lib/executable.mjs";
import {
  DEFAULT_TARGET,
  targetNames,
  loadHarnessConfig,
  resolveTarget,
  serviceFor,
  UsageError,
} from "../../lib/harness/targets.mjs";
import { resolvePlan, LaunchUsageError, PreconditionError } from "../../lib/harness/launch.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const { targets: TARGETS, services: SERVICES } =
  await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
const byName = (n) => TARGETS.find((t) => t.name === n);

// ── The shipped declaration ───────────────────────────────────────────────

test("both harnesses are declared in cluster.toml", () => {
  assert.deepEqual(targetNames(TARGETS), ["claude-code", "codex"]);
});

test("every target carries the full field set", () => {
  // A third row is then complete by construction rather than by remembering.
  // `entryPoint` is excluded: empty is meaningful (resolve on $PATH).
  for (const t of TARGETS) {
    for (const field of ["name", "service", "apiKeyEnv", "baseUrlEnv", "stateDirEnv", "stateDir"]) {
      assert.ok(t[field], `${t.name} declares ${field}`);
    }
    assert.ok(t.authModes?.length > 0, `${t.name} declares at least one auth mode`);
    assert.ok(
      t.stripEnv?.includes(t.apiKeyEnv),
      `${t.name} strips its own key env — otherwise a confined harness could see ` +
        `the key and bypass the vault proxy entirely`,
    );
  }
});

test("every target names its OWNER concretely", () => {
  // Required, a URL, never empty and never a category word.
  //
  // Empty would be indistinguishable from a row nobody filled in, so absence
  // would silently mean "cloister owns this" — absence carrying meaning is the
  // defect that let a sha256: prefix sit on BLAKE3 bytes. A category label
  // ("first-party") is the same trap one level up: it names the bin, not who to
  // ask when the row is wrong. First- vs third-party is then readable from the
  // org rather than asserted as a second, drift-prone fact.
  for (const t of TARGETS) {
    assert.ok(t.provenance, `${t.name} declares provenance`);
    assert.match(
      t.provenance,
      /^https?:\/\//,
      `${t.name} names an owning project by URL, not a category`,
    );
  }
});

test("targets do NOT restate upstream or injection", () => {
  // Those belong to the vault service. Restating them would be two statements
  // of one fact that can disagree — the defect class this substrate keeps
  // finding, and the reason the earlier JS-table version needed a reconciler.
  for (const t of TARGETS) {
    assert.equal(t.upstream, undefined, `${t.name} does not restate upstream`);
    assert.equal(t.inject, undefined, `${t.name} does not restate injection`);
  }
});

test("names are unique across targets and services", () => {
  // Arrays-of-tables are the TOML blind spot: duplicate KEYS in a table are
  // rejected by the parser per spec, but two [[gateway.harnessTargets]] with
  // the same name are legal and silently wrong, since every consumer .find()s.
  for (const [label, list] of [["targets", TARGETS], ["services", SERVICES]]) {
    const names = list.map((x) => x.name);
    assert.equal(new Set(names).size, names.length, `${label} have unique names`);
  }
});

// ── The declaration is read by the CLI's one reader of it ─────────────────

/**
 * Runs `read` on the shipped cluster.toml with `change` applied to its first
 * harness target, written to a directory removed afterwards.
 */
async function withFirstTarget(change, read) {
  const doc = /** @type {any} */ (parseToml(readFileSync(resolve(ROOT, "cluster.toml"), "utf8")));
  change(doc.gateway.harnessTargets[0]);
  const dir = mkdtempSync(join(tmpdir(), "harness-target-"));
  try {
    const path = join(dir, "cluster.toml");
    writeFileSync(path, stringifyToml(doc));
    return await read(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the shipped cluster.toml, written back unchanged, is read as it is", async () => {
  // The two tests below change one value. This one holds the round trip, so
  // a refusal there is the changed value's.
  const shipped = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
  await withFirstTarget(() => {}, async (path) => {
    assert.deepEqual(await loadHarnessConfig(path), shipped);
  });
});

test("a stripEnv written as one string is refused, not spread into characters that strip nothing", async () => {
  // Read unchecked, `stripEnv = "<key env>"` was spread into its characters by
  // the strip list it fed, so the variable it names stayed in the confined
  // harness's environment, with the key in it.
  await withFirstTarget((t) => { t.stripEnv = t.apiKeyEnv; }, async (path) => {
    await assert.rejects(loadHarnessConfig(path), (error) =>
      error instanceof UsageError && error.message.startsWith(`${path}: `) && error.message.includes("stripEnv"));
  });
});

test("a target that says two things of one variable is refused where the declaration is read", async () => {
  // A confined harness's environment is named (./environment.mjs): what it
  // keeps of the operator's, and what the run sets. A declaration that keeps a
  // variable it names a credential, sets one it keeps or moves the harness's
  // state with one it gives is refused in every mode the target declares, so
  // no run meets it, since a run takes only a declared mode; and so is a mode
  // no run has, which no run would take, and a target that declares none.
  for (const [change, says] of [
    [(t) => { t.stripEnv = [...t.stripEnv, "HOME"]; }, "HOME is kept from the operator's environment in"],
    [(t) => { t.baseUrlEnv = "PATH"; }, "PATH is kept from the operator's environment and set by the run"],
    [(t) => { t.baseUrlEnv = "TMPDIR"; }, "TMPDIR is set twice"],
    [(t) => { t.baseUrlEnv = t.apiKeyEnv; }, "is set by the run, and declared a credential"],
    [(t) => { t.stateDirEnv = "SHELL"; }, "SHELL moves the harness's state, and is given to it"],
    [(t) => { t.baseUrlEnv = "A=B"; }, '"A=B" is not the name of an environment variable'],
    [(t) => { t.authModes = [...t.authModes, "audits"]; }, 'declares auth mode "audits", which no run has: a run authenticates in custody or audit'],
    [(t) => { t.authModes = []; }, "declares no auth mode, and a run authenticates only in one its target declares: declare custody or audit"],
  ]) {
    await withFirstTarget(change, async (path) => {
      await assert.rejects(loadHarnessConfig(path), (error) =>
        error instanceof UsageError && error.message.startsWith(`${path}: `) && error.message.includes(says),
      says);
    });
  }
});

test("a run authenticates only in a mode its target declares", async () => {
  // `--audit` asks for audit, and holding the target's key asks for custody.
  // A run took custody for a target that declares audit alone when the key was
  // held, and for one that declares no mode, which the reader now refuses
  // (above). A target that declares audit alone runs in audit with the key
  // held, which is not used: a confined harness is given it in neither mode.
  const key = "fixture-value-not-a-key";
  /** @type {[string[], boolean, boolean, string | RegExp][]} */
  const runs = [
    // [declared, --audit, holds the key, the mode it takes or its refusal]
    [["custody", "audit"], false, true, "custody"],
    [["custody", "audit"], false, false, "audit"],
    [["custody", "audit"], true, true, "audit"],
    [["custody", "audit"], true, false, "audit"],
    [["audit"], false, true, "audit"],
    [["audit"], false, false, "audit"],
    [["audit"], true, true, "audit"],
    [["audit"], true, false, "audit"],
    [["custody"], false, true, "custody"],
    [["custody"], false, false, /^custody mode needs \S+ \(vaulted, never in the harness env\), and target "[^"]+" declares custody alone\.$/],
    [["custody"], true, true, /^target "[^"]+" does not support --audit \(declared modes: custody\)\.$/],
    [["custody"], true, false, /^target "[^"]+" does not support --audit \(declared modes: custody\)\.$/],
  ];
  for (const [declared, wantsAudit, holdsKey, takes] of runs) {
    const what = `${declared.join("+")}${wantsAudit ? ", --audit" : ""}${holdsKey ? ", the key held" : ""}`;
    await withFirstTarget((t) => { t.authModes = declared; }, async (path) => {
      const [target] = (await loadHarnessConfig(path)).targets;
      const planned = resolvePlan({
        root: dirname(path), targetName: target.name, setupOnly: true, wantsAudit,
        credentialEnv: holdsKey ? { [target.apiKeyEnv]: key } : {}, shimPort: "8799", sandbox: null,
      }, { env: {}, loadHarnessConfig });
      if (typeof takes === "string") {
        assert.deepEqual((await planned).auth, takes === "custody" ? { mode: "custody", apiKey: key } : { mode: "audit" }, what);
      } else {
        await assert.rejects(planned, (error) => error instanceof LaunchUsageError && takes.test(error.message), what);
      }
    });
  }
});

test("a key a harness target does not declare is refused, not dropped", async () => {
  await withFirstTarget((t) => { t.stripEnvs = t.stripEnv; }, async (path) => {
    await assert.rejects(loadHarnessConfig(path), (error) =>
      error instanceof UsageError && error.message.includes("stripEnvs"));
  });
});

// ── Resolution ────────────────────────────────────────────────────────────

test("default target resolves with no flag", () => {
  assert.equal(resolveTarget(TARGETS, []).name, DEFAULT_TARGET);
});

test("--target selects a declared profile", () => {
  assert.equal(resolveTarget(TARGETS, ["--target", "codex"]).name, "codex");
});

test("HARNESS_TARGET selects a profile when no flag is given", () => {
  assert.equal(resolveTarget(TARGETS, [], { HARNESS_TARGET: "codex" }).name, "codex");
});

test("an unknown target FAILS rather than falling back to the default", () => {
  // A typo must not silently launch a different provider — that bills the wrong
  // account with nothing indicating anything was wrong.
  assert.throws(() => resolveTarget(TARGETS, ["--target", "clyde"]), UsageError);
  assert.throws(() => resolveTarget(TARGETS, [], { HARNESS_TARGET: "clyde" }), UsageError);
});

test("--target with a missing value is a usage error, not a silent default", () => {
  assert.throws(() => resolveTarget(TARGETS, ["--target"]), UsageError);
  assert.throws(() => resolveTarget(TARGETS, ["--target", "--audit"]), UsageError);
});

test("an empty declaration set fails closed", () => {
  assert.throws(() => resolveTarget([], []), UsageError);
});

// ── The one cross-reference that remains ──────────────────────────────────

test("every declared target resolves to a declared vault service", () => {
  for (const t of TARGETS) {
    assert.doesNotThrow(() => serviceFor(t, SERVICES), `${t.name} resolves its service`);
  }
});

test("a target naming an undeclared service is caught", () => {
  assert.throws(() => serviceFor({ name: "x", service: "nowhere" }, SERVICES), UsageError);
});

test("a target that declares custody is refused where its service names no binding for its key; one that declares audit alone is not", () => {
  const services = SERVICES.map((service) => ({ ...service, credentialBinding: "" }));
  const custody = byName("codex");
  assert.throws(() => serviceFor(custody, services), (error) => error instanceof UsageError && error.message ===
    `harness target "codex" declares custody, and its service "${custody.service}" names no credentialBinding, the binding the vault ` +
    "reads its key from: name one in its [[gateway.vaultProxyServices]] entry (ADR-0058)");
  assert.equal(serviceFor({ ...custody, authModes: ["audit"] }, services).name, custody.service);
});

// ── Credential shape follows the SERVICE's declaration ────────────────────

// ── Auth modes are declared, not assumed ──────────────────────────────────

test("audit is per-target — codex is custody-only", () => {
  assert.ok(byName("claude-code").authModes.includes("audit"));
  assert.ok(!byName("codex").authModes.includes("audit"));
});

// ── a run must be safe to ASK about (cloister-eb33d4 / eb27ae) ────────────
//
// Both found by trying to use the launcher rather than read it. `--help` used
// to fall through and mint an ephemeral dev master + cert, write the key to disk
// and write a confinement manifest — so asking what a command does performed its
// most security-relevant side effect. And the launch path minted FIRST, then
// discovered a missing .env.local several steps later from `task dev`, leaving
// a stray key per attempt.

test("cloister run --help exits 0 and writes nothing", (t) => {
  // Where a run keeps what it writes: its user's state and the system's
  // temporary directory, both this one.
  const home = mkdtempSync(join(tmpdir(), "harness-help-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [resolve(ROOT, "bin/cloister.mjs"), "run", "--help"], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--repo <abs>/);
  assert.deepEqual(readdirSync(home), []);
});

test("a missing .env.local fails BEFORE minting, not after", async () => {
  // Ordering is the property. Minting is the security-relevant step, so every
  // precondition it depends on has to be checked ahead of it — otherwise each
  // failed attempt leaves a key behind.
  // Exercise the shared first-party preflight with an isolated empty root.
  // Spawning the launcher from ROOT is unsafe: a developer's real `.env.local`
  // would take this test past the guard and start Wrangler indefinitely.
  const dir = mkdtempSync(join(tmpdir(), "harness-missing-env-"));
  try {
    await assert.rejects(
      resolvePlan({ root: dir, setupOnly: false }, { exists: existsSync }),
      (err) => {
        assert.ok(err instanceof PreconditionError);
        assert.equal(err.exitCode, 1);
        assert.match(err.message, /\.env\.local is missing/);
        assert.doesNotMatch(err.message, /making the run's certificate authority/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the selector is not the executable (ADR-0060 / cloister-1011aa) ────────

// The DECLARATION is checkable anywhere — including a CI runner with no harness
// installed. The RESOLUTION is not. An earlier version of this file merged them
// into one test with an anti-vacuity guard that hard-failed when nothing
// resolved; that guard is right for a developer machine and wrong for CI, where
// "no harness installed" is the normal state. It failed the gate.
//
// Splitting them keeps both properties honest: the declaration assertion runs
// everywhere and is what actually catches the bug, and the resolution check
// SKIPS with a named reason (node:test reports skips distinctly from passes, so
// it stays visible) rather than silently passing.

test("a target whose stateDir stem differs from its name MUST declare an executable", async () => {
  // The general form of the bug, and checkable with no binary present — which
  // matters, because the machine most likely to run this has neither harness
  // installed.
  //
  // The tell was already in the row: claude-code declares `stateDir = ".claude"`.
  // A harness names its state directory after ITSELF, so the stem of stateDir is
  // the execution identity. When that stem differs from the selector, the two
  // concerns have come apart and `name` can no longer stand in for the binary —
  // which is precisely the state that shipped broken, with the evidence sitting
  // in the same row nobody read.
  //
  // codex: stateDir ".codex", stem "codex" == name → nothing required.
  // claude-code: stem "claude" != name "claude-code" → executable required.
  const { loadHarnessConfig } = await import("../../lib/harness/targets.mjs");
  const { targets } = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
  assert.ok(targets.length >= 1, "cluster.toml must declare at least one harness target");

  for (const t of targets) {
    const stem = (t.stateDir || "").replace(/^\./, "");
    if (!stem || stem === t.name) continue;
    assert.ok(
      t.executable,
      `${t.name}: stateDir ${JSON.stringify(t.stateDir)} implies the binary is ` +
      `${JSON.stringify(stem)}, not ${JSON.stringify(t.name)} — declare ` +
      `executable, or the $PATH fallback looks for a binary that does not ` +
      `exist (ADR-0060)`,
    );
    assert.equal(
      t.executable, stem,
      `${t.name}: executable ${JSON.stringify(t.executable)} disagrees with the ` +
      `identity its own stateDir implies (${JSON.stringify(stem)})`,
    );
  }
});

test("a harness declared by its executable's name is the program PATH holds, and one PATH holds none of is refused", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-on-path-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
  // Declared by a name, as the shipped rows are: no pinned path.
  const target = { ...config.targets.find((row) => row.name === DEFAULT_TARGET), entryPoint: "" };
  const name = target.executable || target.name;
  const made = Object.fromEntries(["root", "home", "tmp", "repo", "bin", "unmarked"].map((directory) => {
    mkdirSync(join(dir, directory));
    return [directory, join(dir, directory)];
  }));
  // The name first as a directory's, then as a file's no one may execute.
  mkdirSync(join(dir, "directory", name), { recursive: true });
  writeFileSync(join(made.unmarked, name), "", { mode: 0o644 });
  const harness = join(made.bin, name);
  writeFileSync(harness, "#!/bin/sh\n", { mode: 0o755 });

  /** @param {string[]} directories */
  const plan = (...directories) => resolvePlan({
    root: made.root, targetName: target.name, setupOnly: true, wantsAudit: true, credentialEnv: {}, shimPort: "8799",
    sandbox: { provider: "nono", workdirs: [made.repo] },
  }, {
    env: { PATH: directories.join(":") },
    homedir: () => made.home,
    tmpdir: () => made.tmp,
    systemGrants: () => ({ readDirectories: [], readWriteDirectories: [], readFiles: [] }),
    companionWorkers: () => [],
    loadHarnessConfig: async () => ({ ...config, targets: [target], skills: [] }),
    exists: () => true,
    resolveNativeHelper: () => "/nonexistent-cloister/libexec/cloister-harness",
  });
  const { sandbox } = await plan(join(dir, "directory"), made.unmarked, made.bin);
  assert.equal(sandbox.harnessBin, harness);
  assert.equal(sandbox.installDir, made.bin, "the tree the program lies in is what the run grants it");
  await assert.rejects(plan(join(dir, "directory"), made.unmarked), (error) =>
    error instanceof PreconditionError && error.message.startsWith(`could not resolve ${JSON.stringify(name)} on $PATH. `));
});

test("every declared target's executable resolves on THIS machine", async (t) => {
  // Complements the declaration check above: that one proves the row is
  // self-consistent, this one proves the named binary is actually findable.
  // Only meaningful where a harness is installed, so it stands down explicitly
  // rather than passing on an empty check.
  const { loadHarnessConfig } = await import("../../lib/harness/targets.mjs");
  const { targets } = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));

  const checked = [], missing = [];
  for (const row of targets) {
    if (row.entryPoint) {
      assert.ok(existsSync(row.entryPoint), `${row.name}: entryPoint ${row.entryPoint} does not exist`);
      checked.push(row.name);
      continue;
    }
    const cmd = row.executable || row.name;
    if (commandOnPath(cmd, process.env) !== null) checked.push(`${row.name} → ${cmd}`);
    else missing.push(`${row.name} (looked for ${JSON.stringify(cmd)})`);
  }

  if (checked.length === 0) {
    // NOT a silent pass: node:test renders this as a skip with the reason
    // attached, so a log reader can tell "no harness here" from "verified".
    t.skip(`no declared harness installed here (${missing.join(", ")}) — ` +
           `resolution is unverifiable on this machine; the declaration check above still ran`);
    return;
  }
  if (missing.length) {
    process.stderr.write(`harness-targets: not installed here, so unverified: ${missing.join(", ")}\n`);
  }
  assert.ok(checked.length > 0);
});

test("claude-code declares an executable distinct from its selector", async () => {
  // The specific regression, pinned. Deriving the expectation from cluster.toml
  // would make this pass again the moment someone deletes the field — the state
  // that shipped broken — so the expected value is stated here.
  //
  // Read through the PARSER, not a regex over the file: `executable = "claude"`
  // is one of several shapes TOML allows for the same fact (inline table,
  // literal string, different key order), and a pattern that matched only the
  // current spelling would report CLEAN on a rewrite that still declared it.
  // That is the failure lint:structured-parse exists to prevent, and it caught
  // an earlier draft of this test doing exactly that.
  const { loadHarnessConfig } = await import("../../lib/harness/targets.mjs");
  const { targets } = await loadHarnessConfig(resolve(ROOT, "cluster.toml"));
  const claude = targets.find((t) => t.name === "claude-code");
  assert.ok(claude, "the claude-code target must stay declared");
  assert.equal(
    claude.executable, "claude",
    "claude-code's binary is `claude`, not `claude-code`; without this the " +
    "$PATH fallback looks for a binary that has never existed (ADR-0060)",
  );
  assert.notEqual(
    claude.executable, claude.name,
    "the point of the field is that these differ — equal means it is doing nothing",
  );
});
