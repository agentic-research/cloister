// SPDX-License-Identifier: AGPL-3.0-or-later
//
// task mutate — targeted mutation testing (cloister-dab35a).
//
// WHY THIS EXISTS
//
// Green tests and line coverage measured nothing on two real bugs this repo
// shipped:
//
//   * The gateway actor fingerprint defaulted to a TRUTHY placeholder that
//     sailed past well-known.ts's empty-check opt-out and published a
//     fabricated cluster identity. The suite did not merely miss it — it
//     ENSHRINED it: two assertions pinned the broken value verbatim, turning a
//     fail-open bug into a requirement.
//   * `resolveCABundle`'s fail-closed guard could be deleted entirely — falling
//     through to `getCABundle` with an empty root key, which then SKIPPED
//     signature verification — and all 1396 tests still passed. The behaviour
//     was correct and asserted only by a comment.
//
// Coverage answers "was this line executed". Mutation answers the question that
// actually matters: "would the suite NOTICE if the behaviour changed".
//
// WHY NOT STRYKER
//
// Stryker cannot drive `vitest-pool-workers`, which executes tests inside real
// workerd. That puts the entire ~20k-line src/ surface — every fail-closed
// security property, i.e. the only place a surviving mutant is a FINDING — out
// of its reach. It could only mutate the rails in lint/, which the curated
// mutants below already reach. Broad, noisy coverage of the well-tested half
// and nothing on the half that matters.
//
// So the mutants here are CURATED rather than generated: each one is a specific
// regression a reviewer would care about, and each carries the reason. A
// surviving mutant is a missing test, not a style nit.
//
// SAFETY
//
// Every mutant is applied to a real file and reverted in a `finally`. The probe
// REFUSES to run against a dirty working tree, so an interrupted run can never
// destroy uncommitted work; the worst case is a file restored from the copy
// held in memory.
//
// Opt-in by design: `task mutate`, never a dependency of `task lint`. It runs
// a suite for each mutant, and the inner-loop gate must stay quick. What the
// gate does run is the check the probe makes of a mutant before it runs one
// (`mutantProblems`), over every mutant (`dev/test/mutation-probe.test.mjs`),
// so a mutant stops applying in the change that moves its anchor, not at the
// next opt-in run.

import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { isScript } from "../lint/lib/scripts.mjs";
import { trackedFiles } from "../lint/lib/tracked-files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

/** A suite Node's test runner runs: the one test file. */
const node = (file) => ({ file, command: ["node", ["--test", file]] });

/** The worker tests vitest runs in workerd: the one test file, or every one when none is named. */
const vitest = (file) => ({ file, command: ["pnpm", ["exec", "vitest", "run", ...(file === undefined ? [] : [file])]] });

/**
 * Each mutant names a behaviour and breaks it. `anchor` must appear EXACTLY
 * once in `file` — if it doesn't, the probe fails loudly rather than silently
 * testing nothing (a mutant that fails to apply is the worst outcome: it looks
 * like a pass). `suite` is the tests that must notice.
 */
