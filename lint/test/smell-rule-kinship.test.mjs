// lint/test/smell-rule-kinship.test.mjs
//
// Run with:  node --test lint/test/smell-rule-kinship.test.mjs
//
// Contract tests for lint/smell-rule-kinship.mjs — the drift lint
// that keeps cloister's "mache-smell-rules-shaped" claim honest by recording
// both severity vocabularies and failing when a live source stops matching
// what is recorded (cloister-2fb46a).
//
// The point of this suite is falsification. A lint that has only ever been
// observed to pass is indistinguishable from a lint that cannot fail, so
// every drift case below MUTATES a synthesized source and asserts a non-zero
// exit. Both sides are synthesized rather than read from the real checkouts:
// the mache half must be testable on a cold single-repo runner, which is the
// whole property this lint exists to preserve.
//
// The mache half is read from a commit, and only where the checkout's history
// reaches the commit the record names. No repository a test makes holds
// mache's commits, so its tests make a repository of their own
// (./fixtures/repository.mjs) and give the rail a record of one of its
// commits: the recorded vocabulary, observed there.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { RECORDED, locateMache, macheResult } from "../smell-rule-kinship.mjs";
import { gitEnv, gitIn, repository } from "./fixtures/repository.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const LINT_SCRIPT = resolve(REPO_ROOT, "lint/smell-rule-kinship.mjs");

// ── Synthesized sources matching what RECORDED declares ──────────────────
//
// Trimmed to the shapes the lint parses. Drift cases below edit these.

const CLOISTER_SOURCE = `
function loadRuleFile(parsed, name) {
  if (parsed.severity !== undefined && parsed.severity !== "block" && parsed.severity !== "warn") {
    throw new ToolchainError(
      \`rule file \${name}: severity must be "block" or "warn"\`,
    );
  }
  return {
    id:          parsed.id,
    severity:    parsed.severity ?? "block",      // fail-secure default
    run:         parsed.run,
  };
}
`;

const MACHE_SOURCE = `
type Severity string

const (
	SeverityOff   Severity = "off"
	SeverityWarn  Severity = "warn"
	SeverityError Severity = "error"
)

func (r *SmellRule) Effective() Severity {
	switch r.Severity {
	case SeverityOff, SeverityError:
		return r.Severity
	default:
		return SeverityWarn
	}
}
`;

/**
 * A runner source for the lint to read, and a directory that is no mache
 * checkout for it to be pointed at: these runs read the cloister half, and
 * the mache half's tests are further down.
 */
