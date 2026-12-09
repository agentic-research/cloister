#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint/doc-invocations.mjs — every `cloister …` and `task …` line the docs
// tell someone to run names a command, flags and tasks that exist.
//
// Why: a recipe's README told users to run `task init -- --recipe
// multi-tenant-smoke` and the CLI answered `unknown recipe` (cloister-449f82);
// docs/reference/cli.md is generated from cli/surface.mjs, but the other
// documents that quote the CLI are prose, and nothing read them back. This is
// mache's doc-vs-CLI gate (cmd/docs_cli_surface_test.go) for cloister.
//
// What it reads: shell fences (```sh, ```bash, ```shell, ```console) in every
// tracked markdown file except ADRs, which are a dated record and may quote a
// surface that has since changed, and the CHANGELOG, for the same reason.
// Lines are tokenized by a shell tokenizer (shell-quote), not split on spaces,
// so quoting, `&&`, pipes, redirections and comments do not masquerade as
// arguments.
//
// What it proves, for each invocation it finds:
//
//   cloister … / node …/cloister.mjs …   the command is declared in
//       cli/surface.mjs (the declaration help, the reference docs and the
//       parsers read), or is a group of declared commands asked for help; and,
//       where the command declares its flags, every `--flag` and `-x` alias is
//       one of them, or a global option, or --help. Where it also declares its
//       arguments, the invocation is parsed by the command's own declared
//       parser (cli/lib/flags.mjs), so its positionals are checked too.
//   task …                                every task named exists, as Task
//       itself reports (`task --list-all --json`): the Taskfiles are not
//       re-parsed here.
//
// A file `cloister init` copies into a scaffold (each recipe's README) is
// read where it ends up: in a cluster directory, beside the scaffold's
// Taskfile (recipes/_shared/Taskfile.yml). There a `task …` line names a task
// of that Taskfile alone, and a `cloister …` line names no command declared
// to work on a Cloister checkout (`worksIn: "checkout"`). Every other document
// may name the repository's tasks or a scaffold's, since the docs tell a user
// to run both.
//
// What it does not prove: that a documented command succeeds, or, for a
// command that does not declare its arguments yet, that its positionals are
// right. A command whose entry declares no flags has its words checked and its
// flags not; the report counts them, so that number can be watched going down.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseShell } from "shell-quote";

import { RECIPE_FILES, SHARED_FILES, listRecipes } from "../cli/commands/init.mjs";
import { FlagsError, parseFlags } from "../cli/lib/flags.mjs";
import { COMMANDS, GLOBAL_OPTIONS, commandFor } from "../cli/surface.mjs";
import { isDatedRecord } from "./lib/dated-records.mjs";
import { listedTasks } from "./lib/task-list.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHELL_FENCES = new Set(["sh", "bash", "shell", "console"]);

/** The directory whose files `cloister init` copies into every scaffold. */
const SHARED = "recipes/_shared";

/** The markdown files whose invocations are held to the CLI. */
export function gatedDocs(root = ROOT) {
  return execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    // A dated record (an ADR, the CHANGELOG, a plan) may quote a surface that
    // has since changed.
    .filter((f) => !isDatedRecord(f));
}

/**
 * The shell fences of one markdown text, as `{ line, text, lang }` with
 * `line` the 1-based line of the fence's first content line. Backslash
 * continuations are joined, as the shell joins them, so one command is one
 * entry.
 */