export const MUTANTS = [
  // ── the lint rails: does a no-op finder get caught, or do the live-tree
  // guards (which assert "no violations in the shipped tree") pass vacuously?
  {
    id: "rail/lease-gate-source:no-op",
    file: "lint/lib/env-locality.mjs",
    anchor: "export function ownedReadViolations(root, owned) {",
    replace: "export function ownedReadViolations(root, owned) {\n  return [];",
    suite: node("lint/test/lease-gate-source.test.mjs"),
    why: "a finder that reports nothing must fail the positive unit cases, not just satisfy the live-tree guard",
  },
  {
    id: "rail/silent-swallow:no-op",
    file: "lint/silent-swallow.mjs",
    anchor: "export function silentSwallows(rel, sourceFile, checker) {",
    replace: "export function silentSwallows(rel, sourceFile, checker) {\n  return [];",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "same — a no-op silent-swallow detector must be caught",
  },
  {
    id: "rail/log-shape:no-op",
    file: "lint/log-shape.mjs",
    anchor: "export function unstructuredLogs(rel, sourceFile, checker) {",
    replace: "export function unstructuredLogs(rel, sourceFile, checker) {\n  return [];",
    suite: node("lint/test/log-shape.test.mjs"),
    why: "same — a no-op string-log detector must be caught",
  },
  {
    id: "rail/trust-env-locality:no-op",
    file: "lint/lib/env-locality.mjs",
    anchor: "export function ownedReadViolations(root, owned) {",
    replace: "export function ownedReadViolations(root, owned) {\n  return [];",
    suite: node("lint/test/trust-env-locality.test.mjs"),
    why: "same — a no-op trust-env locality detector must be caught",
  },
  {
    id: "rail/dev-escape:no-op",
    file: "lint/dev-escape.mjs",
    anchor: "export function findDevEscapes(rel, text) {",
    replace: "export function findDevEscapes(rel, text) {\n  return [];",
    suite: node("lint/test/dev-escape.test.mjs"),
    why: "same — a no-op dev-escape detector must be caught",
  },

  // ── semantic rail mutants: the boundaries that were easy to get wrong.
  {
    id: "rail/dev-escape:section-scope",
    file: "lint/dev-escape.mjs",
    anchor: "for (const [input, spec] of Object.entries(parse(text).inputs ?? {})) {",
    replace: "for (const [input, spec] of Object.entries({ ...parse(text).inputs, ...parse(text).connections })) {",
    suite: node("lint/test/dev-escape.test.mjs"),
    why: "`from` is overloaded — [[connections]] from is a bundle name. Reading a connection's `from` as an input's must fail",
  },
  {
    id: "rail/lease-gate-source:destructuring",
    file: "lint/lib/env-reads.mjs",
    anchor: "} else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {",
    replace: "} else if (false) {",
    suite: node("lint/test/lease-gate-source.test.mjs"),
    why: "a destructured binding is a read: `const { INTERLACE_ROOT_PUBKEY } = env` got past the rail while it matched text",
  },
  {
    id: "rail/trust-env-locality:stale-owner",
    file: "lint/lib/env-locality.mjs",
    anchor: 'if (!at.some((site) => fileOf(site) === file)) violations.push({ name, allow, problem: "unread", at: file });',
    replace: "void file;",
    suite: node("lint/test/trust-env-locality.test.mjs"),
    why: "an owner that reads its binding nowhere leaves the table naming a resolver that is not one",
  },
  {
    id: "rail/log-shape:allow-marker-bypass",
    file: "lint/log-shape.mjs",
    anchor: "const marked = markers.some((marker) => marker.line <= line && line - marker.line <= ALLOW_LOOKBACK);",
    replace: "const marked = true;",
    suite: node("lint/test/log-shape.test.mjs"),
    why: "treating every site as allow-marked silently disables the rail",
  },
  {
    id: "rail/log-shape:second-argument",
    file: "lint/log-shape.mjs",
    anchor: "if (call.arguments.length !== 1) return false;",
    replace: "if (call.arguments.length === 0) return false;",
    suite: node("lint/test/log-shape.test.mjs"),
    why: "a second argument is logged as console writes it, unstructured, beside the one JSON object",
  },
  {
    id: "rail/silent-swallow:assume-used",
    file: "lint/silent-swallow.mjs",
    anchor: "let used = false;",
    replace: "let used = true;",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "assuming every catch uses its error silently disables the rail",
  },
  {
    id: "rail/silent-swallow:by-name",
    file: "lint/silent-swallow.mjs",
    anchor: "bound.has(referencedSymbol(node, checker))",
    replace: "[...bound].some((symbol) => symbol.name === node.text)",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "the binding is the checker's symbol: a name in the clause that shadows the error is not it",
  },
  {
    id: "rail/silent-swallow:dropped-reads",
    file: "lint/silent-swallow.mjs",
    anchor: "function dropped(reference) {",
    replace: "function dropped(reference) {\n  return false;",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "a read whose value the program drops does nothing with the error: `void error` is the way to write one that passes a check of unused names",
  },
  {
    id: "rail/silent-swallow:writes-read",
    file: "lint/silent-swallow.mjs",
    anchor: "function writtenOnly(reference) {",
    replace: "function writtenOnly(reference) {\n  return false;",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "writing over the error does nothing with it",
  },
  {
    id: "rail/silent-swallow:type-query",
    file: "lint/silent-swallow.mjs",
    anchor: "if (used || ts.isTypeQueryNode(node)) return;",
    replace: "if (used) return;",
    suite: node("lint/test/silent-swallow.test.mjs"),
    why: "a `typeof` in a type reads no value",
  },
  {
    id: "rail/vault-id-source:no-op",
    file: "lint/vault-id-source.mjs",
    anchor: "export function collectVaultIdSources(root = REPO_ROOT) {",
    replace: "export function collectVaultIdSources(root = REPO_ROOT) {\n  return { violations: [], problems: [], unread: [], files: 0 };",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a rail that reads nothing must fail the fixture cases, not just satisfy the live-tree guard",
  },
  {
    id: "rail/vault-id-source:written-class-only",
    file: "lint/vault-id-source.mjs",
    anchor: "if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;",
    replace: "if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a namespace whose class is not written holds the class the configuration binds, which may be the vault's",
  },
  {
    id: "rail/vault-id-source:declarations-only",
    file: "lint/vault-id-source.mjs",
    anchor: "  const assignedTo = (node) => {",
    replace: "  const assignedTo = (node) => {\n    return false;",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a destructuring assignment reads a member as a destructuring declaration does",
  },
  {
    id: "rail/vault-id-source:no-supertypes",
    file: "lint/vault-id-source.mjs",
    anchor: "return checker.isTypeAssignableTo(vaultNamespace, type) || checker.isTypeAssignableTo(type, vaultNamespace);",
    replace: "return checker.isTypeAssignableTo(type, vaultNamespace);",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "the vault's namespace is a value of a structural type that declares the member, such as a parameter's",
  },
  {
    id: "rail/vault-id-source:no-subtypes",
    file: "lint/vault-id-source.mjs",
    anchor: "return checker.isTypeAssignableTo(vaultNamespace, type) || checker.isTypeAssignableTo(type, vaultNamespace);",
    replace: "return checker.isTypeAssignableTo(vaultNamespace, type);",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a type guard narrows the vault's namespace to an interface that extends it",
  },
  {
    id: "rail/vault-id-source:generic-key-names-nothing",
    file: "lint/lib/gateway-program.mjs",
    anchor: "return constraint === undefined ? null : keyNames(constraint, checker);",
    replace: "return [];",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a generic key may be each name its constraint admits",
  },
  {
    id: "rail/vault-id-source:generic-value-is-not",
    file: "lint/vault-id-source.mjs",
    anchor: "return constraint === undefined || mayBeVault(constraint);",
    replace: "return false;",
    suite: node("lint/test/vault-id-source.test.mjs"),
    why: "a value of a generic type may be any value its constraint admits",
  },

  // ── build-leg validation.
  {
    id: "build/actor-fingerprint:never-throws",
    file: "cli/lib/cluster/toml-to-cluster.mjs",
    anchor: "export function assertActorFingerprint(fp) {",
    replace: "export function assertActorFingerprint(fp) {\n  return fp;",
    suite: node("cli/test/cluster/cluster-toml-roundtrip.test.mjs"),
    why: "a non-empty fingerprint is PUBLISHED on /.well-known — accepting a malformed one advertises a fabricated identity",
  },

  {
    id: "build/matchmaker:not-fail-closed",
    file: "cli/lib/cluster/capability-matchmaker.mjs",
    anchor: '        throw new MatchError(\n          "unsatisfied",',
    replace: '        bindings.push({ consumer: input.name, capability: cap, provider: null }); if (false) throw new MatchError(\n          "unsatisfied",',
    suite: node("cli/test/cluster/capability-matchmaker.test.mjs"),
    why: "ADR-0054's whole claim is that an unsatisfiable request is REJECTED, not approximated — silently binding null is the failure mode the neural experiment had",
  },

  {
    id: "build/image-reference:any-digest",
    file: "cli/lib/oci-artifact.mjs",
    anchor: "  const digestProblem = digest === null ? null : imageDigestProblem(digest);",
    replace: "  const digestProblem = null;",
    suite: node("cli/test/runtime/image-reference.test.mjs"),
    why: "a digest the lock cannot record, or LLO's importer cannot verify, would pass as the pin a placement runs (ADR-0083 §2, amended 2026-12-22)",
  },

  // ── the fail-closed security paths. A survivor here is a FINDING, not a nit.
  {
    id: "src/lease-gate:never-enforces",
    file: "src/routes/lease-gate.ts",
    anchor: '  if (isDev && !hasAuthority) return { mode: "off" };',
    replace: '  return { mode: "off" };',
    suite: vitest(),
    why: "THE security property: if the gate always resolves off, auth is never enforced on any request",
  },
  {
    id: "src/ca-bundle-source:not-fail-closed",
    file: "src/storage/ca-bundle-source.ts",
    anchor: 'throw new CaUnavailableError(\n      "no CA trust anchor',
    replace:
      'return await getCABundle(notmeBundleFetcher(env), nowMs, { root: new Uint8Array(0), ledger }); throw new CaUnavailableError(\n      "no CA trust anchor',
    suite: vitest("test/storage/ca-bundle-source.test.ts"),
    why: "falling through with an empty root key once SKIPPED signature verification — this survived 1396 tests until a test was written for it",
  },

  // ── how a log writes a caught value (src/obs/log.ts).
  {
    id: "src/log:describing-throws",
    file: "src/obs/log.ts",
    anchor: "  } catch {\n    return { type: kind, message: UNREADABLE };\n  }",
    replace: "  } catch (error) {\n    throw error;\n  }",
    suite: vitest("test/obs-log.test.ts"),
    why: "a log is written in a catch clause, so a description that throws replaces the error it was describing",
  },
  {
    id: "src/log:cycle-unbroken",
    file: "src/obs/log.ts",
    anchor: "return written.has(cause) ? description : { ...description, cause: describe(cause, written, depth + 1) };",
    replace: "return { ...description, cause: describe(cause, written, depth + 1) };",
    suite: vitest("test/obs-log.test.ts"),
    why: "a cause already written above is the same error again; a cycle would be written until the chain is cut",
  },
  {
    id: "src/log:chain-uncut",
    file: "src/obs/log.ts",
    anchor: 'if (depth === CAUSE_DEPTH || !("cause" in thrown)) return description;',
    replace: 'if (!("cause" in thrown)) return description;',
    suite: vitest("test/obs-log.test.ts"),
    why: "a chain of causes that is never cut makes one log line as long as the chain",
  },
  {
    id: "src/log:err-written-as-given",
    file: "src/obs/log.ts",
    anchor: '  if (Object.hasOwn(fields, "err")) fields.err = describeError(fields.err);\n',
    replace: "",
    suite: vitest("test/obs-log.test.ts"),
    why: "err is written one way whatever was thrown, so a reader finds its type and message on every log",
  },
  {
    id: "src/log:errors-written-as-json",
    file: "src/obs/log.ts",
    anchor: "const line = JSON.stringify({ target, op, outcome, ...fields }, writeErrors);",
    replace: "const line = JSON.stringify({ target, op, outcome, ...fields });",
    suite: vitest("test/obs-log.test.ts"),
    why: "JSON writes most Errors as {}, so an Error in another field would say nothing",
  },

  // ── what a lease refusal records (ADR-0085).
  {
    id: "src/lease-middleware:ca-refusal-drops-why",
    file: "src/routes/lease-middleware.ts",
    anchor: 'return refuse(ERR_CA_UNAVAILABLE, "CA bundle unavailable", { err });',
    replace: 'return refuse(ERR_CA_UNAVAILABLE, "CA bundle unavailable");',
    suite: vitest("test/routes/lease-gate.test.ts"),
    why: "a refusal for want of a CA bundle would say the bundle was unavailable and not why: no anchor, or what notme's bundle failed (ADR-0085, amended 2026-12-21)",
  },
];

