// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:conflict-markers (cloister-991e65). Unit cases for the matcher, plus the
// rail run against the REAL tree, so it cannot pass vacuously.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withoutRepositoryVariables } from "../../cli/lib/git-env.mjs";
import { findMarkers, isBinary, scanTree, trackedFiles } from "../conflict-markers.mjs";

test("findMarkers flags each of the four marker shapes at line start", () => {
  const text = [
    "ok",
    "<<<<<<< HEAD",
    "ours",
    "||||||| parent of 1234abc (msg)",
    "base",
    "=======",
    "theirs",
    ">>>>>>> 5678def (msg)",
  ].join("\n");
  assert.deepEqual(findMarkers(text).map((h) => h.line), [2, 4, 6, 8]);
});

test("findMarkers ignores look-alikes: setext underlines, indented markers, mid-line text", () => {
  const text = [
    "Title",
    "=====",
    "Other",
    "========",
    "    <<<<<<< indented, shown in a doc",
    "prose with ======= in it",
    "<<<<<<<no-space",
  ].join("\n");
  assert.deepEqual(findMarkers(text), []);
});

test("findMarkers handles CRLF line endings", () => {
  assert.equal(findMarkers("a\r\n=======\r\nb").length, 1);
});

/** Lines of text, the first `first`, with a NUL at byte `nul`: the same place whatever the first line, given one as long. */
function bytesWithNul(first, nul) {
  const buf = Buffer.from(`${first}\n${"filler line of text\n".repeat(500)}`);
  buf[nul] = 0;
  return buf;
}

test("isBinary reads a file as git's merge does: binary when a NUL is in its first 8000 bytes", () => {
  assert.equal(isBinary(Buffer.from("text\n")), false);
  assert.equal(isBinary(Buffer.from([0x50, 0x00, 0x4b])), true);
  assert.equal(isBinary(bytesWithNul("x", 7999)), true);
  assert.equal(isBinary(bytesWithNul("x", 8000)), false);
});

test("a file git merges as text, its first NUL past 8000 bytes, is read for the markers git wrote into it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "conflict-markers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "merge.conflictStyle=merge", ...args], {
      cwd: root,
      env: withoutRepositoryVariables(),
      encoding: "utf8",
      timeout: 30_000,
    });
  const ok = (...args) => {
    const run = git(...args);
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.error?.message ?? run.stderr}`);
  };
  ok("init", "-q", "-b", "base");
  writeFileSync(join(root, "f"), bytesWithNul("line-a", 8100));
  ok("add", "f");
  ok("commit", "-q", "-m", "base");
  ok("checkout", "-q", "-b", "theirs");
  writeFileSync(join(root, "f"), bytesWithNul("line-c", 8100));
  ok("commit", "-q", "-am", "theirs");
  ok("checkout", "-q", "base");
  writeFileSync(join(root, "f"), bytesWithNul("line-b", 8100));
  ok("commit", "-q", "-am", "ours");
  // git merges the file as text and writes its markers: the merge stops on the
  // conflict, and adding the file as it stands is how the markers reach a commit.
  assert.equal(git("merge", "-q", "theirs").status, 1);
  ok("add", "f");
  assert.deepEqual(
    scanTree(root).map(({ file, text }) => [file, text]),
    [
      ["f", "<<<<<<< HEAD"],
      ["f", "======="],
      ["f", ">>>>>>> theirs"],
    ],
  );
});

test("the shipped tree has no conflict markers", () => {
  const files = trackedFiles();
  assert.ok(files.length > 100, `expected the real tracked tree, got ${files.length} files`);
  assert.ok(files.includes("CHANGELOG.md"), "CHANGELOG.md — where the markers shipped — is scanned");
  assert.deepEqual(scanTree(), []);
});
