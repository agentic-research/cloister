// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/doc-invocations.mjs holds every `cloister …` and `task …` line in the
// docs to the CLI's declaration and to Task's own task list. The first test is
// the property on the shipped tree, with a floor so it cannot pass by finding
// nothing; the rest pin what each part of the reading does.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cloisterArgs,
  cloisterProblem,
  gatedDocs,
  invocationProblems,
  problems,
  scaffoldCloisterProblem,
  scaffoldDocs,
  scaffoldTaskNames,
  shellFences,
  simpleCommands,
  taskNames,
  taskProblem,
} from "../doc-invocations.mjs";
import { listRecipes } from "../../cli/commands/init.mjs";
import { COMMANDS } from "../../cli/surface.mjs";

test("every documented invocation in the shipped docs holds, and there are many", () => {
  const { found, checked } = problems();
  assert.deepEqual(found.map((p) => `${p.file}:${p.line}: ${p.problem}`), []);
  assert.ok(checked >= 100, `only ${checked} invocations were read; the gate is reading less than the docs hold`);
});

test("a shell fence is read as commands: continuations joined, console prompts stripped, output skipped", () => {
  const md = [
    "text",
    "```sh",
    "cloister inspect --terraform plan.json \\",
    "  --env prod",
    "```",
    "```console",
    "$ cloister cluster graph --env prod",
    "2 edges for env \"prod\"",
    "```",
    "```yaml",
    "cloister: not a command",
    "```",
  ].join("\n");
  assert.deepEqual(shellFences(md).map((c) => [c.line, c.text]), [
    [3, "cloister inspect --terraform plan.json    --env prod"],
    [7, "cloister cluster graph --env prod"],
  ]);
});

test("a shell line is split by a shell tokenizer, not on spaces", () => {
  assert.deepEqual(simpleCommands('FOO=1 cloister cluster graph --env "my env" > out.txt && task bundle # note'), [
    ["cloister", "cluster", "graph", "--env", "my env"],
    ["task", "bundle"],
  ]);
  // `2>&1`: the 2 is a file descriptor, not an argument.
  assert.deepEqual(simpleCommands("task helper:start > /tmp/x.log 2>&1 &"), [["task", "helper:start"]]);
  assert.deepEqual(simpleCommands("cat a | grep b; echo $HOME"), [["cat", "a"], ["grep", "b"], ["echo", "$HOME"]]);
});

test("cloister is found however a document runs it", () => {
  assert.deepEqual(cloisterArgs(["cloister", "inspect"]), ["inspect"]);
  assert.deepEqual(cloisterArgs(["node", "cloister.mjs", "inspect"]), ["inspect"]);
  assert.deepEqual(cloisterArgs(["node", "dist/cloister.mjs", "--help"]), ["--help"]);
  assert.deepEqual(cloisterArgs(["npx", "cloister", "run"]), ["run"]);
  assert.deepEqual(cloisterArgs(["pnpm", "exec", "cloister", "run"]), ["run"]);
  assert.equal(cloisterArgs(["node", "gen/bundle.mjs"]), null);
  assert.equal(cloisterArgs(["echo", "cloister"]), null);
});

test("a cloister invocation is held to the declared commands and flags", () => {
  assert.equal(cloisterProblem(["cluster", "graph", "--env", "prod", "--json"]), null);
  assert.equal(cloisterProblem(["cluster", "graph", "--env=prod"]), null);
  assert.equal(cloisterProblem([]), null);
  assert.equal(cloisterProblem(["--help"]), null);
  assert.equal(cloisterProblem(["cluster", "--help"]), null, "a group asked for help");
  assert.match(cloisterProblem(["clster", "graph"]), /`cloister clster graph` is not a declared command/);
  assert.match(cloisterProblem(["cluster"]), /`cloister cluster` is not a declared command/, "a group alone runs nothing");
  assert.match(cloisterProblem(["cluster", "graph", "--destroy"]), /`cloister cluster graph` declares no flag --destroy/);
  // A flag's value is not read as a flag, and what follows `--` is not cloister's.
  assert.equal(cloisterProblem(["cluster", "graph", "--env", "--json"]), null);
  const run = COMMANDS.find((c) => c.name === "run");
  assert.ok(run.flags, "run declares its flags");
  assert.equal(cloisterProblem(["run", "--repo", ".", "--", "some-tool", "--its-own-flag"]), null);
});

test("a <placeholder> is a word, not two redirections", () => {
  assert.deepEqual(simpleCommands("cloister add <ref>   # add a tool"), [["cloister", "add", "<ref>"]]);
  assert.deepEqual(simpleCommands("cloister runtime import --image <sha256:…> --dir <cluster>"), [
    ["cloister", "runtime", "import", "--image", "<sha256:…>", "--dir", "<cluster>"],
  ]);
  // A real redirection stays one.
  assert.deepEqual(simpleCommands("cat < in > out"), [["cat"]]);
});