/**
 * What keeps a mutant from testing what it names, on the tree at `root`: a
 * file or a suite that is not tracked, a file that is not a script, an anchor
 * the file holds other than once, or a replacement that changes nothing or
 * that the parser refuses. Each is an error, never a kill: a mutant that does
 * not apply tests nothing, and one that breaks the file's syntax fails its
 * suite whatever the suite checks.
 */
export function mutantProblems(m, root = REPO_ROOT, tracked = new Set(trackedFiles(root))) {
  const problems = [];
  if (m.suite.file !== undefined && !tracked.has(m.suite.file)) problems.push(`its suite, ${m.suite.file}, is not a tracked file`);
  if (!tracked.has(m.file)) return [...problems, `${m.file} is not a tracked file`];
  if (!isScript(m.file)) return [...problems, `${m.file} is not a script, so whether the mutant parses cannot be read`];
  const original = readFileSync(resolve(root, m.file), "utf8");
  const count = original.split(m.anchor).length - 1;
  if (count !== 1) return [...problems, `its anchor occurs ${count} times in ${m.file}, not once`];
  const mutated = original.replace(m.anchor, () => m.replace);
  if (mutated === original) return [...problems, "its replacement is its anchor, so it changes nothing"];
  const { diagnostics = [] } = ts.transpileModule(mutated, { fileName: m.file, reportDiagnostics: true });
  return [
    ...problems,
    ...diagnostics.map((d) => `the mutated ${m.file} does not parse: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`),
  ];
}

