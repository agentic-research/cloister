// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The timing rail holds cloister's constants to what its checks defend, and
// its copy of notme's maximum bundle age to the record, which a notme
// checkout is held to where its history reaches the recorded commit. It runs
// against the real tree, and against notme checkouts the tests make.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { CLOISTER, RECORDED, locateNotme, notmeResult, timingProblems } from "../timing-invariants.mjs";
import { gitEnv, gitIn, repository } from "./fixtures/repository.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const RAIL = resolve(REPO_ROOT, "lint/timing-invariants.mjs");
const UNOBSERVED = { verdict: "unknown", why: "not observed", problems: [] };
const RECORDED7 = RECORDED.commit.slice(0, 7);

// ── cloister's constants ─────────────────────────────────────────────────

test("the real tree holds: the retention is at least twice the skew bound, and the bundle age is notme's as recorded", () => {
  assert.deepEqual(timingProblems(CLOISTER, UNOBSERVED), []);
});

test("the rail passes on the real tree, and says notme's half is UNKNOWN when no checkout is read", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "timing-lint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = resolve(dir, "notme");
  const run = spawnSync(process.execPath, [RAIL], {
    cwd: REPO_ROOT,
    env: { ...process.env, NOTME_REPO: missing },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.stderr, "");
  assert.equal(run.status, 0);
  assert.equal(
    run.stdout,
    [
      "lint-timing-invariants: clean ✓",
      `  SEEN_NONCES_RETENTION_MS = ${CLOISTER.SEEN_NONCES_RETENTION_MS} ms, at least twice MAX_CLOCK_SKEW_MS = ${CLOISTER.MAX_CLOCK_SKEW_MS} ms`,
      `  BUNDLE_MAX_AGE_MS = ${CLOISTER.BUNDLE_MAX_AGE_MS} ms, notme's as recorded ${RECORDED.observedAt} at ${RECORDED7} — UNKNOWN — NOTME_REPO=${missing} names nothing`,
      "",
      "  notme was not observed, so its half is UNKNOWN, never satisfied.",
      "  Set NOTME_REPO=/path/to/notme to check it.",
      "",
    ].join("\n"),
  );
});

test("a retention of exactly twice the skew bound holds, and a millisecond less is refused", () => {
  const withRetention = (retention) =>
    timingProblems({ ...CLOISTER, MAX_CLOCK_SKEW_MS: 60_000, SEEN_NONCES_RETENTION_MS: retention }, UNOBSERVED);
  assert.deepEqual(withRetention(120_000), []);
  assert.deepEqual(withRetention(119_999), [
    "SEEN_NONCES_RETENTION_MS is 119999 ms, less than twice MAX_CLOCK_SKEW_MS (120000 ms): " +
      "a replay passes the skew bound up to twice the bound after its nonce was admitted",
  ]);
});

test("a bundle age that is not notme's, as recorded, is refused", () => {
  assert.deepEqual(timingProblems({ ...CLOISTER, BUNDLE_MAX_AGE_MS: 240_000 }, UNOBSERVED), [
    `BUNDLE_MAX_AGE_MS is 240000 ms, and notme's BUNDLE_MAX_AGE_MS, recorded at ${RECORDED7}, is 300000 ms`,
  ]);
});

test("what notme's checkout contradicts is refused beside what the constants do", () => {
  const contradicted = { verdict: "violated", at: RECORDED.commit, problems: ["notme says otherwise"] };
  assert.deepEqual(timingProblems({ ...CLOISTER, BUNDLE_MAX_AGE_MS: 1 }, contradicted), [
    `BUNDLE_MAX_AGE_MS is 1 ms, and notme's BUNDLE_MAX_AGE_MS, recorded at ${RECORDED7}, is 300000 ms`,
    "notme says otherwise",
  ]);
});

// ── notme's half, read where its history reaches the record ──────────────

/** notme's file, declaring its maximum age as `value`. */
const notmeFile = (value) => `// The revocation authority.\nexport const BUNDLE_MAX_AGE_MS = ${value};\n`;

/** A notme checkout whose first commit holds `text` at the recorded path, and a record of that commit. */
function notmeCheckout(t, text = notmeFile("5 * 60 * 1000")) {
  const root = repository(t, { [RECORDED.path]: text });
  gitIn(root, "commit", "-q", "-m", "recorded");
  return { root, record: { ...RECORDED, commit: gitIn(root, "rev-parse", "HEAD").trim() } };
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

/** The first line git writes on stderr for `args` in `dir`, run as the rail runs it. */
function gitSays(dir, args) {
  const run = spawnSync("git", ["-C", dir, ...args], {
    env: { ...withoutRepositoryVariables(gitEnv()), GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    timeout: 30_000,
  });
  return run.stderr.trim().split("\n")[0];
}

test("notme at the recorded commit → satisfied, and read there", (t) => {
  const { root, record } = notmeCheckout(t);
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), { verdict: "satisfied", at: record.commit, problems: [] });
});