export function shellFences(markdown) {
  const out = [];
  let open = null;
  markdown.split("\n").forEach((l, i) => {
    const fence = /^\s*```\s*([A-Za-z]*)\s*$/.exec(l);
    if (!open && fence && SHELL_FENCES.has(fence[1].toLowerCase())) open = { line: i + 2, lines: [], lang: fence[1].toLowerCase() };
    else if (open && /^\s*```\s*$/.test(l)) { out.push(open); open = null; }
    else if (open) open.lines.push(l);
  });
  const commands = [];
  for (const block of out) {
    let start = null;
    let joined = "";
    block.lines.forEach((raw, k) => {
      // A console fence shows a prompt; what follows `$ ` is the command, and
      // a line without one is output.
      let line = raw;
      if (block.lang === "console") {
        if (start === null && !/^\s*\$ /.test(line)) return;
        if (start === null) line = line.replace(/^\s*\$ /, "");
      }
      if (start === null) start = block.line + k;
      if (/\\\s*$/.test(line)) { joined += `${line.replace(/\\\s*$/, "")} `; return; }
      joined += line;
      commands.push({ line: start, text: joined });
      start = null;
      joined = "";
    });
    if (start !== null) commands.push({ line: start, text: joined });
  }
  return commands;
}

// A placeholder the docs write for an argument, as the CLI's own usage lines
// do: `<ref>`, `<abs-path>`, `<sha256:…>`. A shell would read it as two
// redirections and drop the word, so `cloister add <ref>` would look as if it
// named no ref. It is a word here: set aside before the line is tokenized,
// and put back after. A real redirection has a space after its `<` or no
// closing `>`, and stays one.
const PLACEHOLDER = /(^|[\s=[(,])<([A-Za-z][\w.:…-]*)>(?=$|[\s\]),]|\.\.\.)/g;

/**
 * The simple commands in one shell line, each an argv of strings. Parameters
 * stay as `$NAME`; operators, redirections and comments separate or end
 * commands. Leading `NAME=value` assignments are dropped. A `<placeholder>`
 * is a word.
 */
export function simpleCommands(text) {
  const held = [];
  const masked = text.replace(PLACEHOLDER, (_, before, name) => {
    held.push(`<${name}>`);
    return `${before}CLOISTERPLACEHOLDER${held.length - 1}X`;
  });
  const restore = (token) => typeof token === "string"
    ? token.replace(/CLOISTERPLACEHOLDER(\d+)X/g, (_, i) => held[Number(i)])
    : token;
  const tokens = parseShell(masked, (name) => `$${name}`).map(restore);
  const commands = [];
  let argv = [];
  const end = () => { if (argv.length) commands.push(argv); argv = []; };
  const redirect = (t) => t && typeof t === "object" && [">", ">>", "<", ">&", "<&", "<(", ">|"].includes(t.op);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // shell-quote does not attach a file descriptor to its redirection: in
    // `2>&1` the `2` arrives as a word. A bare number right before a
    // redirection is that descriptor, not an argument.
    if (typeof t === "string" && /^\d+$/.test(t) && redirect(tokens[i + 1])) continue;
    if (typeof t === "string") { argv.push(t); continue; }
    if (t.comment !== undefined) { end(); break; }
    if (redirect(t)) { i += 1; continue; }
    end();
  }
  end();
  return commands.map((argv) => {
    let k = 0;
    while (k < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[k])) k += 1;
    return argv.slice(k);
  }).filter((argv) => argv.length);
}

/** The arguments to cloister in `argv`, or null when it does not run cloister. */
export function cloisterArgs(argv) {
  const [head, ...rest] = argv;
  if (head === "cloister" || head.endsWith("/cloister")) return rest;
  if (head === "npx" || head === "pnpm") {
    const i = rest[0] === "exec" ? 1 : 0;
    if (rest[i] === "cloister") return rest.slice(i + 1);
    return null;
  }
  if (head === "node" && rest[0] && /(^|\/)(cloister\.mjs)$/.test(rest[0])) return rest.slice(1);
  return null;
}

const GLOBAL_FLAGS = new Set(GLOBAL_OPTIONS.map((o) => o.flag));

/** `args` (after `cloister`) without the global options that may sit before the command words. */
function withoutGlobalOptions(args) {
  let i = 0;
  while (i < args.length && GLOBAL_FLAGS.has(args[i].split("=")[0])) {
    const option = GLOBAL_OPTIONS.find((o) => o.flag === args[i].split("=")[0]);
    i += option.value && !args[i].includes("=") ? 2 : 1;
  }
  return args.slice(i);
}

