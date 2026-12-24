#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lint:runtime-processes — the runtime commands reach LLO through
// execution/v1 over its socket (ADR-0063). Starting a process and reading
// what it prints is the shape execution/v1 replaces, so what remains of it
// only shrinks (cloister-17e502).
//
// It reads the modules the runtime commands can run from their imports, with
// TypeScript's parser: the group's module (RUNTIME_GROUP), each module whose
// function the CLI's root hands the group (ROOT_HANDS, ADR-0081), and every
// tracked file they import, in turn. The root's call to the group is read
// too: each name it hands is listed, in ROOT_HANDS or, for a value the root
// makes itself, ROOT_VALUES, and what it spreads into them is only what the
// root's own caller gives it.
//
// A module may import, besides tracked files, the builtins and packages INERT
// lists, each read as starting no process and running no code it is given.
// A module that imports anything else (child_process, cluster, module, vm,
// worker_threads, a package INERT does not name), or that runs code by a
// value it computes (`import()` or `require()` of a computed specifier,
// `eval`, the `Function` constructor, or `process`'s `getBuiltinModule`,
// `binding`, `_linkedBinding` and `dlopen`), is held as one that starts a
// process: PROCESS_STARTERS lists it, with its exit, a bead, an issue in a
// named repository or an ADR. An entry of any list that is no longer needed
// is refused, so the lists only shrink.
//
// It reads cloister's JavaScript. The Rust that starts processes goes with
// its trees, which lint:rust-exits holds (ADR-0084), and rosary's own call of
// the cloister binary is rosary's (cloister-fb0b09). It does not read a
// package's code: an INERT entry is a reviewer's reading of it.
//
// It also reads where the CLI connects to a unix socket (ADR-0063 §1, amended
// 2026-12-21). execution/v1 is a line of JSON on LLO's socket, and
// `callLloJson` (cli/lib/runtime/llo-client.mjs) checks each line it writes
// against the pinned artifact before it connects, so a module that wrote the
// socket itself would send what nothing checked. Node's builtins that connect
// to a unix socket by its path are the ones SOCKET_BUILTINS lists: the rail's
// test connects with each, and that no other does is a reading of Node's
// documentation, as an INERT entry is of a package. So each module the CLI
// runs, CLI_ENTRY's imports in turn, that imports one is listed in
// SOCKET_MODULES with what it connects to, and one connects to LLO's. A module
// whose imports the rail cannot read is refused, and so is an entry no longer
// needed. What a process the CLI starts writes is not read: what the runtime
// commands start is PROCESS_STARTERS's.
//
// Exit 0 clean, 1 on violations.

import { readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { resolveScript } from "./layers.mjs";
import { namedExits } from "./lib/citations.mjs";
import { moduleName, readImports } from "./lib/script-imports.mjs";
import { parseScript } from "./lib/scripts.mjs";
import { trackedFiles } from "./lib/tracked-files.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The CLI's root, which routes every `cloister runtime` line to RUNTIME_GROUP. */
export const CLI_ROOT = "cli/index.mjs";

/** The runtime commands' module, which the root imports to run them. */
export const RUNTIME_GROUP = "cli/commands/runtime.mjs";

/**
 * Each function the root hands the runtime group from a module it imports, by
 * the name the group reads it under. The two placements a bridged edge joins
 * meet at the root (ADR-0081), so the group is given the kubernetes driver's
 * reader there.
 */
export const ROOT_HANDS = Object.freeze({
  nodePortReader: "cli/lib/cluster/emit-k8s.mjs",
});

/** Each value the root makes itself and hands the runtime group, with what it is. */
export const ROOT_VALUES = Object.freeze({
  log: "The CLI's output, which writes a line to standard output.",
  errLog: "The CLI's error output, which writes a line to standard error.",
  env: "The environment the CLI was called with.",
});

/**
 * Each builtin and package the runtime commands import that starts no process
 * and runs no code it is given, with what it is for. Any other is held as one
 * that starts a process.
 */
export const INERT = Object.freeze({
  "node:crypto": "Digests and random identifiers.",
  "node:fs": "Reads and writes files.",
  "node:net": "Connects to the unix socket LLO's daemon serves execution/v1 on (ADR-0063).",
  "node:os": "Names the home directory and the host's architecture.",
  "node:path": "Joins and resolves paths.",
  "node:timers/promises": "Waits before a download asks again, a wait a stop ends.",
  "node:url": "Converts between file paths and URLs.",
  "node:util": "Parses arguments and compares values.",
  "smol-toml": "Reads and writes TOML.",
  yaml: "Reads and writes YAML.",
  zod: "Checks values against the generated schemas.",
});

/** Each module of the runtime commands that starts a process, or may, and the work that ends it. */
export const PROCESS_STARTERS = Object.freeze({
  "cli/lib/runtime/compatibility-client.mjs":
    "Runs cloister-host-runtime, the compatibility provider, and reads what it prints. It goes when runs go " +
    "through LLO's execution daemon (ADR-0079; ley-line-open#602, ley-line-open#603), with the crate (ADR-0084).",
  "cli/lib/runtime/install-compatibility.mjs":
    "Builds cloister-host-runtime and cloister-harness with cargo, and provisions the CAS with the first. It " +
    "goes with the Rust trees it builds, rs/crates/host-runtime and tools/harness-sandbox (ADR-0084).",
});

/** The CLI's entry. Every module the CLI runs is one it imports, in turn. */
export const CLI_ENTRY = "bin/cloister.mjs";

/** Node's builtins that connect to a unix socket by its path, each with how. The rail's test connects with each. */
export const SOCKET_BUILTINS = Object.freeze({
  "node:net": "createConnection(path)",
  "node:tls": "connect(path)",
  "node:http": "request({ socketPath })",
  "node:https": "request({ socketPath })",
  "node:http2": "connect(authority, { path })",
});

/**
 * Each module the CLI runs that imports a builtin SOCKET_BUILTINS lists, with
 * what it connects to. One connects to LLO's execution socket, and checks each
 * request before it does.
 */
export const SOCKET_MODULES = Object.freeze({
  "cli/lib/runtime/llo-client.mjs":
    "LLO's execution socket, in callLloJson, which checks the line it writes against the pinned artifact " +
    "before it connects, and the reply after (ADR-0063 §1).",
  "cli/lib/cluster/edge-relay.mjs":
    "A bundle's bind socket, for each connection `cluster up` takes at a port the bundle exposes at the edge " +
    "(ADR-0069 §2). It passes on what each end writes, and writes nothing of its own.",
  "cli/lib/harness/receipt-signer.mjs":
    "None: it serves a run's receipt signer on the host's loopback address, to the run's gateway alone, by a " +
    "token (ADR-0042, amended 2026-12-23), and connects to nothing.",
  "cli/lib/ports.mjs":
    "None: it binds a TCP port to learn whether something holds it, lets it go, and connects to nothing.",
});

/** Whether `name` is a parameter of the function `node` lies in. */
function isParameterOfEnclosing(node, name) {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionLike(at)) {
      return at.parameters.some((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name);
    }
  }
  return false;
}

/**
 * The names the root hands the runtime group, each with the tracked module
 * the root imports it from, or null for a value the root makes itself.
 *
 * @returns {{handed: Map<string, string | null | {unresolved: string}>, problems: string[]}}
 */
