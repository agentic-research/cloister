#!/usr/bin/env node
// lint/smell-rule-kinship.mjs
//
// Drift lint for the "mache-smell-rules-shaped" kinship claim (cloister-2fb46a).
//
// cloister says in three places that `done-rules/` mirrors mache's external
// smell-rule shape (Taskfile.yml `done:`, dev/done-runner.mjs header,
// docs/reference/task-done.md). On the severity field the two have diverged,
// and the divergence is deliberate:
//
//   mache     off | warn | error    default warn     fail-OPEN
//             internal/smells/smell_rules.go — an observability tool; the
//             gate decision is deferred to `--fail-on` at CLI invocation.
//
//   cloister  block | warn          default block    fail-SECURE
//             dev/done-runner.mjs — a pre-PR ship gate; an unannotated
//             rule must stop the ship.
//
// Both postures are right for their tool. What was wrong is that the
// divergence was unstated, so the kinship claim read as "these are
// interchangeable" when a rule file is portable in neither direction: a
// mache rule at `Severity: "error"` throws a ToolchainError here, and a
// cloister rule at `severity: "block"` is unrecognised there.
//
// This lint does not reconcile the vocabularies. It records both and fails
// when a live source stops matching what is recorded, so the divergence
// stays a documented fact instead of a drifting one.
//
// ── On the mache half being unobservable ─────────────────────────────────
//
// The cloister half is always checkable — it is in this repo. The mache half
// needs a mache checkout, and nothing guarantees one exists.
//
// When mache is absent the mache half is reported UNKNOWN, never satisfied.
// That is vigil's release-contract rule (§6.0, "unknown is never satisfied")
// and Interlace's PENDING-vs-GAP distinction: absence is evidence only where
// the observation was guaranteed to have been attempted. A check that passes
// because it had nothing to compare is precisely the failure mode this lint
// exists to catch — notme's cross-repo contract mirror verifies itself by
// byte-diff only when both repos happen to be checked out side by side, and
// says nothing at all on a single-checkout runner.
//
// A checkout says something of the record only where its history reaches the
// commit the record was observed at. An older checkout, or another
// repository, holds a file the record never described: compared with it, an
// older mache reads as drift, and one from before the file moved reads as no
// mache at all. So the mache half is read from the commit checked out there,
// never from its working tree, and only when git says that commit descends
// from the recorded one (`git merge-base --is-ancestor`). Where its history
// does not reach the recorded commit, or git cannot tell, the half is
// UNKNOWN. A checkout whose history reaches it and has no file at the
// recorded path is drift: mache moved or removed the file the record names.
//
// Point at a checkout with MACHE_REPO=/path/to/mache to observe both halves.
//
// Exit codes:
//   0 — every observed half matches what is recorded here
//   1 — drift: a live source contradicts its recorded vocabulary
//   2 — toolchain error (a source file is unreadable or unparseable)

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { withoutRepositoryVariables } from "../cli/lib/git-env.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { isScript, parseScript } from "./lib/scripts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

// ── The record ───────────────────────────────────────────────────────────
//
// Both vocabularies as observed on the dates below. This is the declaration;
// everything under "Observe" re-derives the same facts from live source and
// asserts they still agree.

export const RECORDED = {
  cloister: {
    accepted: ["block", "warn"],
    fallback: "block",
    posture: "fail-secure",
    role: "pre-PR ship gate — an unannotated rule blocks shipment",
    source: "dev/done-runner.mjs",
    observedAt: "2026-07-28",
    commit: "4e12d5ec20fed0e15a5f800a609998aad3aaa794",
  },
  mache: {
    accepted: ["off", "warn", "error"],
    fallback: "warn",
    posture: "fail-open",
    role: "observability — the gate decision is deferred to --fail-on",
    source: "internal/smells/smell_rules.go",
    observedAt: "2026-12-21",
    commit: "a1646e7b0c0274e12571b6afbd14098c2ce12379",
  },
};

class ToolchainError extends Error {}

function read(path) {
  try {
    return readFileSync(path, "utf-8");
  } catch (e) {
    throw new ToolchainError(`cannot read ${path}: ${e.message}`);
  }
}