test("a declared short alias is checked like its flag", () => {
  assert.equal(cloisterProblem(["artifacts", "pull", "-y"]), null);
  assert.match(cloisterProblem(["artifacts", "pull", "-z"]), /does not parse: unknown option "-z" for `cloister artifacts pull`/);
  assert.equal(cloisterProblem(["artifacts", "pull", "-h"]), null, "-h asks for help");
});

test("a command that declares its arguments is parsed by its own parser", () => {
  assert.equal(cloisterProblem(["add", "<ref>", "--name", "x", "--provides", "cloister/skill/v1"]), null);
  assert.equal(cloisterProblem(["add", "github://o/r@main", "--color", "never"]), null, "a global option is the CLI's");
  assert.match(cloisterProblem(["add"]), /`cloister add ` does not parse: <ref> is required/);
  assert.match(cloisterProblem(["add", "a", "b"]), /does not parse: unexpected argument "b" for `cloister add`/);
  assert.equal(cloisterProblem(["add", "--help"]), null, "help answers whatever else is given");
});

test("a task invocation names tasks Task knows, including a scaffold's", () => {
  const names = taskNames();
  assert.ok(names.has("lint") && names.has("bundle"), "the repository's tasks");
  assert.ok(names.has("up") && names.has("down"), "the tasks cloister init gives a scaffold");
  assert.equal(taskProblem(["lint"], names), null);
  assert.equal(taskProblem(["test", "--", "-run", "X"], names), null);
  assert.equal(taskProblem(["init", "--", "--recipe", "x"], names), null);
  assert.match(taskProblem(["plan:bundle"], names), /`task plan:bundle` is not a task/);
});

test("the documents cloister init copies into a scaffold are every recipe's README, and the gate reads each", () => {
  const docs = scaffoldDocs();
  assert.deepEqual(docs, listRecipes("recipes").map((r) => `recipes/${r}/README.md`));
  assert.ok(docs.length >= 4, `only ${docs.length} scaffold documents`);
  const gated = new Set(gatedDocs());
  assert.deepEqual(docs.filter((f) => !gated.has(f)), [], "a scaffold document the gate does not read");
});

test("a document read in a scaffold names the scaffold's tasks, and no command that works on a checkout", () => {
  const scaffold = scaffoldTaskNames();
  assert.ok(scaffold.has("up") && scaffold.has("down") && scaffold.has("pull"), "the tasks cloister init gives a scaffold");
  assert.ok(!scaffold.has("lint") && !scaffold.has("dev"), "the repository's tasks are not a scaffold's");
  const md = [
    "```sh",
    "cd <out>",
    "task up",
    "task down -- --destroy",
    "cloister cluster up --dir .",
    "cloister cluster generate",
    "task dev",
    "task cluster:up",
    "cloister dev bootstrap",
    "cloister --color never dev serve --dir .",
    "```",
  ].join("\n");
  const inScaffold = invocationProblems(md, { names: scaffold, scaffold: true });
  assert.deepEqual(inScaffold.found.map((p) => [p.line, p.problem]), [
    [7, "`task dev` is not a task a scaffold has: `cloister init` copies this file into a cluster directory, beside recipes/_shared/Taskfile.yml"],
    [8, "`task cluster:up` is not a task a scaffold has: `cloister init` copies this file into a cluster directory, beside recipes/_shared/Taskfile.yml"],
    [9, "`cloister dev bootstrap` works on a Cloister checkout, and `cloister init` copies this file into a cluster directory"],
    [10, "`cloister dev serve` works on a Cloister checkout, and `cloister init` copies this file into a cluster directory"],
  ]);
  assert.equal(inScaffold.checked, 8);
  // The same lines in a document read in the checkout hold: the repository
  // has those tasks, and a checkout is where `cloister dev` works.
  assert.deepEqual(invocationProblems(md, { names: taskNames(), scaffold: false }).found, []);
  assert.equal(scaffoldCloisterProblem(["cluster", "up", "--dir", "."]), null);
});

test("every declared flag is a bare --name, with its placeholder in `value`", () => {
  // `{ flag: "--layout <dir>" }` was how runtime import declared its flags,
  // which no parser or gate can match against `--layout`. `--` alone is the
  // declared end of options: what follows is passed through (`cloister run`).
  for (const c of COMMANDS) {
    for (const f of c.flags ?? []) {
      if (f.flag === "--") continue;
      assert.match(f.flag, /^--[a-z0-9][a-z0-9-]*$/, `${c.name}: ${JSON.stringify(f.flag)}`);
    }
  }
});