export function rootHands(root = ROOT, { cliRoot = CLI_ROOT, group = RUNTIME_GROUP, tracked } = {}) {
  const text = readFileSync(resolve(root, cliRoot), "utf8");
  const source = parseScript(cliRoot, text);
  const files = tracked ?? new Set(trackedFiles(root));
  const imported = new Map();
  const mains = [];
  const calls = [];
  const groupSpec = `./${dirname(cliRoot) === "." ? group : group.replace(`${dirname(cliRoot)}/`, "")}`;
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) imported.set(clause.name.text, node.moduleSpecifier.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) imported.set(element.name.text, node.moduleSpecifier.text);
      }
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        imported.set(clause.namedBindings.name.text, node.moduleSpecifier.text);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && ts.isAwaitExpression(node.initializer)) {
      const call = node.initializer.expression;
      const [spec] = ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword ? call.arguments : [];
      if (spec && ts.isStringLiteralLike(spec) && spec.text === groupSpec) {
        for (const element of node.name.elements) {
          if ((element.propertyName ?? element.name).getText(source) === "main") mains.push(element.name.getText(source));
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);

  const problems = [];
  const handed = new Map();
  if (mains.length !== 1) {
    problems.push(`${cliRoot} binds the main of ${group} ${mains.length} times where one was read; read how it runs the group again`);
    return { handed, problems };
  }
  const runs = calls.filter((call) => call.expression.text === mains[0]);
  if (runs.length !== 1) {
    problems.push(`${cliRoot} calls ${mains[0]} ${runs.length} times where one was read; read how it runs the group again`);
    return { handed, problems };
  }
  for (const argument of runs[0].arguments.slice(1)) {
    if (!ts.isObjectLiteralExpression(argument)) {
      problems.push(`${cliRoot} hands ${group} ${argument.getText(source)}, which is not an object this rail reads`);
      continue;
    }
    for (const property of argument.properties) {
      if (ts.isSpreadAssignment(property)) {
        // What the root's own caller gives it: bin/cloister.mjs gives its
        // output streams and environment, and a test its fakes.
        const spread = property.expression;
        if (ts.isIdentifier(spread) && !imported.has(spread.text) && isParameterOfEnclosing(property, spread.text)) continue;
        problems.push(`${cliRoot} spreads ${spread.getText(source)} into what it hands ${group}; name each value`);
        continue;
      }
      const name = property.name?.getText(source);
      const value = ts.isShorthandPropertyAssignment(property) ? property.name
        : ts.isPropertyAssignment(property) ? property.initializer : null;
      if (value === null || !ts.isIdentifier(value)) {
        problems.push(`${cliRoot} hands ${group} ${name} as ${property.getText(source)}, which this rail does not read; name a value`);
        continue;
      }
      const spec = imported.get(value.text);
      if (spec === undefined) handed.set(name, null);
      else if (!spec.startsWith(".")) handed.set(name, { unresolved: spec });
      else handed.set(name, resolveScript(cliRoot, spec, files) ?? { unresolved: spec });
    }
  }
  return { handed, problems };
}

/**
 * The tracked scripts `entries` import, in turn, each with what it loads as
 * `readImports` reads it (a data file loads nothing), and a sentence for each
 * relative import that names no tracked file.
 *
 * @returns {{modules: Map<string, {specifiers: string[], loaders: string[]}>, problems: string[]}}
 */
function importClosure(root, entries, tracked) {
  const modules = new Map();
  const problems = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (modules.has(file)) continue;
    const read = extname(file) === ".json"
      ? { specifiers: [], loaders: [] }
      : readImports(file, readFileSync(resolve(root, file), "utf8"));
    modules.set(file, read);
    for (const spec of read.specifiers) {
      if (!spec.startsWith(".")) continue;
      const target = resolveScript(file, spec, tracked);
      if (typeof target === "string") queue.push(target);
      else if (target !== null) problems.push(`${file} imports ${target.unresolved}, which is no tracked file`);
    }
  }
  return { modules, problems };
}

/**
 * Every way the runtime commands break ADR-0063's ratchet, as one sentence
 * each; the modules they reach; and each module held as starting a process,
 * with why.
 *
 * @returns {{problems: string[], reached: Set<string>, held: Map<string, string[]>}}
 */
export function runtimeProcessProblems(root = ROOT, {
  starters = PROCESS_STARTERS,
  inert = INERT,
  hands = ROOT_HANDS,
  values = ROOT_VALUES,
  cliRoot = CLI_ROOT,
  group = RUNTIME_GROUP,
} = {}) {
  const tracked = new Set(trackedFiles(root));
  const { handed, problems } = rootHands(root, { cliRoot, group, tracked });

  // The root makes the values it hands itself, from what it imports.
  const rootRead = readImports(cliRoot, readFileSync(resolve(root, cliRoot), "utf8"));
  const rootReasons = [...rootRead.loaders];
  for (const spec of rootRead.specifiers) {
    if (spec.startsWith(".")) continue;
    const name = moduleName(spec);
    if (name === null || !(name in inert)) rootReasons.push(`imports ${spec}`);
  }
  if (rootReasons.length > 0) {
    problems.push(
      `${cliRoot} ${rootReasons.join("; ")}: a value it makes and hands ${group} could start a process. ` +
      "Make it in a module, and hand it through ROOT_HANDS",
    );
  }
  for (const [name, module] of handed) {
    if (module === null) {
      if (!(name in values)) {
        problems.push(`${cliRoot} hands ${group} ${name}, a value it makes itself, which ROOT_VALUES does not list; list it with what it is`);
      }
    } else if (typeof module !== "string") {
      problems.push(`${cliRoot} hands ${group} ${name} from ${module.unresolved}, which is no tracked file`);
    } else if (hands[name] !== module) {
      problems.push(`${cliRoot} hands ${group} ${name} from ${module}, which ROOT_HANDS does not name; add it, so the rail reads that module`);
    }
  }
  for (const [name, module] of Object.entries(hands)) {
    if (handed.get(name) !== module) {
      problems.push(`ROOT_HANDS names ${name} from ${module}, which ${cliRoot} does not hand ${group}; remove it`);
    }
  }
  for (const name of Object.keys(values)) {
    if (handed.get(name) !== null) {
      problems.push(`ROOT_VALUES lists ${name}, which ${cliRoot} does not make and hand ${group}; remove it`);
    }
  }

  const { modules, problems: unresolved } = importClosure(root, [group, ...Object.values(hands)], tracked);
  problems.push(...unresolved);
  const reached = new Set(modules.keys());
  const held = new Map();
  const used = new Set();
  for (const [file, { specifiers, loaders }] of modules) {
    const reasons = [...loaders];
    for (const spec of specifiers) {
      if (spec.startsWith(".")) continue;
      const name = moduleName(spec);
      if (name !== null && name in inert) used.add(name);
      else reasons.push(`imports ${spec}`);
    }
    if (reasons.length > 0) held.set(file, reasons);
  }

  for (const [file, reasons] of held) {
    if (!(file in starters)) {
      problems.push(
        `${file} ${reasons.join("; ")}, so the runtime commands could start a process PROCESS_STARTERS does not list. ` +
        "Reach LLO through execution/v1 over its socket (cli/lib/runtime/llo-client.mjs, ADR-0063); a builtin or " +
        "package that starts no process and runs no code it is given goes in INERT",
      );
    }
  }
  for (const [file, exit] of Object.entries(starters)) {
    if (!reached.has(file)) {
      problems.push(`PROCESS_STARTERS lists ${file}, which the runtime commands do not reach; remove it (the list only shrinks)`);
    } else if (!held.has(file)) {
      problems.push(
        `PROCESS_STARTERS lists ${file}, which imports only tracked files and INERT's, and runs no code by a value ` +
        "it computes; remove it (the list only shrinks)",
      );
    }
    if (namedExits(exit).length === 0) {
      problems.push(`PROCESS_STARTERS's entry for ${file} names no exit: a bead, an issue in a named repository (repo#N) or an ADR`);
    }
  }
  for (const name of Object.keys(inert)) {
    if (!used.has(name)) problems.push(`INERT lists ${name}, which no module the runtime commands reach imports; remove it`);
  }
  return { problems, reached, held };
}