// ── Observe: cloister ────────────────────────────────────────────────────
//
// done-runner.mjs states its vocabulary twice, and this reads both rather
// than trusting either alone:
//
//   if (parsed.severity !== undefined && parsed.severity !== "block" && ...)
//   severity: parsed.severity ?? "block",
//
// The accepted set comes from the reject guard; the fallback from the `??`.
// Each is read from the script's syntax tree (`parseScript`), so a line
// break, a comment or a pair of parentheses changes nothing, and a guard in a
// comment is no guard. Each must be written once: with two, which one the
// runner means would be the order they are read in.

/** `node` with its parentheses taken off. */
function bare(node) {
  return ts.isParenthesizedExpression(node) ? bare(node.expression) : node;
}

/** Whether `node` is `parsed.severity`. */
function isParsedSeverity(node) {
  const e = bare(node);
  return (
    ts.isPropertyAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === "parsed" &&
    e.name.text === "severity"
  );
}

/** The operands of a chain of `&&`, in order. */
function conjuncts(node) {
  const e = bare(node);
  return ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ? [...conjuncts(e.left), ...conjuncts(e.right)]
    : [e];
}

/** What `parsed.severity` is compared with by `!==` in `node`: `undefined`, a string, or nothing (`null`). */
function comparedWith(node) {
  const e = bare(node);
  if (
    !ts.isBinaryExpression(e) ||
    e.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    !isParsedSeverity(e.left)
  ) {
    return null;
  }
  const right = bare(e.right);
  if (ts.isIdentifier(right) && right.text === "undefined") return { undefined: true };
  return ts.isStringLiteralLike(right) ? { value: right.text } : null;
}

