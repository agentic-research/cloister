// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The tasks Task itself lists, by name and alias.
//
// A rail that asks whether `task <name>` runs a task asks Task, and does not
// re-read the Taskfiles: Task decides what an include's tasks are called,
// which includes are flattened, and which tasks are internal and cannot be run
// by name.

import { execFileSync } from "node:child_process";

/**
 * Every task name and alias Task lists in `cwd`, run with `args`. `--no-status`
 * leaves out whether each task is up to date, which no rail has use for and
 * which Task works out by hashing every task's sources.
 */
export function listedTasks(cwd, args = []) {
  const listing = JSON.parse(execFileSync("task", ["--list-all", "--json", "--no-status", ...args], { cwd, encoding: "utf8" }));
  return new Set(listing.tasks.flatMap((t) => [t.name, ...(t.aliases ?? [])]));
}
