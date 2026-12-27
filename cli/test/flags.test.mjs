// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A command's flags are parsed from its declaration in cli/surface.mjs
// (cli/lib/flags.mjs, ADR-0077 Part 3 as amended), the same entry its help is
// rendered from. So what help lists and what the parser accepts cannot
// disagree; these check the parser's side of that, and that every declared
// command is parsed from its declaration.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DECLARED_PARSE } from "../commands/cluster.mjs";
import { FlagsError, argumentKey, flagKey, parseFlags, strictRefusal } from "../lib/flags.mjs";
import { COMMANDS, renderCommandHelp } from "../surface.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("an absent flag takes its declared default, and a given one its value", () => {
  assert.deepEqual(parseFlags("cluster graph", []), { env: "local", dir: ".", json: false });
  assert.deepEqual(parseFlags("cluster graph", ["--env", "prod", "--json"]), { env: "prod", dir: ".", json: true });
  assert.equal(parseFlags("cluster graph", ["--env=prod"]).env, "prod");
});

test("only declared flags are accepted, and each mistake is named", () => {
  for (const [argv, message] of [
    [["--destroy"], /unknown option "--destroy" for `cloister cluster graph`/],
    [["stray"], /unexpected argument "stray"/],
    [["--env"], /--env requires a value/],
    [["--env", "--json"], /--env requires a value \(for one that starts with "-", write --env=<value>\)/],
    [["--json=1"], /--json is a switch and takes no value/],
    [["--dir", "a", "--dir", "b"], /--dir is given more than once/],
  ]) {
    assert.throws(() => parseFlags("cluster graph", argv), (e) => e instanceof FlagsError && message.test(e.message), JSON.stringify(argv));
  }
});

// A refusal was read from the message Node's strict mode throws, which is no
// API: the stray argument or flag was what the message quoted, up to the first
// quote, so one that held a quote was named cut short.
test("a refusal names the argument or flag as given, whatever it holds", () => {
  for (const [argv, message] of [
    [["it's"], 'unexpected argument "it\'s" for `cloister cluster graph`'],
    [["--it's"], 'unknown option "--it\'s" for `cloister cluster graph`'],
    [["--env", "a", "--it's=x"], 'unknown option "--it\'s" for `cloister cluster graph`'],
  ]) {
    assert.throws(() => parseFlags("cluster graph", argv), (e) => e instanceof FlagsError && e.message === message, JSON.stringify(argv));
  }
});

test("a refusal carries its flag: a declared one by its --long name, however given, and another as given", () => {
  for (const [command, argv, flag] of [
    ["cluster graph", ["--it's"], "--it's"],
    ["artifacts pull", ["-x"], "-x"],
    ["init", ["-r"], "--recipe"],
    ["init", ["-r", "-o"], "--recipe"],
    ["cluster graph", ["--json=1"], "--json"],
    ["cluster graph", ["--env", "--json"], "--env"],
    ["cluster graph", ["stray"], undefined],
  ]) {
    assert.throws(() => parseFlags(command, argv), (e) => e instanceof FlagsError && e.flag === flag, JSON.stringify({ command, argv }));
  }
});

test("each refusal is the one Node's strict mode makes, read from the tokens", () => {
  const CODE = {
    unknown: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
    positional: "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL",
    missing: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
    switch: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
    ambiguous: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE",
  };
  const options = {
    env: { type: "string", multiple: false },
    recipe: { type: "string", multiple: false, short: "r" },
    provides: { type: "string", multiple: true },
    json: { type: "boolean", multiple: false },
    yes: { type: "boolean", multiple: false, short: "y" },
  };
  const cases = [
    [], ["--env", "x"], ["--env=x"], ["--env=-x"], ["--env="], ["--env", "-"], ["--env", "--"], ["--env", "-1"],
    ["--env"], ["--env", "--json"], ["--env", "-y"], ["-r"], ["-rx"], ["-r", "x"], ["-r", "-x"], ["-r=x"],
    ["--json"], ["--json=1"], ["--json="], ["-y"], ["-yr"], ["-yrx"], ["-yx"], ["-x"], ["-xy"],
    ["--bogus"], ["--bogus", "z"], ["--bogus=z"], ["--it's"], ["it's"], ["a"], ["a", "--json"], ["--json", "a"],
    ["--", "a"], ["--", "--json"], ["-"], ["--provides", "a", "--provides", "-b"], ["--provides=-b"],
    ["--env", "x", "--bogus", "--json=1"], ["--json=1", "--bogus"], ["a", "--bogus"], ["--bogus", "a"],
  ];
  for (const allowPositionals of [false, true]) {
    for (const argv of cases) {
      const said = JSON.stringify({ argv, allowPositionals });
      let strict;
      let code;
      try {
        strict = parseArgs({ args: argv, options, strict: true, allowPositionals, tokens: true });
      } catch (error) {
        code = error.code;
      }
      const lenient = parseArgs({ args: argv, options, strict: false, allowPositionals: true, tokens: true });
      const refused = strictRefusal(lenient.tokens, options, { allowPositionals });
      assert.equal(refused === undefined ? undefined : CODE[refused.kind], code, said);
      // What is not refused is read as strict mode reads it.
      if (strict !== undefined) {
        assert.deepEqual({ ...lenient.values }, { ...strict.values }, said);
        assert.deepEqual(lenient.positionals, strict.positionals, said);
      }
    }
  }
});

