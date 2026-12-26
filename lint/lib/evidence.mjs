// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a rail may cite as evidence that something holds: a test the gate runs
// to its end, or a CI job `ci-ok` fails on. And what it may name as the exit of
// something that does not hold yet: a bead, an issue in a named repository, or
// an ADR.
//
// Every rail that holds a list of claims to what checks them asks here
// (lint/guarantees.mjs, lint/test-contract.mjs), so a citation means the same
// in each. What is checked is that a citation names a check that runs, not
// that the check is right. A test that checks the wrong thing passes here;
// review is what catches it, as ADR-0082 found of the injection tests. Nor is
// it read whether a merge waits for `ci-ok`: that is main's branch protection,
// a setting of the repository and not a file in it.

import { readFileSync, readdirSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

import { discoverNodeTests } from "../../cli/lib/dev/test-runner.mjs";
import { namedExits } from "./citations.mjs";
import { parseScript } from "./scripts.mjs";
import { listedTasks } from "./task-list.mjs";
import { registrationsIn } from "./test-registrations.mjs";
import { trackedFiles } from "./tracked-files.mjs";

export const CI_WORKFLOW = ".github/workflows/ci.yml";
// The job docs/ARCHITECTURE.md names as "the one check to require": it fails
// unless each job it needs passed.
export const GATE_JOB = "ci-ok";
export const DEFAULT_BRANCH = "main";
const VITEST_CONFIG = "vitest.config.ts";

// ── What the gate runs ──────────────────────────────────────────────────────

/** The string list a property of an object literal holds, [] when it has none, or null when it is not one. */
function stringList(object, name) {
  const prop = object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name);
  if (prop === undefined) return [];
  const value = prop.initializer;
  if (!ts.isArrayLiteralExpression(value)) return null;
  const out = value.elements.map((e) => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : null));
  return out.includes(null) ? null : out;
}

/**
 * vitest's `test.include` and `test.exclude`, read from vitest.config.ts with
 * TypeScript's parser. Lists written any other way are refused, not guessed at,
 * and so is `passWithNoTests`: `registrationsIn` counts on vitest failing a
 * group that registers no test.
 */
export function vitestGlobs(root) {
  const source = parseScript(VITEST_CONFIG, readFileSync(resolve(root, VITEST_CONFIG), "utf8"));
  const exported = source.statements.find(ts.isExportAssignment)?.expression;
  const config = exported !== undefined && ts.isCallExpression(exported) ? exported.arguments[0] : exported;
  const testBlock = config !== undefined && ts.isObjectLiteralExpression(config)
    ? config.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "test")?.initializer
    : undefined;
  if (testBlock === undefined || !ts.isObjectLiteralExpression(testBlock) || testBlock.properties.some((p) => !ts.isPropertyAssignment(p))) {
    throw new Error(`${VITEST_CONFIG} exports no test object this reader can read, each of its settings written as one`);
  }
  if (testBlock.properties.some((p) => p.name.getText() === "passWithNoTests")) {
    throw new Error(`${VITEST_CONFIG} sets test.passWithNoTests, so vitest may pass a group that registers no test`);
  }
  const include = stringList(testBlock, "include");
  const exclude = stringList(testBlock, "exclude");
  if (include === null || exclude === null || include.length === 0) {
    throw new Error(`${VITEST_CONFIG}'s test.include and test.exclude are not lists of strings written out`);
  }
  return { include, exclude };
}

/**
 * Which runner the gate runs a test file with: "node" for a file the Node
 * runner discovers, "vitest" for one vitest.config.ts includes and does not
 * exclude, or null.
 */
export function gateRunners(root, { node = discoverNodeTests(root), globs = vitestGlobs(root) } = {}) {
  const discovered = new Set(node);
  return (path) => {
    if (discovered.has(path)) return "node";
    if (globs.include.some((g) => matchesGlob(path, g)) && !globs.exclude.some((g) => matchesGlob(path, g))) return "vitest";
    return null;
  };
}

/** The CI workflow, as YAML 1.2 reads it (so its `on:` key is the string "on"). */
export function ciWorkflow(root) {
  return parseYaml(readFileSync(resolve(root, CI_WORKFLOW), "utf8")) ?? {};
}

/**
 * Why the workflow may not run on every pull request into the default branch,
 * or null. Its `pull_request` trigger may name branches, one of them the
 * default branch, and filter on nothing else: a path, type or ignore filter
 * leaves some pull requests unchecked, and this reader does not read which.
 */
export function triggerProblem(workflow) {
  const on = workflow?.on;
  if (on === "pull_request" || (Array.isArray(on) && on.includes("pull_request"))) return null;
  if (on === null || typeof on !== "object" || Array.isArray(on) || !Object.hasOwn(on, "pull_request")) {
    return `${CI_WORKFLOW} does not run on pull_request, so a change is not checked before it merges`;
  }
  const pr = on.pull_request;
  if (pr === null) return null;
  if (typeof pr !== "object" || Array.isArray(pr)) return `${CI_WORKFLOW}'s pull_request trigger is not a mapping this reader reads`;
  const filters = Object.keys(pr).filter((key) => key !== "branches");
  if (filters.length > 0) {
    return `${CI_WORKFLOW} runs on a pull request only as its ${filters.join(", ")} filter allows, so not on every change`;
  }
  if (pr.branches !== undefined && !(Array.isArray(pr.branches) && pr.branches.includes(DEFAULT_BRANCH))) {
    return `${CI_WORKFLOW} runs on a pull request only into ${JSON.stringify(pr.branches)}, which does not name ${DEFAULT_BRANCH}`;
  }
  return null;
}