/**
 * Every way the CLI breaks where it connects to a unix socket (ADR-0063 §1),
 * as one sentence each, and the modules it runs that may.
 *
 * @returns {{problems: string[], connecting: string[]}}
 */
export function socketProblems(root = ROOT, {
  entry = CLI_ENTRY,
  builtins = SOCKET_BUILTINS,
  modules: listed = SOCKET_MODULES,
} = {}) {
  const { modules, problems } = importClosure(root, [entry], new Set(trackedFiles(root)));
  const connecting = [];
  for (const [file, { specifiers, loaders }] of modules) {
    if (loaders.length > 0) {
      problems.push(
        `${file} ${loaders.join("; ")}, so this rail cannot read whether it connects to a socket; ` +
        "write each import as a literal",
      );
    }
    const names = new Set(specifiers.filter((spec) => !spec.startsWith(".")).map(moduleName)
      .filter((name) => name !== null && name in builtins));
    if (names.size === 0) continue;
    connecting.push(file);
    if (!(file in listed)) {
      problems.push(
        `${file} imports ${[...names].join(", ")}, so it may connect to LLO's execution socket, and SOCKET_MODULES ` +
        "does not list it. Send LLO a request through callLloJson (cli/lib/runtime/llo-client.mjs), which checks " +
        "it against the pinned artifact before it connects (ADR-0063 §1); list a module that connects to another " +
        "socket with what it connects to",
      );
    }
  }
  for (const file of Object.keys(listed)) {
    if (!modules.has(file)) {
      problems.push(`SOCKET_MODULES lists ${file}, which the CLI does not run; remove it`);
    } else if (!connecting.includes(file)) {
      problems.push(`SOCKET_MODULES lists ${file}, which imports none of SOCKET_BUILTINS; remove it`);
    }
  }
  return { problems, connecting };
}

/**
 * What the rail says of `root`: every problem of both readings, the runtime
 * commands' processes and the CLI's sockets, and a line saying what it read.
 *
 * @returns {{problems: string[], summary: string}}
 */
export function railReport(root = ROOT, { processes = {}, sockets = {} } = {}) {
  const run = runtimeProcessProblems(root, processes);
  const connect = socketProblems(root, sockets);
  return {
    problems: [...run.problems, ...connect.problems],
    summary:
      `of ${run.reached.size} modules the runtime commands reach, ${run.held.size} start a process or may, each ` +
      `listed with its exit; of the modules the CLI runs, ${connect.connecting.length} may connect to a unix ` +
      "socket, each listed with what it connects to",
  };
}

function main() {
  const { problems, summary } = railReport();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`lint-runtime-processes: ${problem}`);
    process.exit(1);
  }
  console.log(`lint-runtime-processes: OK — ${summary}`);
}

if (startedAsScript(import.meta)) main();
