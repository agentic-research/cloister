#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:shell — every shell script this repository tracks passes ShellCheck
// (cloister-ca2582).
//
// Nothing read a shell script before it ran, not even `bash -n`. So an
// unquoted expansion, a variable no line sets, or `a && b || c` read as an
// if-then-else reached scripts the gate runs (`task smoke`, CI's kind job,
// the Go client's regeneration, the pre-push hook) with nothing to say so.
// ShellCheck is the analyser shell scripts have. This runs it, at its default
// severity, over every tracked file that is a shell script: one whose name
// ends `.sh` or `.bash`, or whose first line names a shell, directly or
// through env. A script is found by what it is, so a new one is checked with
// no list to add it to. A script in a shell ShellCheck does not read (zsh,
// fish, csh) is refused, rather than passed unread.
//
// A finding that is meant stays, with a directive on the line before it,
// `# shellcheck disable=SCnnnn`, and its reason beside it. ShellCheck runs
// with `--norc` and without SHELLCHECK_OPTS, so no file outside the script
// and no setting of the machine it runs on changes what it reports: a
// `.shellcheckrc`, in the tree or in a home directory, is not read.
//
// ShellCheck must be on PATH (`brew install shellcheck`, `apt-get install
// shellcheck`); CI installs it from the Ubuntu archive of the runner's
// release. A later ShellCheck reports what an earlier one does not (0.11.0
// added SC2329), so a tree an older one passes can fail in CI, whose report
// is the one a merge is held to. Exit 0 clean, 1 on a finding, a script no
// checker reads, or no ShellCheck.

import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { trackedFiles } from "./lib/tracked-files.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The shells ShellCheck reads, by the name a shebang gives them. */
const CHECKED = new Set(["sh", "bash", "dash", "ksh"]);
/** Shells a shebang may name that ShellCheck does not read. */
const UNCHECKED = new Set(["zsh", "fish", "csh", "tcsh"]);

/** The first line of a file, read without reading the rest. */
function firstLine(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(256);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const end = text.indexOf("\n");
    return end === -1 ? text : text.slice(0, end);
  } finally {
    closeSync(fd);
  }
}

/**
 * The program a shebang line runs, or null for a line that is not one. Through
 * env, it is the first word that is neither an option nor an assignment, so
 * `#!/usr/bin/env -S bash -eu` runs bash.
 */
export function shebangProgram(line) {
  if (!line.startsWith("#!")) return null;
  const words = line.slice(2).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const program = basename(words[0]);
  if (program !== "env") return program;
  const named = words.slice(1).find((word) => !word.startsWith("-") && !word.includes("="));
  return named ? basename(named) : null;
}

/**
 * Every tracked shell script under `root`, and every tracked script in a
 * shell ShellCheck does not read. A link is left to its target, which is
 * checked where it is tracked.
 */
export function shellScripts(root = ROOT) {
  const scripts = [];
  const unchecked = [];
  for (const file of trackedFiles(root)) {
    const path = join(root, file);
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      // A tracked file deleted in the working tree is no script to read.
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isFile()) continue;
    const program = shebangProgram(firstLine(path));
    if (program !== null && UNCHECKED.has(program)) unchecked.push({ file, program });
    else if (/\.(sh|bash)$/.test(file) || (program !== null && CHECKED.has(program))) scripts.push(file);
  }
  return { scripts, unchecked };
}

/** The environment ShellCheck runs in: SHELLCHECK_OPTS adds options, so it is dropped. */
function checkerEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== "SHELLCHECK_OPTS"));
}

/**
 * Run the rail over `root`: what it reports, and whether the tree passes.
 * `shellcheck` names the program to run, for a test that has none.
 */
export function checkShell(root = ROOT, { shellcheck = "shellcheck", env = process.env } = {}) {
  const { scripts, unchecked } = shellScripts(root);
  const problems = unchecked.map(({ file, program }) => `${file}: its first line runs ${program}, which ShellCheck does not read; write it for sh or bash`);
  if (scripts.length === 0) return { ok: problems.length === 0, scripts, problems, findings: "" };
  const run = spawnSync(shellcheck, ["--norc", "--severity=style", "--format=gcc", "--", ...scripts], {
    cwd: root,
    encoding: "utf8",
    env: checkerEnv(env),
    maxBuffer: 1 << 26,
  });
  if (run.error) {
    if (run.error.code !== "ENOENT") throw run.error;
    problems.push(`${shellcheck} is not on PATH. Install ShellCheck: \`brew install shellcheck\`, or \`apt-get install shellcheck\``);
    return { ok: false, scripts, problems, findings: "" };
  }
  // ShellCheck exits 1 when it reports a finding, and otherwise only for a
  // failure of its own, which is reported as one.
  if (run.status !== 0 && run.status !== 1) problems.push(`${shellcheck} exited ${run.status}: ${run.stderr.trim()}`);
  const findings = run.stdout.trim();
  return { ok: problems.length === 0 && run.status === 0, scripts, problems, findings };
}

if (startedAsScript(import.meta)) {
  const { ok, scripts, problems, findings } = checkShell();
  if (!ok) {
    console.error(`lint-shell: ${scripts.length} tracked shell script(s), not all clean:`);
    for (const problem of problems) console.error(`  ${problem}`);
    if (findings) console.error(findings);
    console.error("Fix each finding. One that is meant keeps a `# shellcheck disable=SCnnnn` directive on the line before it, with its reason.");
    process.exit(1);
  }
  console.log(`lint-shell: ${scripts.length} tracked shell script(s) pass ShellCheck ✓`);
}