/** Whether `node` is a property named `severity`, however its name is written. */
function namesSeverity(node) {
  return (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === "severity";
}

function observeCloister(path) {
  if (!isScript(path)) {
    throw new ToolchainError(
      `DONE_RUNNER_FILE names ${path}, which is no copy of ${RECORDED.cloister.source}: that is a script, and this reads it with TypeScript's parser`,
    );
  }
  const source = parseScript(path, read(path));

  const guards = [];
  const fallbacks = [];
  const visit = (node) => {
    if (ts.isIfStatement(node)) {
      const [first, ...rest] = conjuncts(node.expression);
      if (comparedWith(first)?.undefined) {
        const compared = rest.map(comparedWith);
        if (compared.some((c) => c?.value === undefined)) {
          throw new ToolchainError(
            `${RECORDED.cloister.source}: the reject guard holds more than \`parsed.severity !== "..."\` after its \`!== undefined\``,
          );
        }
        guards.push(compared.map((c) => c.value));
      }
    }
    if (ts.isPropertyAssignment(node) && namesSeverity(node)) {
      const e = bare(node.initializer);
      if (
        ts.isBinaryExpression(e) &&
        e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        isParsedSeverity(e.left) &&
        ts.isStringLiteralLike(bare(e.right))
      ) {
        fallbacks.push(bare(e.right).text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  if (guards.length === 0) {
    throw new ToolchainError(
      `${RECORDED.cloister.source}: no \`parsed.severity !== undefined && ...\` reject guard found`,
    );
  }
  if (guards.length > 1) {
    throw new ToolchainError(
      `${RECORDED.cloister.source}: ${guards.length} reject guards found, where the runner states one`,
    );
  }
  const [accepted] = guards;
  if (accepted.length === 0) {
    throw new ToolchainError(`${RECORDED.cloister.source}: reject guard names no severity literals`);
  }
  if (fallbacks.length === 0) {
    throw new ToolchainError(
      `${RECORDED.cloister.source}: no \`severity: parsed.severity ?? "..."\` default found`,
    );
  }
  if (fallbacks.length > 1) {
    throw new ToolchainError(
      `${RECORDED.cloister.source}: ${fallbacks.length} defaults found, where the runner states one`,
    );
  }
  return { accepted, fallback: fallbacks[0] };
}

// ── Observe: mache ───────────────────────────────────────────────────────
//
//   const ( SeverityOff Severity = "off"; ... )
//   func (r *SmellRule) Effective() Severity { ... default: return SeverityWarn }
//
// The accepted set comes from the const block; the fallback from Effective()'s
// default arm, resolved back through the const block to its string value.
// mache is Go, and no Go parser runs in the gate, so this half matches the
// file's text: a shape it does not find is a toolchain error, never a pass.

function observeMache(text, source) {
  const consts = [...text.matchAll(/(Severity[A-Z]\w*)\s+Severity\s*=\s*"([^"]+)"/g)];
  if (consts.length === 0) {
    throw new ToolchainError(
      `${source}: no \`Severity<Name> Severity = "..."\` constants found`,
    );
  }
  const byIdent = new Map(consts.map((m) => [m[1], m[2]]));
  const accepted = consts.map((m) => m[2]);

  const effective = text.match(
    /func\s*\(\s*r\s*\*SmellRule\s*\)\s*Effective\s*\(\s*\)\s*Severity\s*\{([\s\S]*?)\n\}/,
  );
  if (!effective) {
    throw new ToolchainError(
      `${source}: no \`func (r *SmellRule) Effective() Severity\` found`,
    );
  }
  const fallbackArm = effective[1].match(/default:\s*\n\s*return\s+(Severity[A-Z]\w*)/);
  if (!fallbackArm) {
    throw new ToolchainError(
      `${source}: Effective() has no \`default: return Severity<Name>\` arm`,
    );
  }
  const fallback = byIdent.get(fallbackArm[1]);
  if (fallback === undefined) {
    throw new ToolchainError(
      `${source}: Effective() returns unknown constant ${fallbackArm[1]}`,
    );
  }

  return { accepted, fallback };
}

// ── Read mache where its history reaches the record ──────────────────────

/**
 * Run git in `root` as a reader: with none of git's repository variables, so
 * that a hook's repository is not the one read (cli/lib/git-env.mjs), and
 * with no optional lock, so that reading another checkout never writes it.
 * Each run is bounded, so a git that waits fails rather than hangs.
 */
function gitAt(root, env, args) {
  return spawnSync("git", ["-C", root, ...args], {
    env: { ...withoutRepositoryVariables(env), GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    timeout: 30_000,
  });
}

/** What a git run that failed said, in one line. */
function failure(run) {
  return run.error?.message ?? (run.stderr.trim().split("\n")[0] || `exit ${run.status}`);
}

/** The output of a git run in `root` that must succeed. */
function gitOut(root, env, args) {
  const run = gitAt(root, env, args);
  if (run.error !== undefined || run.status !== 0) {
    throw new ToolchainError(`git ${args[0]} in ${root}: ${failure(run)}`);
  }
  return run.stdout;
}

/**
 * What the mache checkout at `root` says of `record`. Its file at the
 * recorded path is read from the commit checked out there, and compared only
 * when that commit descends from the recorded one; otherwise the half is
 * UNKNOWN, and `why` says so. `at` is the commit read.
 *
 * @param {string} root
 * @param {{ record?: typeof RECORDED.mache, env?: Record<string, string | undefined> }} [options]
 */
export function macheResult(root, { record = RECORDED.mache, env = process.env } = {}) {
  const recorded = record.commit.slice(0, 7);
  const descends = gitAt(root, env, ["merge-base", "--is-ancestor", record.commit, "HEAD"]);
  if (descends.error === undefined && descends.status === 1) {
    return {
      side: "mache",
      verdict: "unknown",
      problems: [],
      why: `the history at ${root} does not reach mache ${recorded}, the commit the record was observed at`,
    };
  }
  if (descends.error !== undefined || descends.status !== 0) {
    return {
      side: "mache",
      verdict: "unknown",
      problems: [],
      why: `git cannot tell whether the history at ${root} reaches mache ${recorded}: ${failure(descends)}`,
    };
  }
  const at = gitOut(root, env, ["rev-parse", "--verify", "HEAD"]).trim();
  const entries = gitOut(root, env, ["ls-tree", "-z", "HEAD", "--", record.source]).split("\0").filter(Boolean);
  if (entries.length === 0) {
    return {
      side: "mache",
      verdict: "violated",
      at,
      problems: [`${record.source} is not in mache at ${at.slice(0, 7)}, which descends from ${recorded}: mache moved or removed it`],
    };
  }
  const [, type, object] = entries[0].slice(0, entries[0].indexOf("\t")).split(" ");
  if (type !== "blob") {
    return {
      side: "mache",
      verdict: "violated",
      at,
      problems: [`${record.source} is a ${type} in mache at ${at.slice(0, 7)}, not a file`],
    };
  }
  const text = gitOut(root, env, ["cat-file", "blob", object]);
  return { ...compare("mache", record, observeMache(text, record.source)), at };
}

// ── Locate mache, or explain why not ─────────────────────────────────────

/**
 * The mache checkout to read: the one `MACHE_REPO` names, else the one beside
 * this repository. `root` is null when there is none to read, and `why` says
 * what was found instead. Whether what is there is a mache that reaches the
 * record is `macheResult`'s to say.
 */
export function locateMache({ env = process.env, repoRoot = REPO_ROOT } = {}) {
  const explicit = env.MACHE_REPO;
  if (explicit) {
    return existsSync(explicit) ? { root: explicit, why: null } : { root: null, why: `MACHE_REPO=${explicit} names nothing` };
  }
  const sibling = resolve(repoRoot, "..", "mache");
  return existsSync(sibling)
    ? { root: sibling, why: null }
    : { root: null, why: `no MACHE_REPO set and no mache checkout at ${sibling}` };
}

// ── Compare ──────────────────────────────────────────────────────────────

function compare(side, recorded, observed) {
  const problems = [];
  const recAccepted = [...recorded.accepted].sort().join(", ");
  const obsAccepted = [...observed.accepted].sort().join(", ");
  if (recAccepted !== obsAccepted) {
    problems.push(
      `accepted severities: recorded [${recAccepted}], live source has [${obsAccepted}]`,
    );
  }
  if (recorded.fallback !== observed.fallback) {
    problems.push(
      `default severity: recorded "${recorded.fallback}", live source has "${observed.fallback}"`,
    );
  }
  return { side, verdict: problems.length === 0 ? "satisfied" : "violated", problems };
}

// ── Run ──────────────────────────────────────────────────────────────────

function main() {
  const results = [];

  try {
    // DONE_RUNNER_FILE overrides the parsed source, mirroring done-runner.mjs's
    // own DONE_RULES_DIR seam. Tests point it at mutated copies to prove this
    // lint actually fails on drift rather than merely passing today.
    const runner = process.env.DONE_RUNNER_FILE ?? resolve(REPO_ROOT, RECORDED.cloister.source);
    results.push(compare("cloister", RECORDED.cloister, observeCloister(runner)));

    const mache = locateMache();
    results.push(
      mache.root === null
        ? { side: "mache", verdict: "unknown", why: mache.why, problems: [] }
        : macheResult(mache.root),
    );
  } catch (e) {
    if (e instanceof ToolchainError) {
      console.error(`lint-smell-rule-kinship: ${e.message}`);
      return 2;
    }
    throw e;
  }

  const violated = results.filter((r) => r.verdict === "violated");
  const unknown = results.filter((r) => r.verdict === "unknown");

  if (violated.length > 0) {
    console.error(`\n✗ lint-smell-rule-kinship: recorded vocabulary contradicted by live source\n`);
    for (const r of violated) {
      const rec = RECORDED[r.side];
      const read = r.at === undefined ? "" : `, read at ${r.at.slice(0, 7)}`;
      console.error(`  ${r.side} (${rec.source}, recorded ${rec.observedAt} at ${rec.commit.slice(0, 7)}${read}):`);
      for (const p of r.problems) console.error(`    - ${p}`);
    }
    console.error("");
    console.error("The two severity vocabularies are deliberately different — this lint");
    console.error("does not ask them to agree. It asks that RECORDED in this file still");
    console.error("describes both. Update RECORDED (values, observedAt, commit) in the");
    console.error("same commit as the source change, and re-check whether the kinship");
    console.error("wording in Taskfile.yml `done:`, dev/done-runner.mjs and");
    console.error("docs/reference/task-done.md is still accurate. See cloister-2fb46a.");
    return 1;
  }

  console.log("lint-smell-rule-kinship: clean ✓");
  for (const side of ["cloister", "mache"]) {
    const rec = RECORDED[side];
    const r = results.find((x) => x.side === side);
    const mark =
      r.verdict !== "satisfied" ? `UNKNOWN — ${r.why}` : r.at === undefined ? "verified" : `verified at ${r.at.slice(0, 7)}`;
    console.log(
      `  ${side.padEnd(8)} ${rec.accepted.join(" | ").padEnd(18)} default "${rec.fallback}"  (${rec.posture}) — ${mark}`,
    );
  }
  if (unknown.length > 0) {
    console.log("");
    console.log("  Not every half was observed. An unobserved half is UNKNOWN, never");
    console.log("  satisfied — set MACHE_REPO=/path/to/mache to check both.");
  }
  return 0;
}

if (startedAsScript(import.meta)) {
  process.exit(main());
}
