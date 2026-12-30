// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Tests for config-sources.mjs, the check `task config:check` and each launch
// of the gateway's Worker run (cloister-21f273). No regex assertions per
// operator request — substring + structural checks only.
//
// Run with: node --test cli/test/dev/config-source-check.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ConfigSourceError,
  DEV_VARS,
  assertConfigSourcesSafe,
  configSourceProblems,
  main,
} from "../../lib/dev/config-sources.mjs";

/** A value that stands for a secret, which no report may hold. */
const SECRET = "fixture-value-never-printed";

/** @param {import("node:test").TestContext} t @param {Record<string, string>} files */
function checkout(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "config-sources-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("a checkout with no .dev.vars has no problem, whatever else it holds", (t) => {
  const dir = checkout(t, { ".env.local": `DEV_VAULT_KEK=${SECRET}\n`, ".env": `X=${SECRET}\n` });
  assert.deepEqual(configSourceProblems(dir), []);
  assertConfigSourcesSafe(dir);
});

test("a .dev.vars is refused, named, and nothing in it is printed", (t) => {
  const dir = checkout(t, { [DEV_VARS]: `CLOISTER_MODE=dev\nDEV_RECEIPT_SIGNER_TOKEN=${SECRET}\n` });
  const problems = configSourceProblems(dir);
  assert.equal(problems.length, 1);
  assert.ok(problems[0].startsWith(`${join(dir, DEV_VARS)} is bound by no launch`), problems[0]);
  assert.ok(problems[0].includes("Move a value of your own to .env.local, and remove the file."), problems[0]);
  assert.throws(
    () => assertConfigSourcesSafe(dir),
    (error) => error instanceof ConfigSourceError
      && error.message.includes(join(dir, DEV_VARS))
      && !error.message.includes(SECRET)
      && !error.message.includes("DEV_RECEIPT_SIGNER_TOKEN"),
  );
});

test("an empty .dev.vars is refused too: a wrangler dev started by hand binds it in place of .env.local", (t) => {
  const dir = checkout(t, { [DEV_VARS]: "", ".env.local": `DEV_VAULT_KEK=${SECRET}\n` });
  assert.equal(configSourceProblems(dir).length, 1);
});

test("config:check exits 1 on a .dev.vars and 0 without, and prints no value", (t) => {
  const refused = checkout(t, { [DEV_VARS]: `DEV_RECEIPT_SIGNER_TOKEN=${SECRET}\n` });
  const clean = checkout(t, { ".env.local": `DEV_VAULT_KEK=${SECRET}\n` });
  /** @type {string[]} */
  const said = [];
  const io = { log: (/** @type {string} */ line) => { said.push(line); }, errLog: (/** @type {string} */ line) => { said.push(line); } };
  assert.equal(main([], { ...io, root: refused }), 1);
  assert.equal(main([], { ...io, root: clean }), 0);
  assert.equal(said.length, 2);
  assert.ok(said[0].startsWith("config:check: FAIL"), said[0]);
  assert.ok(said[1].startsWith("config:check: OK"), said[1]);
  assert.equal(said.some((line) => line.includes(SECRET)), false);
});

test("the check reads whether the file exists through its seam, and nothing else", () => {
  /** @type {string[]} */
  const asked = [];
  const problems = configSourceProblems("/checkout", { existsSync: (path) => { asked.push(path); return true; } });
  assert.deepEqual(asked, [`/checkout/${DEV_VARS}`]);
  assert.equal(problems.length, 1);
});