function gitIsClean() {
  const r = spawnSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
  const dirty = (r.stdout || "")
    .split("\n")
    .filter((l) => l.trim() !== "")
    // The bead DB churns constantly and is not source; ignore it.
    .filter((l) => !l.includes(".beads/"))
    .filter((l) => !l.startsWith("??"));
  return { clean: dirty.length === 0, dirty };
}

// A mutant result is only meaningful if the suite PASSES on unmutated code.
// Without this, a missing/broken test command exits non-zero and the probe
// reports "killed" — safety it never verified. That is the same sin as a test
// asserting current output, and it bit this very script: the ca-bundle-source
// mutant reported "killed" on a branch where its test file did not yet exist.
const baselineCache = new Map();
function baselinePasses(m) {
  const [cmd, args] = m.suite.command;
  const key = [cmd, ...args].join(" ");
  if (!baselineCache.has(key)) {
    const r = spawnSync(cmd, args, {
      cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe", timeout: 15 * 60 * 1000,
    });
    baselineCache.set(key, r.status === 0);
  }
  return baselineCache.get(key);
}

function runMutant(m, tracked) {
  const problems = mutantProblems(m, REPO_ROOT, tracked);
  if (problems.length > 0) return { id: m.id, status: "ERROR", detail: problems.join("; ") };
  if (!baselinePasses(m)) {
    return {
      id: m.id,
      status: "ERROR",
      detail: "test command FAILS on unmutated code (missing file? broken suite?) — a 'killed' here would be meaningless",
    };
  }
  const abs = resolve(REPO_ROOT, m.file);
  const original = readFileSync(abs, "utf8");
  try {
    writeFileSync(abs, original.replace(m.anchor, () => m.replace));
    const [cmd, args] = m.suite.command;
    const r = spawnSync(cmd, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 15 * 60 * 1000,
    });
    // Non-zero exit = a test failed = the mutant was detected.
    return { id: m.id, status: r.status === 0 ? "SURVIVED" : "killed", why: m.why };
  } finally {
    writeFileSync(abs, original);
  }
}

