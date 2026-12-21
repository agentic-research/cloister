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

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { RECORDED, locateMache } from "../smell-rule-kinship.mjs";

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

function makeSandbox({ cloister = CLOISTER_SOURCE, mache = MACHE_SOURCE, runnerName = "done-runner.mjs" } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), "kinship-lint-"));
  const cloisterFile = resolve(dir, runnerName);
  writeFileSync(cloisterFile, cloister);

  let macheRoot = null;
  if (mache !== null) {
    macheRoot = resolve(dir, "mache");
    const source = resolve(macheRoot, RECORDED.mache.source);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, mache);
  } else {
    // An existing directory that is demonstrably not a mache checkout —
    // exercises the unobservable-half branch.
    macheRoot = resolve(dir, "not-mache");
    mkdirSync(macheRoot, { recursive: true });
  }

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

test("both halves match what is recorded → exit 0, both verified", () => {
  withSandbox({}, (r) => {
    assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /clean/);
    assert.match(r.stdout, /cloister.*block \| warn.*verified/);
    assert.match(r.stdout, /mache.*off \| warn \| error.*verified/);
  });
});

test("the real tree passes — RECORDED describes the checked-in sources", () => {
  // No sandbox: this is the lint running against cloister's actual
  // done-runner.mjs. The mache half may be unknown here (no checkout on a
  // cold runner) and that is allowed; the cloister half must be verified.
  const r = spawnSync("node", [LINT_SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
  assert.match(r.stdout, /cloister.*verified/);
});

// ── An unobserved half is UNKNOWN, never satisfied ───────────────────────

test("mache unreachable → exit 0 but reported UNKNOWN with a reason, not verified", () => {
  withSandbox({ mache: null }, (r) => {
    assert.equal(r.status, 0, `expected pass; stderr:\n${r.stderr}`);
    assert.match(r.stdout, /mache.*UNKNOWN/);
    assert.doesNotMatch(r.stdout, /mache.*verified/);
    assert.ok(r.stdout.includes(`has no ${RECORDED.mache.source}`), r.stdout);
    assert.match(r.stdout, /never\n?\s*satisfied/);
  });
});

test("a checkout beside this one that lacks the recorded source is named as one, not as no checkout", () => {
  // mache moved the file the record names, and the lint said there was no
  // mache checkout beside one that was there.
  const dir = mkdtempSync(resolve(tmpdir(), "kinship-lint-"));
  try {
    const repoRoot = resolve(dir, "cloister");
    mkdirSync(repoRoot);
    assert.deepEqual(locateMache({ env: {}, repoRoot }), {
      root: null,
      why: `no MACHE_REPO set and no mache checkout at ${resolve(dir, "mache")}`,
    });
    mkdirSync(resolve(dir, "mache"));
    assert.deepEqual(locateMache({ env: {}, repoRoot }), {
      root: null,
      why: `no MACHE_REPO set, and ${resolve(dir, "mache")} has no ${RECORDED.mache.source}`,
    });
    const source = resolve(dir, "mache", RECORDED.mache.source);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, MACHE_SOURCE);
    assert.deepEqual(locateMache({ env: {}, repoRoot }), { root: resolve(dir, "mache"), why: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

// ── Drift on the mache half ──────────────────────────────────────────────

test("mache drops a severity value → exit 1", () => {
  const drifted = MACHE_SOURCE.replace('\tSeverityOff   Severity = "off"\n', "");
  withSandbox({ mache: drifted }, (r) => {
    assert.equal(r.status, 1, `expected drift exit 1; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /accepted severities/);
    assert.match(r.stderr, /mache/);
  });
});

test("mache flips its default arm to error → exit 1", () => {
  const drifted = MACHE_SOURCE.replace(
    "default:\n\t\treturn SeverityWarn",
    "default:\n\t\treturn SeverityError",
  );
  withSandbox({ mache: drifted }, (r) => {
    assert.equal(r.status, 1, `expected drift exit 1; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /default severity: recorded "warn", live source has "error"/);
  });
});

// ── Unparseable sources are a toolchain error, not a pass ────────────────

test("cloister source without the reject guard → exit 2, not a silent pass", () => {
  withSandbox({ cloister: "export const nothing = 1;\n" }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /reject guard/);
  });
});

test("mache source without the const block → exit 2, not a silent pass", () => {
  withSandbox({ mache: "package cmd\n" }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /constants found/);
  });
});

test("mache Effective() returning an undeclared constant → exit 2", () => {
  const drifted = MACHE_SOURCE.replace("return SeverityWarn", "return SeverityNope");
  withSandbox({ mache: drifted }, (r) => {
    assert.equal(r.status, 2, `expected toolchain exit 2; stdout:\n${r.stdout}`);
    assert.match(r.stderr, /unknown constant SeverityNope/);
  });
});
