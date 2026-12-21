// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pnpm this repository pins, as a program a test can run in a directory
// of its own.
//
// pnpm's release is written once, as `packageManager` in package.json
// (lint/test/pnpm-pin.test.mjs). Inside the repository any pnpm 10 or newer
// runs that release. Outside it, `pnpm` is the shell's own, so a test that
// runs pnpm on a project in a directory of its own ran whichever release the
// shell had: CI's is the pinned one, and a developer's is often a pnpm 10.
//
// So this asks pnpm inside the repository which program it is. pnpm hands a
// program it runs its own path in `npm_execpath`, as npm does, and that is
// how npm-run-all runs the package manager that runs it. The path is a
// program, or a script for this Node, and the release it reports is held to
// the pin.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * `{ file, args }`: run `file` with `args` and then pnpm's own arguments.
 * Throws when pnpm cannot be asked, or when the program reports a release
 * other than the one package.json pins.
 */
export function pinnedPnpm(repo = REPO) {
  const pin = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).packageManager;
  const asked = spawnSync("pnpm", ["exec", "node", "-p", "process.env.npm_execpath"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
  });
  if (asked.error !== undefined || asked.status !== 0) {
    throw new Error(`pnpm, run in ${repo}, did not say which program it is: ${asked.error?.message ?? `${asked.stdout}${asked.stderr}`}`);
  }
  const path = asked.stdout.trim().split("\n").at(-1);
  const pnpm = /\.[cm]?js$/.test(path) ? { file: process.execPath, args: [path] } : { file: path, args: [] };
  const version = spawnSync(pnpm.file, [...pnpm.args, "--version"], { encoding: "utf8", env: { ...process.env, CI: "true" } });
  const release = `pnpm@${version.stdout?.trim()}`;
  if (release !== pin) {
    throw new Error(`the pnpm that runs in ${repo} is ${path}, which reports ${release}, and package.json pins ${pin}`);
  }
  return pnpm;
}