test("a required flag must be given", () => {
  const run = COMMANDS.find((c) => c.name === "run");
  assert.ok(run.flags.some((f) => f.flag === "--repo" && f.required), "run declares --repo required");
  assert.throws(() => parseFlags("run", []), (e) => e instanceof FlagsError && /--repo is required/.test(e.message));
});

test("a command that is not declared is a programming error, not a usage one", () => {
  assert.throws(() => parseFlags("cluster nope", []), (e) => !(e instanceof FlagsError) && /no command "cluster nope" is declared/.test(e.message));
});

test("help shows a declared default from the declaration", () => {
  assert.match(renderCommandHelp("cluster graph"), /--env <name> +environment whose connection targets and placements are read \(default: local\)/);
  const graph = COMMANDS.find((c) => c.name === "cluster graph");
  // A default is stated once: in its `default`, not also in its summary.
  for (const f of graph.flags) assert.doesNotMatch(f.summary, /default:/, f.flag);
});

test("every declared command is dispatched, and held by the CLI to its declaration", () => {
  // Run through the real entry point, so this holds what a user types, not
  // what a unit test calls: a command that reached no handler would be
  // refused as an unknown command, and one parsed by hand would not answer
  // in the declaration's words. A command added to cli/surface.mjs is held
  // here the day it is declared, so none is parsed by hand again.
  assert.ok(COMMANDS.length >= 30, "every command is held, the eleven runtime commands among them");
  for (const c of COMMANDS) {
    const r = spawnSync(process.execPath, [resolve(ROOT, "bin/cloister.mjs"), ...c.name.split(" "), "--no-such-flag"], { cwd: resolve(ROOT, "test/e2e/lowered-kind"), encoding: "utf8" });
    assert.equal(r.status, 2, `${c.name}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`unknown option "--no-such-flag" for \`cloister ${c.name}\``), c.name);
  }
});

test("each cluster subcommand cluster parses is declared", () => {
  const declared = new Set(COMMANDS.map((c) => c.name));
  assert.ok(DECLARED_PARSE.length >= 1);
  for (const sub of DECLARED_PARSE) {
    assert.ok(declared.has(`cluster ${sub}`), `cluster ${sub} is parsed from a declaration it does not have`);
  }
});

test("declared arguments are the positionals, in order; only the last repeats", () => {
  assert.deepEqual(parseFlags("add", ["github://o/r@main"]), { ref: "github://o/r@main", dir: ".", name: undefined, version: undefined, provides: [], requires: [] });
  assert.deepEqual(parseFlags("artifacts pull", []).input, []);
  assert.deepEqual(parseFlags("artifacts pull", ["a", "--print", "b"]).input, ["a", "b"]);
  for (const [name, argv, message] of [
    ["add", [], /<ref> is required/],
    ["add", ["a", "b"], /unexpected argument "b" for `cloister add`/],
    // `--` ends the options only where it is declared; elsewhere it would
    // turn what follows into an argument without saying so.
    ["add", ["--", "github://o/r@main"], /unexpected argument "--" for `cloister add`/],
  ]) {
    assert.throws(() => parseFlags(name, argv), (e) => e instanceof FlagsError && message.test(e.message), JSON.stringify(argv));
  }
});

test("a declared short alias means its flag, and a repeatable flag collects every value", () => {
  assert.equal(parseFlags("artifacts pull", ["-y"]).yes, true);
  assert.throws(() => parseFlags("artifacts pull", ["-y", "--yes"]), /--yes is given more than once/);
  assert.throws(() => parseFlags("artifacts pull", ["-x"]), /unknown option "-x" for `cloister artifacts pull`/);
  assert.deepEqual(parseFlags("add", ["r", "--provides", "a/b/v1", "--provides", "c/d/v1"]).provides, ["a/b/v1", "c/d/v1"]);
});

test("help shows declared arguments, short aliases, repeatable flags and examples from the declaration", () => {
  const add = renderCommandHelp("add");
  assert.match(add, /Arguments:\n {2}<ref> +the input's server\.json: file:\/\/<abs-path>, https:\/\/<url> or github:\/\/owner\/repo\[\/path\]@<ref> .* \(required\)/);
  assert.match(add, /--provides <cap> +a capability this input provides, .* \(repeatable\)/);
  assert.match(add, /Examples:\n {2}cloister add github:\/\/agentic-research\/rosary@main/);
  const pull = renderCommandHelp("artifacts pull");
  assert.match(pull, / {2}<input>\.\.\. +an input whose images to pull/);
  assert.match(pull, / {2}-y, --yes +approve the plan shown/);
});

test("an argument's key is its name in camelCase, without the angle brackets", () => {
  assert.equal(argumentKey("<run-id>"), "runId");
  assert.equal(argumentKey("<ref>"), "ref");
});

test("a flag's key is its name in camelCase", () => {
  assert.equal(flagKey("--min-strength"), "minStrength");
  assert.equal(flagKey("--json"), "json");
});

test("a declared `--` passes what follows through, unparsed", () => {
  const run = COMMANDS.find((c) => c.name === "run");
  assert.ok(run.flags.some((f) => f.flag === "--"), "run declares --");
  const out = parseFlags("run", ["--repo", ".", "--", "some-tool", "--its-own-flag", "x"]);
  assert.deepEqual(out.repo, ["."]);
  assert.deepEqual(out.passthrough, ["some-tool", "--its-own-flag", "x"]);
  // Without a declared `--`, a stray `--` and what follows are refused as for any argument.
  assert.throws(() => parseFlags("cluster graph", ["--", "x"]), FlagsError);
});
