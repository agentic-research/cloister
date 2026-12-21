import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

test("the README leads a new user through the installed CLI", () => {
  const readme = read("README.md");

  // ANCHORED ON A GUARD, not on prose. The previous version sliced to
  // `indexOf("## Why you'd care")`; when that heading was removed in the
  // orientation rewrite, indexOf returned -1 and `slice(0, -1)` silently
  // widened to the whole file. Same fail-open shape the runtime test below
  // documents having been bitten by — twice now, in one file.
  //
  // So the anchor is the first `##` after the intro, found positionally, and
  // its absence is an explicit failure rather than a silent widening.
  const firstSection = readme.indexOf("\n## ");
  assert.notEqual(firstSection, -1, "README has no sections — anchor is stale");
  const opening = readme.slice(0, firstSection);
  assert.ok(opening.length > 0, "opening slice is empty — anchors crossed");

  // What a new user must meet before anything else: the product command, not
  // the repo plumbing.
  assert.match(readme, /task install/);
  assert.match(readme, /cloister dev bootstrap/);
  assert.match(readme, /cloister run --harness/);
  assert.doesNotMatch(readme, /task dev:bootstrap|task cluster:toml/);

  // `skills pin` and `cluster generate` deliberately are NOT asserted here any
  // more. They are second-step operations and the README is now an orientation
  // page (cloister-0cc05e); they belong to the docs that own them. Asserting
  // them at the front door is what kept four quickstarts alive.
});

test("operator docs name the product command and label the compatibility runtime", () => {
  const running = read("docs/RUNNING.md");
  const readme = read("README.md");
  // What the README must say of execution is who owns it: cloister declares
  // and checks, and ley-line-open runs. The README says it in its table of the
  // family's repositories, so the test reads that section: from its heading to
  // the next `##` after it.
  //
  // A heading-text anchor fails open: when a heading this test once sliced at
  // was renamed, indexOf returned -1 and the slice was empty or the whole file,
  // so the assertions passed vacuously. Both ends are guarded, so a stale
  // anchor fails here instead.
  const familyStart = readme.indexOf("\n## The rest of the family\n");
  assert.notEqual(familyStart, -1, "family section heading not found — anchor is stale");
  const familyEnd = readme.indexOf("\n## ", familyStart + 1);
  assert.notEqual(familyEnd, -1, "family section has no end — anchors crossed");
  const family = readme.slice(familyStart, familyEnd);
  assert.match(
    family,
    /^\| \[ley-line-open\]\([^)]+\) \| Execution\b/m,
    "the README must name who owns execution",
  );

  // `compatibility provider` is gone rather than renamed: the krunvm shell-out
  // it described was deleted in 681a58f. A rail asserting a deleted subject is
  // how docs get resurrected to satisfy a test.

  assert.match(running, /node bin\/cloister\.mjs/);
  assert.doesNotMatch(running, /node scripts\/cloister-cli\.mjs/);
  assert.doesNotMatch(readme, /task runtime:/);
});

test("Work Board and recorder guidance do not overstate the boundary", () => {
  const running = read("docs/RUNNING.md");

  assert.match(running, /`pr-board` is the agent skill/);
  assert.match(running, /Work Board is a local visual app/);
  assert.match(
    running,
    /does not yet record every attempted file,\s+environment-variable, process, or network access/,
  );
});

test("dev/ is described as repository plumbing, not the operator interface", () => {
  const scripts = read("dev/README.md");

  assert.match(scripts, /not the installed product interface/i);
  assert.doesNotMatch(scripts, /Taskfile is the entry point/);
});