/** The command `args` (after `cloister`) runs, as declared, or undefined. */
function declaredCommand(args) {
  const words = [];
  for (const a of withoutGlobalOptions(args)) {
    if (a.startsWith("-")) break;
    words.push(a);
  }
  return words.length ? commandFor(words) : undefined;
}

/** Why `args` (after `cloister`) is not a declared invocation, or null when it is. */
export function cloisterProblem(args) {
  const rest = withoutGlobalOptions(args);
  const words = [];
  for (const a of rest) {
    if (a.startsWith("-")) break;
    words.push(a);
  }
  const help = rest.includes("--help") || rest.includes("-h");
  if (words.length === 0) return null; // `cloister`, `cloister --help`
  if (words[0] === "help" && words.length === 1) return null;
  const declared = commandFor(words);
  if (!declared) {
    const group = words.join(" ");
    if (help && COMMANDS.some((c) => c.name.startsWith(`${group} `))) return null;
    return `\`cloister ${words.join(" ")}\` is not a declared command (cli/surface.mjs)`;
  }
  if (!declared.flags) return null;
  const after = rest.slice(declared.name.split(" ").length);
  if (declared.arguments) return parsedProblem(declared, after);
  const byFlag = new Map(declared.flags.map((f) => [f.flag, f]));
  const byShort = new Map(declared.flags.filter((f) => f.short).map((f) => [f.short, f]));
  for (let k = 0; k < after.length; k++) {
    const a = after[k];
    if (a === "--") break; // what follows belongs to something else (`cloister run -- tool`)
    if (/^-[a-zA-Z]$/.test(a)) {
      if (a === "-h") continue;
      const flag = byShort.get(a);
      if (!flag) return `\`cloister ${declared.name}\` declares no flag ${a}`;
      if (flag.value) k += 1;
      continue;
    }
    if (!a.startsWith("--")) continue;
    const name = a.split("=")[0];
    if (name === "--help" || GLOBAL_FLAGS.has(name)) continue;
    const flag = byFlag.get(name);
    if (!flag) return `\`cloister ${declared.name}\` declares no flag ${name}`;
    if (flag.value && !a.includes("=")) k += 1;
  }
  return null;
}

/**
 * For a command that declares its arguments as well as its flags, the
 * documented invocation is parsed by the command's own parser, so what the
 * docs tell someone to type is what the command accepts. Global options and
 * help are the CLI's, not the command's, and are set aside first.
 */
function parsedProblem(declared, after) {
  const own = [];
  for (let k = 0; k < after.length; k++) {
    const a = after[k];
    if (a === "--help" || a === "-h") return null; // help answers whatever else is given
    const name = a.split("=")[0];
    if (GLOBAL_FLAGS.has(name)) {
      const option = GLOBAL_OPTIONS.find((o) => o.flag === name);
      if (option.value && !a.includes("=")) k += 1;
      continue;
    }
    own.push(a);
  }
  try {
    parseFlags(declared.name, own);
    return null;
  } catch (error) {
    if (!(error instanceof FlagsError)) throw error;
    return `\`cloister ${declared.name} ${own.join(" ")}\` does not parse: ${error.message}`;
  }
}

/**
 * Every task name and alias, as Task itself reports them: the repository's,
 * and those of the Taskfile `cloister init` copies into every scaffold
 * (recipes/_shared/), since the docs tell a user to run those inside one.
 */
export function taskNames(root = ROOT) {
  return new Set([...listedTasks(root), ...scaffoldTaskNames(root)]);
}

/** The tasks a scaffold has: those of the Taskfile `cloister init` copies into it, as Task lists them. */
export function scaffoldTaskNames(root = ROOT) {
  return new Set(listedTasks(resolve(root, SHARED), ["--taskfile", "Taskfile.yml"]));
}

/**
 * The markdown files `cloister init` copies into a scaffold, as paths in this
 * repository: each recipe's own (RECIPE_FILES, from each recipe it lists),
 * and those every scaffold gets (SHARED_FILES).
 */
