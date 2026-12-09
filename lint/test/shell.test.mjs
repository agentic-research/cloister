// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:shell finds every tracked shell script by what it is, runs ShellCheck
// over each with nothing outside the script deciding what it reports, and
// passes the shipped tree (cloister-ca2582).
//
// Run with:
//   node --test lint/test/shell.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkShell, shebangProgram, shellScripts } from "../shell.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A git repository holding `files`, each tracked unless named in `untracked`. */
function repository(t, files, { untracked = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lint-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const tracked = Object.keys(files).filter((path) => !untracked.includes(path));
  if (tracked.length > 0) git("add", "--", ...tracked);
  return dir;
}

test("a shebang names the program it runs, through env too", () => {
  assert.equal(shebangProgram("#!/bin/sh"), "sh");
  assert.equal(shebangProgram("#!/usr/bin/env bash"), "bash");
  assert.equal(shebangProgram("#! /bin/bash -e"), "bash");
  assert.equal(shebangProgram("#!/usr/bin/env -S bash -eu"), "bash");
  assert.equal(shebangProgram("#!/usr/bin/env LC_ALL=C dash"), "dash");
  assert.equal(shebangProgram("#!/usr/bin/env node"), "node");
  assert.equal(shebangProgram("#!/usr/bin/env"), null);
  assert.equal(shebangProgram("# a comment"), null);
  assert.equal(shebangProgram(""), null);
});

test("a script is found by its name or its first line, and only a tracked file", (t) => {
  const dir = repository(
    t,
    {
      "a.sh": "echo a\n",
      "deep/b.bash": "echo b\n",
      "hook": "#!/bin/sh\necho hook\n",
      "tool": "#!/usr/bin/env -S bash -eu\necho tool\n",
      "node-tool": "#!/usr/bin/env node\nconsole.log(1);\n",
      "notes.txt": "a note\n#!/bin/sh on a later line is no shebang\n",
      "readme.md": "see #!/bin/sh\n",
      "scratch.sh": "echo untracked\n",
    },
    { untracked: ["scratch.sh"] },
  );
  symlinkSync("hook", join(dir, "hook-link"));
  execFileSync("git", ["add", "hook-link"], { cwd: dir });
  const { scripts, unchecked } = shellScripts(dir);
  assert.deepEqual(scripts.sort(), ["a.sh", "deep/b.bash", "hook", "tool"]);
  assert.deepEqual(unchecked, []);
});

test("a script in a shell ShellCheck does not read is refused, not passed unread", (t) => {
  const dir = repository(t, { "setup": "#!/usr/bin/env zsh\necho z\n", "ok.sh": "#!/bin/sh\necho ok\n" });
  const { scripts, unchecked } = shellScripts(dir);
  assert.deepEqual(scripts, ["ok.sh"]);
  assert.deepEqual(unchecked, [{ file: "setup", program: "zsh" }]);
  const result = checkShell(dir);
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /setup: its first line runs zsh, which ShellCheck does not read/);
});

test("a finding fails the rail, and no rc file or SHELLCHECK_OPTS hides it", (t) => {
  // SC2086: an unquoted expansion is split and globbed.
  const script = "#!/bin/sh\necho $1\n";
  const home = mkdtempSync(join(tmpdir(), "lint-shell-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, ".shellcheckrc"), "disable=SC2086\n");
  const dir = repository(t, { "run.sh": script, ".shellcheckrc": "disable=SC2086\n" });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, SHELLCHECK_OPTS: "--exclude=SC2086" };

  const result = checkShell(dir, { env });
  assert.equal(result.ok, false, "an unquoted $1 passed");
  assert.match(result.findings, /run\.sh:2:6: .*\[SC2086\]/);

  // ShellCheck itself, given the same environment, reads both and reports nothing.
  const bare = spawnSync("shellcheck", ["run.sh"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(bare.status, 0, "the rc files and SHELLCHECK_OPTS hide nothing, so this test cannot tell that the rail ignores them");
});

test("a directive with its reason keeps a finding that is meant", (t) => {
  const dir = repository(t, {
    "run.sh": "#!/bin/sh\n# shellcheck disable=SC2086 # the words are the arguments\necho $1\n",
  });
  assert.equal(checkShell(dir).ok, true);
});

test("with no ShellCheck the rail fails and says how to install it", (t) => {
  const dir = repository(t, { "ok.sh": "#!/bin/sh\necho ok\n" });
  const missing = join(dir, "no-such-shellcheck");
  const result = checkShell(dir, { shellcheck: missing });
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /is not on PATH\. Install ShellCheck/);
});

test("ShellCheck failing on its own is a failure of the rail", (t) => {
  const dir = repository(t, { "ok.sh": "#!/bin/sh\necho ok\n" });
  const broken = join(dir, "broken-shellcheck");
  writeFileSync(broken, "#!/bin/sh\necho 'cannot run' >&2\nexit 3\n");
  chmodSync(broken, 0o755);
  const result = checkShell(dir, { shellcheck: broken });
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /exited 3: cannot run/);
});

test("every shell script this repository tracks passes ShellCheck", () => {
  const result = checkShell(ROOT);
  assert.ok(result.scripts.length > 0, "the rail found no shell script, so it checked nothing");
  assert.ok(result.scripts.includes("dev/git-hooks/pre-push"), "a script found only by its first line was missed");
  assert.deepEqual(result.problems, []);
  assert.equal(result.findings, "", "ShellCheck reported findings; run `task lint:shell`");
  assert.equal(result.ok, true);
});
