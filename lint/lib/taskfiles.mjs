// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The root Taskfile and every Taskfile it includes, read by the yaml parser.
//
// lint/, gen/ and dev/ own their tasks and are included with `flatten: true`,
// so a task keeps its name wherever it is defined. A rail that asks "which
// tasks exist" or "which command runs this file" has to read all of them: one
// that read only the root would pass on the tasks that moved out, having
// stopped looking at them. `taskGraph` reads every include, namespaced ones
// too, and is how a rail or test reads a task: a text match on Taskfile lines
// saw only the flat files, and read include names as tasks.
//
// The list is read from the root's `includes:`, not restated here, so a new
// include is covered the day it is added.

import { readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { parse } from "yaml";

/** Paths, relative to `root`, of the root Taskfile and its flat includes. */
export function flatTaskfiles(root) {
  const includes = parse(readFileSync(resolve(root, "Taskfile.yml"), "utf8")).includes ?? {};
  const flat = Object.values(includes)
    .filter((entry) => entry && typeof entry === "object" && entry.flatten === true)
    .map((entry) => entry.taskfile.replace(/^\.\//, ""));
  return ["Taskfile.yml", ...flat];
}

/**
 * Every task the root Taskfile runs, by the name `task` runs it by: a flat
 * include's under its own name, a namespaced include's as `<namespace>:<name>`.
 * Each holds the directory its commands run in (`dir`), as a path from the
 * root; the tasks it depends on and the tasks its commands call, by those
 * names; how often one run of `task` runs it (`run`: `always`, Task's
 * default, `once` or `when_changed`); its commands' text and its `status`
 * commands' text; and each entry of its `sources` and `generates`, a glob as a
 * path from the root and any other entry (`exclude:`) as its JSON, so a list of
 * either kind is read as a list.
 * A reference in an included Taskfile names a task in its own namespace, or,
 * after a leading `:`, one of the root's.
 */
export function taskGraph(root) {
  const includes = parse(readFileSync(resolve(root, "Taskfile.yml"), "utf8")).includes ?? {};
  const files = [{ path: "Taskfile.yml", namespace: "", dir: "" }];
  for (const [name, entry] of Object.entries(includes)) {
    const spec = typeof entry === "string" ? { taskfile: entry } : entry;
    files.push({
      path: normalize(spec.taskfile),
      namespace: spec.flatten === true ? "" : `${name}:`,
      dir: spec.dir === undefined ? "" : normalize(spec.dir),
    });
  }
  const tasks = new Map();
  for (const file of files) {
    const doc = parse(readFileSync(resolve(root, file.path), "utf8"));
    if (file.path !== "Taskfile.yml" && doc.includes) {
      throw new Error(`taskGraph: ${file.path} includes Taskfiles of its own, which this reader does not follow`);
    }
    const named = (ref) => (ref.startsWith(":") ? ref.slice(1) : `${file.namespace}${ref}`);
    const refs = (list) => list.map((d) => (typeof d === "string" ? d : d?.task)).filter((d) => typeof d === "string").map(named);
    for (const [name, body] of Object.entries(doc.tasks ?? {})) {
      const task = typeof body === "string" ? { cmds: [body] } : Array.isArray(body) ? { cmds: body } : (body ?? {});
      const cmds = task.cmds ?? [];
      const at = (p) => normalize(join(file.dir, task.dir ?? "", p));
      const paths = (list) => (list ?? []).map((p) => (typeof p === "string" ? at(p) : JSON.stringify(p)));
      tasks.set(`${file.namespace}${name}`, {
        dir: at(""),
        deps: refs(task.deps ?? []),
        calls: refs(cmds.filter((c) => c && typeof c === "object" && typeof c.task === "string")),
        run: task.run ?? "always",
        cmds: cmds.map((c) => (typeof c === "string" ? c : c?.cmd)).filter((c) => typeof c === "string"),
        status: (task.status ?? []).filter((c) => typeof c === "string"),
        sources: paths(task.sources),
        generates: paths(task.generates),
      });
    }
  }
  return tasks;
}

/** The tasks `name` runs: itself, and every task it depends on or calls, transitively. */
export function tasksRun(graph, name, seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  const task = graph.get(name);
  for (const next of [...(task?.deps ?? []), ...(task?.calls ?? [])]) tasksRun(graph, next, seen);
  return seen;
}
