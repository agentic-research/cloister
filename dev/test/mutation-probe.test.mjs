// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/mutation-probe.mjs (`task mutate`) is opt-in, so nothing applied its
// mutants between one run and the next, and a mutant whose anchor had moved
// was found only then: the dev-escape rail's section-scope mutant matched no
// text for as long as the rail parsed TOML. The gate holds every mutant to the
// tree as it is, by the check the probe makes of a mutant before it runs one.

import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { MUTANTS, mutantProblems } from "../mutation-probe.mjs";
import { trackedFiles } from "../../lint/lib/tracked-files.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TRACKED = new Set(trackedFiles(ROOT));

test("every mutant applies to the tree as it is: its anchor once, a mutated script that parses, and a tracked suite", () => {
  assert.ok(MUTANTS.length > 0);
  const problems = MUTANTS.flatMap((m) => mutantProblems(m, ROOT, TRACKED).map((problem) => `${m.id}: ${problem}`));
  assert.deepEqual(problems, []);
});

test("each mutant is named once", () => {
  const ids = MUTANTS.map((m) => m.id);
  assert.deepEqual(
    ids.filter((id, index) => ids.indexOf(id) !== index),
    [],
  );
});

test("a mutant that cannot test what it names is refused, and the reason given", () => {
  // A mutant of the probe itself, against its own suite, which applies.
  const applies = {
    id: "probe/example",
    file: "dev/mutation-probe.mjs",
    anchor: "export const MUTANTS = [",
    replace: "export const MUTANTS = [\n",
    suite: { file: "dev/test/mutation-probe.test.mjs" },
  };
  assert.deepEqual(mutantProblems(applies, ROOT, TRACKED), []);

  const refused = (change) => mutantProblems({ ...applies, ...change }, ROOT, TRACKED);
  assert.deepEqual(refused({ anchor: "an anchor the probe does not hold" }), [
    "its anchor occurs 0 times in dev/mutation-probe.mjs, not once",
  ]);
  const twice = refused({ anchor: "export function " });
  assert.equal(twice.length, 1);
  assert.match(twice[0], /^its anchor occurs (\d+) times in dev\/mutation-probe\.mjs, not once$/);
  assert.ok(Number(/occurs (\d+) times/.exec(twice[0])[1]) > 1, twice[0]);
  assert.deepEqual(refused({ replace: applies.anchor }), ["its replacement is its anchor, so it changes nothing"]);

  // A replacement that breaks the file's syntax fails any suite that loads
  // it, which reads as a kill whatever the suite checks.
  const unparsed = refused({ replace: "export const MUTANTS = [ )" });
  assert.ok(unparsed.length > 0);
  for (const problem of unparsed) assert.match(problem, /^the mutated dev\/mutation-probe\.mjs does not parse: /);

  assert.deepEqual(refused({ file: "dev/no-such-module.mjs" }), ["dev/no-such-module.mjs is not a tracked file"]);
  assert.deepEqual(refused({ file: "dev/git-hooks/pre-push" }), [
    "dev/git-hooks/pre-push is not a script, so whether the mutant parses cannot be read",
  ]);
  assert.deepEqual(refused({ suite: { file: "dev/test/no-such.test.mjs" } }), [
    "its suite, dev/test/no-such.test.mjs, is not a tracked file",
  ]);
  // Every worker test, which names no file, is a suite.
  assert.deepEqual(refused({ suite: { file: undefined } }), []);
});