test("a later commit that writes the same value another way → satisfied, read at the later commit", (t) => {
  const { root, record } = notmeCheckout(t);
  const later = commitIn(root, { [RECORDED.path]: notmeFile("300_000") });
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), { verdict: "satisfied", at: later, problems: [] });
});

test("a later commit that changes the value → violated, naming both", (t) => {
  const { root, record } = notmeCheckout(t);
  const later = commitIn(root, { [RECORDED.path]: notmeFile("10 * 60 * 1000") });
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), {
    verdict: "violated",
    at: later,
    problems: [
      `notme's BUNDLE_MAX_AGE_MS is 600000 ms at ${later.slice(0, 7)}, which descends from ${record.commit.slice(0, 7)}, and the record says 300000 ms`,
    ],
  });
});

test("a later commit that writes the value as no arithmetic on numerals → violated: the record cannot be checked", (t) => {
  const { root, record } = notmeCheckout(t);
  const later = commitIn(root, { [RECORDED.path]: "const MINUTE = 60_000;\nexport const BUNDLE_MAX_AGE_MS = 5 * MINUTE;\n" });
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), {
    verdict: "violated",
    at: later,
    problems: [
      `notme's BUNDLE_MAX_AGE_MS cannot be read at ${later.slice(0, 7)}, which descends from ${record.commit.slice(0, 7)}: ` +
        `${RECORDED.path}:2: MINUTE is not arithmetic on numerals`,
    ],
  });
});

test("a later commit that moves the file → violated: the record no longer says where it is", (t) => {
  const { root, record } = notmeCheckout(t);
  const later = commitIn(root, { [RECORDED.path]: null, "worker/src/bundle-age.ts": notmeFile("5 * 60 * 1000") });
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), {
    verdict: "violated",
    at: later,
    problems: [
      `${RECORDED.path} is not in notme at ${later.slice(0, 7)}, which descends from ${record.commit.slice(0, 7)}: notme moved or removed it`,
    ],
  });
});

test("a checkout older than the record → UNKNOWN, whatever its file says", (t) => {
  const { root, record: older } = notmeCheckout(t, notmeFile("60 * 1000"));
  const recorded = commitIn(root, { [RECORDED.path]: notmeFile("5 * 60 * 1000") });
  gitIn(root, "checkout", "-q", older.commit);
  assert.deepEqual(notmeResult(root, { record: { ...RECORDED, commit: recorded }, env: gitEnv() }), {
    verdict: "unknown",
    problems: [],
    why: `the history at ${root} does not reach notme ${recorded.slice(0, 7)}, the commit the record was observed at`,
  });
});

test("a repository that does not hold the recorded commit, or a directory that is none → UNKNOWN, with what git said", (t) => {
  const { root } = notmeCheckout(t);
  const plain = mkdtempSync(resolve(tmpdir(), "timing-lint-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  for (const dir of [root, plain]) {
    assert.deepEqual(notmeResult(dir, { env: gitEnv() }), {
      verdict: "unknown",
      problems: [],
      why: `git cannot tell whether the history at ${dir} reaches notme ${RECORDED7}: ${gitSays(dir, ["merge-base", "--is-ancestor", RECORDED.commit, "HEAD"])}`,
    });
  }
});

test("the working tree is not read: a change no commit holds is not notme's", (t) => {
  const { root, record } = notmeCheckout(t);
  writeFileSync(resolve(root, RECORDED.path), notmeFile("1"));
  assert.deepEqual(notmeResult(root, { record, env: gitEnv() }), { verdict: "satisfied", at: record.commit, problems: [] });
});

test("the checkout is the one NOTME_REPO names, else the directory beside this repository", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "timing-lint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = resolve(dir, "cloister");
  mkdirSync(repoRoot);
  const sibling = resolve(dir, "notme");
  assert.deepEqual(locateNotme({ env: {}, repoRoot }), {
    root: null,
    why: `no NOTME_REPO set and no notme checkout at ${sibling}`,
  });
  mkdirSync(sibling);
  assert.deepEqual(locateNotme({ env: {}, repoRoot }), { root: sibling, why: null });
  const named = resolve(dir, "elsewhere");
  assert.deepEqual(locateNotme({ env: { NOTME_REPO: named }, repoRoot }), {
    root: null,
    why: `NOTME_REPO=${named} names nothing`,
  });
  mkdirSync(named);
  assert.deepEqual(locateNotme({ env: { NOTME_REPO: named }, repoRoot }), { root: named, why: null });
});