function makeSandbox({ cloister = CLOISTER_SOURCE, runnerName = "done-runner.mjs" } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "kinship-lint-"));
  const cloisterFile = resolve(dir, runnerName);
  writeFileSync(cloisterFile, cloister);
  const macheRoot = resolve(dir, "not-mache");
  mkdirSync(macheRoot, { recursive: true });
  return {
    cloisterFile,
    macheRoot,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function runLint(sandbox) {
  return spawnSync("node", [LINT_SCRIPT], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DONE_RUNNER_FILE: sandbox.cloisterFile,
      MACHE_REPO: sandbox.macheRoot,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
}

function withSandbox(opts, fn) {
  const sandbox = makeSandbox(opts);
  try {
    fn(runLint(sandbox), sandbox);
  } finally {
    sandbox.cleanup();
  }
}

// ── The recorded state holds ─────────────────────────────────────────────

test("the cloister half matches what is recorded → exit 0, verified; a directory that is no mache checkout is UNKNOWN", () => {
  withSandbox({}, (r, sandbox) => {
    assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /clean/);
    assert.match(r.stdout, /cloister.*block \| warn.*verified/);
    assert.match(r.stdout, /mache.*UNKNOWN/);
    assert.doesNotMatch(r.stdout, /mache.*verified/);
    assert.ok(
      r.stdout.includes(
        `git cannot tell whether the history at ${sandbox.macheRoot} reaches mache ${RECORDED.mache.commit.slice(0, 7)}`,
      ),
      r.stdout,
    );
    assert.match(r.stdout, /never\n?\s*satisfied/);
  });
});

test("the real tree passes — RECORDED describes the checked-in sources", () => {
  // No sandbox: this is the lint running against cloister's actual
  // done-runner.mjs. The mache half may be unknown here (no checkout on a
  // cold runner) and that is allowed; the cloister half must be verified.
  const r = spawnSync("node", [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
  assert.match(r.stdout, /cloister.*verified/);
});

test("the checkout is the one MACHE_REPO names, else the directory beside this repository", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "kinship-lint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = resolve(dir, "cloister");
  mkdirSync(repoRoot);
  const sibling = resolve(dir, "mache");
  assert.deepEqual(locateMache({ env: {}, repoRoot }), {
    root: null,
    why: `no MACHE_REPO set and no mache checkout at ${sibling}`,
  });
  mkdirSync(sibling);
  assert.deepEqual(locateMache({ env: {}, repoRoot }), { root: sibling, why: null });
  const named = resolve(dir, "elsewhere");
  assert.deepEqual(locateMache({ env: { MACHE_REPO: named }, repoRoot }), {
    root: null,
    why: `MACHE_REPO=${named} names nothing`,
  });
  mkdirSync(named);
  assert.deepEqual(locateMache({ env: { MACHE_REPO: named }, repoRoot }), { root: named, why: null });
});

// ── Drift on the cloister half ───────────────────────────────────────────

test("cloister gains a severity value → exit 1", () => {
  const drifted = CLOISTER_SOURCE.replace(
    'parsed.severity !== "warn")',
    'parsed.severity !== "warn" && parsed.severity !== "error")',
  );
  withSandbox({ cloister: drifted }, (r) => {
    assert.equal(r.status, 1, `expected drift exit 1; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /accepted severities/);
    assert.match(r.stderr, /cloister/);
  });
});

test("cloister flips its default from block to warn → exit 1", () => {
  const drifted = CLOISTER_SOURCE.replace(
    'parsed.severity ?? "block"',
    'parsed.severity ?? "warn"',
  );
  withSandbox({ cloister: drifted }, (r) => {
    assert.equal(r.status, 1, `expected drift exit 1; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /default severity: recorded "block", live source has "warn"/);
  });
});

// ── The cloister half is read from the script's syntax tree ──────────────

test("a guard in a comment is no guard: the one in the code is read", () => {
  // A scan of the text took the first match, and an older guard left in a
  // comment above the live one was read as the runner's vocabulary.
  const commented = `// was: if (parsed.severity !== undefined && parsed.severity !== "error") {\n${CLOISTER_SOURCE}`;
  withSandbox({ cloister: commented }, (r) => {
    assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /cloister.*block \| warn.*verified/);
  });
});

test("the guard and the default read through line breaks, comments and parentheses", () => {
  const reflowed = `
function loadRuleFile(parsed) {
  if (
    parsed.severity !== undefined && // a rule may leave it out (it blocks)
    (parsed.severity !== "block") &&
    parsed.severity !== "warn"
  ) {
    throw new ToolchainError("severity");
  }
  return { "severity": (parsed.severity ?? "block") };
}
`;
  withSandbox({ cloister: reflowed }, (r) => {
    assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /cloister.*block \| warn.*verified/);
  });
});

test("cloister source stating its guard twice → exit 2: which one the runner means is not the lint's to guess", () => {
  const twice = `${CLOISTER_SOURCE}\nfunction again(parsed) {\n  if (parsed.severity !== undefined && parsed.severity !== "block") throw new Error("again");\n}\n`;
  withSandbox({ cloister: twice }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /2 reject guards found/);
  });
});

test("cloister source stating its default twice → exit 2", () => {
  const twice = `${CLOISTER_SOURCE}\nconst again = (parsed) => ({ severity: parsed.severity ?? "warn" });\n`;
  withSandbox({ cloister: twice }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /2 defaults found/);
  });
});