// ── CLI ──
if (startedAsScript(import.meta)) {
  const only = process.argv.slice(2).find((a) => a.startsWith("--only="));
  const selected = only ? MUTANTS.filter((m) => m.id.includes(only.slice("--only=".length))) : MUTANTS;

  const tracked = new Set(trackedFiles(REPO_ROOT));
  const { clean, dirty } = gitIsClean();
  if (!clean) {
    console.error("mutation-probe: REFUSING to run — the working tree has uncommitted changes.");
    console.error("  Mutants rewrite real files; a crash mid-run could clobber your work. Commit or stash first.");
    for (const d of dirty.slice(0, 10)) console.error(`    ${d}`);
    process.exit(2);
  }

  console.log(`mutation-probe: ${selected.length} curated mutant(s). A SURVIVOR means a missing test.\n`);
  const results = [];
  for (const m of selected) {
    process.stdout.write(`  ${m.id.padEnd(42)} … `);
    const r = runMutant(m, tracked);
    results.push(r);
    const label =
      r.status === "killed" ? "\x1b[32mkilled\x1b[0m" :
      r.status === "SURVIVED" ? "\x1b[31mSURVIVED\x1b[0m" : "\x1b[33mERROR\x1b[0m";
    console.log(label + (r.detail ? ` — ${r.detail}` : ""));
  }

  const survived = results.filter((r) => r.status === "SURVIVED");
  const errored = results.filter((r) => r.status === "ERROR");
  const killed = results.filter((r) => r.status === "killed").length;

  console.log(`\nmutation score: ${killed}/${results.length} killed`);
  for (const s of survived) {
    console.log(`\n  \x1b[31mSURVIVED\x1b[0m ${s.id}`);
    console.log(`    ${s.why}`);
    console.log(`    → write a test that fails when this behaviour is removed.`);
  }
  for (const e of errored) console.log(`\n  \x1b[33mERROR\x1b[0m ${e.id}: ${e.detail}`);

  const post = gitIsClean();
  if (!post.clean) {
    console.error("\nmutation-probe: tree NOT restored after run — inspect immediately:");
    for (const d of post.dirty) console.error(`    ${d}`);
    process.exit(2);
  }
  console.log("tree restored cleanly.");
  process.exit(survived.length > 0 || errored.length > 0 ? 1 : 0);
}