/** A job's `needs`, which GitHub reads as a list whether it is written as one or as a single name. */
function needsOf(job) {
  const needs = job?.needs;
  return needs === undefined ? [] : [].concat(needs);
}

/** The ADR numbers docs/adr/ holds, as `ADR-NNNN`. */
export function adrNumbers(root) {
  return new Set(
    readdirSync(resolve(root, "docs/adr"))
      .map((name) => /^(\d{4})-.*\.md$/.exec(name)?.[1])
      .filter(Boolean)
      .map((n) => `ADR-${n}`),
  );
}

// ── What a citation gets wrong ──────────────────────────────────────────────

/**
 * Whether a registration is the one `cited` names: its own title, alone or
 * after the titles of the groups around it, joined by ` > `, from any of them on.
 */
const named = (titles, cited) => titles.some((_, from) => !titles.slice(from).includes(null) && titles.slice(from).join(" > ") === cited);

/**
 * The checks of one repository, which a rail asks of each thing it cites. Each
 * answers with what is wrong with the citation, one sentence each that the
 * rail puts after what cites it, and with none for one that holds.
 *
 * @param {string} root
 */
export function evidenceIn(root, {
  tracked = new Set(trackedFiles(root)),
  runnerOf = gateRunners(root),
  workflow = ciWorkflow(root),
  tasks = listedTasks(root),
  adrs = adrNumbers(root),
  read = (file) => readFileSync(resolve(root, file), "utf8"),
} = {}) {
  const jobs = workflow.jobs ?? {};
  const gate = jobs[GATE_JOB];
  const registered = new Map();
  const registrations = (file) => {
    if (!registered.has(file)) registered.set(file, registrationsIn(file, read(file), (path) => (tracked.has(path) ? read(path) : null)));
    return registered.get(file);
  };

  /** A test file a citation names: one git tracks, and the gate runs. */
  const testFile = (file) => {
    if (!tracked.has(file)) return [`cites ${file}, which is not a tracked file`];
    if (runnerOf(file) === null) {
      return [`cites ${file}, which no gate runs: the Node runner does not discover it, and ${VITEST_CONFIG} does not include it`];
    }
    return [];
  };

  return {
    testFile,

    /** A test, or a group of tests, of one file: one registration has the title, and it runs to its end. */
    test(file, title) {
      const problems = testFile(file);
      if (problems.length > 0) return problems;
      const matching = registrations(file).filter((r) => named(r.titles, title));
      if (matching.length === 0) return [`cites ${JSON.stringify(title)} in ${file}, which registers no test and no group of that title`];
      if (matching.length > 1) {
        return [`cites ${JSON.stringify(title)} in ${file}, which registers ${matching.length} of that title, at lines ${matching.map((r) => r.line).join(", ")}`];
      }
      const [{ line, unrun }] = matching;
      return unrun === null ? [] : [`cites ${JSON.stringify(title)} at ${file}:${line}, which may not run, or may end without failing: ${unrun}`];
    },

    /** A CI job, for the task one of its steps runs: it runs on every pull request, and `ci-ok` fails when it fails. */
    job(name, task) {
      const declared = jobs[name];
      if (declared === undefined) return [`cites CI job ${name}, which ${CI_WORKFLOW} does not declare`];
      const problems = [];
      if (declared.if !== undefined) problems.push(`cites CI job ${name}, which runs only if ${JSON.stringify(declared.if)}`);
      if (declared["continue-on-error"] !== undefined) problems.push(`cites CI job ${name}, which sets continue-on-error`);
      if (gate !== undefined && !needsOf(gate).includes(name)) {
        problems.push(`cites CI job ${name}, which ${GATE_JOB} does not need, so ${GATE_JOB} passes when it fails`);
      }
      if (!tasks.has(task)) problems.push(`cites task ${task}, which Task does not list`);
      const directory = workflow.defaults?.run?.["working-directory"] ?? declared.defaults?.run?.["working-directory"];
      if (directory !== undefined) problems.push(`cites CI job ${name}, whose steps run from ${JSON.stringify(directory)}, not the root`);
      const steps = (declared.steps ?? []).filter((s) => typeof s?.run === "string" && s.run.trim() === `task ${task}`);
      if (steps.length === 0) {
        problems.push(`cites CI job ${name} for task ${task}, and none of its steps runs exactly \`task ${task}\``);
      } else if (steps.every((s) => s.if !== undefined || s["continue-on-error"] !== undefined || s["working-directory"] !== undefined)) {
        problems.push(`cites CI job ${name} for task ${task}, whose step runs only on a condition, may fail, or runs from another directory`);
      }
      return problems;
    },

    /** What keeps every job of the workflow from being evidence, whichever is cited: sentences of their own. */
    workflow() {
      const trigger = triggerProblem(workflow);
      return [
        ...(trigger === null ? [] : [trigger]),
        ...(gate === undefined ? [`${CI_WORKFLOW} declares no ${GATE_JOB} job, the one that fails when a job it needs fails`] : []),
      ];
    },

    /** The work `text` names as the exit of what does not hold yet: what it names instead, after "names". */
    exit(text) {
      const exits = namedExits(text);
      if (exits.length === 0) return ["names no work: a bead, an issue in a named repository (repo#N) or an ADR"];
      return exits.filter((e) => e.startsWith("ADR-") && !adrs.has(e)).map((adr) => `names ${adr}, which docs/adr/ does not hold`);
    },
  };
}
