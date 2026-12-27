// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task rs:audit` (ADR-0019, "Implementation pins"), run as it is with
// stand-ins for cargo and its two tools, which say where they were asked.
//
// cargo audit reads its exceptions from the directory it runs in
// (`.cargo/audit.toml`). So each committed Cargo.lock is audited from its own,
// and rs/'s exceptions, which are for what ley-line-open's key helper brings,
// are read for no other lock. The harness sandbox's once held the same zbus and
// read under them.
//
// Run with:
//   node --test lint/test/rust-audit.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { namedExits } from "../lib/citations.mjs";
import { trackedFiles } from "../lib/tracked-files.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const named = (name) => trackedFiles(REPO).filter((file) => basename(file) === name);

/** The directory of each committed Cargo.lock, the workspace's first. */
const LOCKED = named("Cargo.lock").map((file) => dirname(file)).sort((a, b) => Number(b === "rs") - Number(a === "rs"));

/**
 * Runs `task rs:audit` with a cargo that fails in the directory `refused`, and
 * gives the task's exit status and each thing cargo was asked, with where.
 */
function audited(t, refused = null) {
  const dir = mkdtempSync(join(tmpdir(), "rust-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = join(dir, "asked");
  writeFileSync(asked, "");
  writeFileSync(join(dir, "cargo"), '#!/bin/sh\nprintf "%s\\t%s\\n" "$PWD" "$*" >> "$ASKED"\ntest "$PWD" != "$REFUSED"\n', { mode: 0o755 });
  for (const tool of ["cargo-audit", "cargo-deny"]) writeFileSync(join(dir, tool), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const run = spawnSync("task", ["rs:audit"], {
    cwd: REPO, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, ASKED: asked, REFUSED: refused === null ? "" : join(REPO, refused) },
  });
  const said = readFileSync(asked, "utf8").split("\n").filter((line) => line !== "");
  return { status: run.status, asked: said.map((line) => line.split("\t")), stderr: run.stderr };
}

test("task rs:audit audits each committed Cargo.lock from its own directory", (t) => {
  assert.equal(LOCKED[0], "rs");
  assert.ok(LOCKED.length > 1);
  const { status, asked, stderr } = audited(t);
  assert.equal(status, 0, stderr);
  assert.deepEqual(asked, [
    ...LOCKED.map((dir) => [join(REPO, dir), "audit --deny warnings"]),
    [join(REPO, "rs"), "deny check"],
  ]);
});

test("a lock the audit refuses fails the task, whichever it is", (t) => {
  for (const dir of LOCKED) {
    const { status, asked } = audited(t, dir);
    assert.notEqual(status, 0, dir);
    assert.deepEqual(asked.at(-1), [join(REPO, dir), "audit --deny warnings"], `${dir}: nothing runs after it`);
  }
});

test("only rs/ has exceptions, and each vulnerability among them names the work that ends it", () => {
  assert.deepEqual([...named("audit.toml"), ...named("deny.toml")], ["rs/.cargo/audit.toml", "rs/deny.toml"]);
  const read = (file) => parseToml(readFileSync(join(REPO, file), "utf8")).advisories;
  const deny = read("rs/deny.toml");
  assert.equal(deny["unused-ignored-advisory"], "deny", "cargo deny refuses an exception nothing needs");
  for (const { id, reason = "" } of deny.ignore) {
    assert.ok(namedExits(reason).length > 0, `${id}: its reason names no exit`);
    assert.ok(read("rs/.cargo/audit.toml").ignore.includes(id), `${id}: rs/.cargo/audit.toml writes it too, with its rationale`);
  }
});