export function scaffoldDocs(root = ROOT) {
  const markdown = (f) => f.endsWith(".md");
  return [
    ...listRecipes(resolve(root, "recipes")).flatMap((r) => RECIPE_FILES.filter(markdown).map((f) => `recipes/${r}/${f}`)),
    ...SHARED_FILES.filter(markdown).map((f) => `${SHARED}/${f}`),
  ];
}

/**
 * Why `args` (after `task`) names a task that does not exist, or null. In a
 * document read in a scaffold (`scaffold`), `names` is the scaffold's tasks.
 */
export function taskProblem(args, names, { scaffold = false } = {}) {
  for (const a of args) {
    if (a === "--") break; // arguments to the task
    if (a.startsWith("-")) return null; // `task --list`, `task -f …`: Task's own flags; not a task name
    if (a.includes("=")) continue; // `task foo VAR=value`
    if (!names.has(a)) {
      return scaffold
        ? `\`task ${a}\` is not a task a scaffold has: \`cloister init\` copies this file into a cluster directory, beside ${SHARED}/Taskfile.yml`
        : `\`task ${a}\` is not a task (task --list-all)`;
    }
  }
  return null;
}

/** Why `args` (after `cloister`) names a command a cluster directory cannot run, or null. */
export function scaffoldCloisterProblem(args) {
  const declared = declaredCommand(args);
  if (declared?.worksIn !== "checkout") return null;
  return `\`cloister ${declared.name}\` works on a Cloister checkout, and \`cloister init\` copies this file into a cluster directory`;
}

/**
 * Every invocation in one markdown text that does not hold, as
 * `{ line, text, problem }`. `names` are the tasks it may name; `scaffold`
 * says the text is read in a scaffold.
 */
export function invocationProblems(markdown, { names, scaffold = false }) {
  const found = [];
  let checked = 0;
  let flagsUnchecked = 0;
  for (const { line, text } of shellFences(markdown)) {
    let commands;
    try {
      commands = simpleCommands(text);
    } catch (error) {
      found.push({ line, text, problem: `not a shell line: ${error.message}` });
      continue;
    }
    for (const argv of commands) {
      const cloister = cloisterArgs(argv);
      if (cloister) {
        checked += 1;
        const declared = declaredCommand(cloister);
        if (declared && !declared.flags) flagsUnchecked += 1;
        const problem = cloisterProblem(cloister) ?? (scaffold ? scaffoldCloisterProblem(cloister) : null);
        if (problem) found.push({ line, text, problem });
      } else if (basename(argv[0]) === "task") {
        checked += 1;
        const problem = taskProblem(argv.slice(1), names, { scaffold });
        if (problem) found.push({ line, text, problem });
      }
    }
  }
  return { found, checked, flagsUnchecked };
}

/** Every documented invocation that does not hold, as `{ file, line, text, problem }`. */
export function problems(root = ROOT) {
  const names = taskNames(root);
  const inScaffold = new Set(scaffoldDocs(root));
  const scaffoldNames = scaffoldTaskNames(root);
  const found = [];
  let checked = 0;
  let flagsUnchecked = 0;
  for (const file of gatedDocs(root)) {
    const scaffold = inScaffold.has(file);
    const read = invocationProblems(readFileSync(resolve(root, file), "utf8"), {
      names: scaffold ? scaffoldNames : names,
      scaffold,
    });
    found.push(...read.found.map((p) => ({ file, ...p })));
    checked += read.checked;
    flagsUnchecked += read.flagsUnchecked;
  }
  return { found, checked, flagsUnchecked };
}

function main() {
  const { found, checked, flagsUnchecked } = problems();
  for (const p of found) console.error(`${p.file}:${p.line}: ${p.problem}\n    ${p.text.trim()}`);
  if (found.length) {
    console.error(`lint-doc-invocations: ${found.length} documented invocation(s) the CLI or Taskfiles would refuse`);
    process.exit(1);
  }
  console.log(`lint-doc-invocations: OK — ${checked} documented invocation(s) hold; ${flagsUnchecked} name a command whose flags cli/surface.mjs does not declare, so their flags were not checked`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