test("a guard that compares anything but a string after its `!== undefined` → exit 2", () => {
  const widened = CLOISTER_SOURCE.replace(
    'parsed.severity !== "warn")',
    'parsed.severity !== "warn" && !isKnown(parsed.severity))',
  );
  withSandbox({ cloister: widened }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /reject guard holds more than/);
  });
});

test("DONE_RUNNER_FILE naming no script → exit 2, not a crash", () => {
  withSandbox({ runnerName: "done-runner.json" }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stderr:\n${r.stderr}`);
    assert.match(r.stderr, /no copy of dev\/done-runner\.mjs/);
  });
});

test("cloister source without the reject guard → exit 2, not a silent pass", () => {
  withSandbox({ cloister: "export const nothing = 1;\n" }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /reject guard/);
  });
});

// ── The mache half, read where its history reaches the record ────────────

/**
 * A mache checkout whose first commit holds `text` at the recorded path, and
 * a record of that commit.
 */
function macheCheckout(t, text = MACHE_SOURCE) {
  const root = repository(t, { [RECORDED.mache.source]: text });
  gitIn(root, "commit", "-q", "-m", "recorded");
  return { root, record: { ...RECORDED.mache, commit: gitIn(root, "rev-parse", "HEAD").trim() } };
}

/** Commit, in `root`, each of `files` (its text, or null to remove it), and return the commit. */
function commitIn(root, files) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      gitIn(root, "rm", "-q", "--", path);
    } else {
      mkdirSync(dirname(resolve(root, path)), { recursive: true });
      writeFileSync(resolve(root, path), text);
      gitIn(root, "add", "--", path);
    }
  }
  gitIn(root, "commit", "-q", "-m", "later");
  return gitIn(root, "rev-parse", "HEAD").trim();
}

const WITHOUT_OFF = MACHE_SOURCE.replace('\tSeverityOff   Severity = "off"\n', "");

test("mache at the recorded commit → satisfied, and read there", (t) => {
  const { root, record } = macheCheckout(t);
  assert.deepEqual(macheResult(root, { record, env: gitEnv() }), {
    side: "mache",
    verdict: "satisfied",
    problems: [],
    at: record.commit,
  });
});

test("a later commit that keeps the vocabulary → satisfied, read at the later commit", (t) => {
  const { root, record } = macheCheckout(t);
  const at = commitIn(root, { "README.md": "later\n" });
  assert.deepEqual(macheResult(root, { record, env: gitEnv() }), {
    side: "mache",
    verdict: "satisfied",
    problems: [],
    at,
  });
});

test("a later commit that drops a severity value → violated", (t) => {
  const { root, record } = macheCheckout(t);
  commitIn(root, { [RECORDED.mache.source]: WITHOUT_OFF });
  const result = macheResult(root, { record, env: gitEnv() });
  assert.equal(result.verdict, "violated");
  assert.deepEqual(result.problems, ["accepted severities: recorded [error, off, warn], live source has [error, warn]"]);
});

test("a later commit that flips the default arm to error → violated", (t) => {
  const { root, record } = macheCheckout(t);
  commitIn(root, {
    [RECORDED.mache.source]: MACHE_SOURCE.replace("default:\n\t\treturn SeverityWarn", "default:\n\t\treturn SeverityError"),
  });
  const result = macheResult(root, { record, env: gitEnv() });
  assert.equal(result.verdict, "violated");
  assert.deepEqual(result.problems, ['default severity: recorded "warn", live source has "error"']);
});

test("a later commit that moves the file the record names → violated: the record no longer says where it is", (t) => {
  // mache moved this file once, and the lint then said there was no mache
  // checkout beside one that was there.
  const { root, record } = macheCheckout(t);
  const at = commitIn(root, { [RECORDED.mache.source]: null, "internal/rules/severity.go": MACHE_SOURCE });
  assert.deepEqual(macheResult(root, { record, env: gitEnv() }), {
    side: "mache",
    verdict: "violated",
    at,
    problems: [
      `${RECORDED.mache.source} is not in mache at ${at.slice(0, 7)}, which descends from ${record.commit.slice(0, 7)}: mache moved or removed it`,
    ],
  });
});

test("a later commit that puts a directory where the file was → violated", (t) => {
  const { root, record } = macheCheckout(t);
  const at = commitIn(root, { [RECORDED.mache.source]: null, [`${RECORDED.mache.source}/severity.go`]: MACHE_SOURCE });
  assert.deepEqual(macheResult(root, { record, env: gitEnv() }), {
    side: "mache",
    verdict: "violated",
    at,
    problems: [`${RECORDED.mache.source} is a tree in mache at ${at.slice(0, 7)}, not a file`],
  });
});

test("a checkout older than the record → UNKNOWN, whatever its file says", (t) => {
  // An older mache holds a vocabulary the record never described: read as
  // mache's, it would be drift that never happened.
  const { root, record: older } = macheCheckout(t, WITHOUT_OFF);
  const recorded = commitIn(root, { [RECORDED.mache.source]: MACHE_SOURCE });
  gitIn(root, "checkout", "-q", older.commit);
  const result = macheResult(root, { record: { ...RECORDED.mache, commit: recorded }, env: gitEnv() });
  assert.deepEqual(result, {
    side: "mache",
    verdict: "unknown",
    problems: [],
    why: `the history at ${root} does not reach mache ${recorded.slice(0, 7)}, the commit the record was observed at`,
  });
});

test("a repository that does not hold the recorded commit, or a directory that is none → UNKNOWN", (t) => {
  // The record's own commit, which no repository a test makes holds.
  const { root } = macheCheckout(t);
  const other = macheResult(root, { env: gitEnv() });
  assert.equal(other.verdict, "unknown");
  assert.ok(
    other.why.startsWith(`git cannot tell whether the history at ${root} reaches mache ${RECORDED.mache.commit.slice(0, 7)}: `),
    other.why,
  );
  const plain = mkdtempSync(resolve(tmpdir(), "kinship-lint-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  const none = macheResult(plain, { env: gitEnv() });
  assert.equal(none.verdict, "unknown");
  assert.ok(none.why.startsWith(`git cannot tell whether the history at ${plain} reaches mache `), none.why);
});

test("the working tree is not read: a change no commit holds is not mache's", (t) => {
  const { root, record } = macheCheckout(t);
  writeFileSync(resolve(root, RECORDED.mache.source), WITHOUT_OFF);
  assert.equal(macheResult(root, { record, env: gitEnv() }).verdict, "satisfied");
});

test("a hook's repository variables do not choose the repository read", (t) => {
  // A hook gives the programs it starts its repository's variables, and with
  // them git answers for that repository, whatever directory it is run in.
  const { root, record } = macheCheckout(t);
  const hooked = repository(t, { "other.txt": "other\n" });
  gitIn(hooked, "commit", "-q", "-m", "other");
  const env = { ...gitEnv(), GIT_DIR: resolve(hooked, ".git"), GIT_WORK_TREE: hooked };
  assert.deepEqual(macheResult(root, { record, env }), {
    side: "mache",
    verdict: "satisfied",
    problems: [],
    at: record.commit,
  });
});

test("mache source without the const block → a toolchain error, not a silent pass", (t) => {
  const { root, record } = macheCheckout(t, "package smells\n");
  assert.throws(() => macheResult(root, { record, env: gitEnv() }), /constants found/);
});

test("mache Effective() returning an undeclared constant → a toolchain error", (t) => {
  const { root, record } = macheCheckout(t, MACHE_SOURCE.replace("return SeverityWarn", "return SeverityNope"));
  assert.throws(() => macheResult(root, { record, env: gitEnv() }), /unknown constant SeverityNope/);
});
