#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/process-values.mjs — what a running process was started with, held to
// what cluster.toml declares for its bundle (dev/lowered-kind.sh).
//
// A value reaches a container through readers cloister does not run. kubectl
// reads a manifest with Go's YAML 1.1 reader, and kubelet expands `$(NAME)` in
// a container's command, args and env values (ADR-0074 §4). The lowering
// writes each value so that both give it back as cluster.toml declares it
// (cli/lib/yaml-text.mjs, cli/lib/cluster/kubelet-values.mjs). This reads what
// the process holds, byte for byte: its command line (/proc/<pid>/cmdline,
// each argument followed by a NUL) and its environment (/proc/<pid>/environ,
// each NAME=value followed by a NUL). It compares them with the bundle's entry
// point and args, and with each env row whose value cluster.toml states. A row
// bound to a connection or a secret is given its value by the placement, and
// is not compared. An address token in args is compared as the bundle's
// placement in <env> gives it (ADR-0078 §5).
//
//   node dev/process-values.mjs <cluster.toml> <bundle> <env> <cmdline file> <environ file>
//
// It prints each value that differs, a line each, and exits 1 when one does.

import { readFileSync } from "node:fs";

import { envSource, listenAddresses, rowValue, startOf } from "../cli/lib/cluster/connections.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

/**
 * What cluster.toml declares a bundle's process is started with in `env`: its
 * command line, entry point first, as the placement there lowers it (an
 * address token in args is the address it gives the port), and each env row
 * whose value it states, in order.
 *
 * @param {object} cluster as `parseTomlToCluster` returns it
 * @param {string} name the bundle
 * @param {string} env the environment the process was placed in
 * @returns {{argv: string[], env: Array<[string, string]>}}
 */
export function declaredProcess(cluster, name, env) {
  const bundle = (cluster.bundles ?? []).find((b) => b.name === name);
  if (!bundle) throw new Error(`cluster.toml declares no bundle "${name}"`);
  const external = bundle.kind?.external;
  if (!external) throw new Error(`bundle "${name}" is not an external bundle: nothing declares what its process is started with`);
  const addresses = listenAddresses(bundle, env);
  const { command, args } = startOf(external, addresses);
  // With no entry point, the image's own comes first, and cluster.toml does not state it.
  if (command.length === 0) {
    throw new Error(`bundle "${name}" declares no entryPoint: its command line starts with the image's own, which cluster.toml does not state`);
  }
  return {
    argv: [...command, ...args],
    env: (external.env ?? []).filter((row) => envSource(row, bundle, env) === "value").map((row) => [row.name, rowValue(row, addresses)]),
  };
}

/** The NUL-terminated entries of what /proc gives for a command line or an environment. */
function entriesOf(bytes, what) {
  if (bytes.length === 0) return [];
  if (bytes[bytes.length - 1] !== 0) throw new Error(`${what} does not end with a NUL, as /proc gives it`);
  const out = [];
  let at = 0;
  for (let i = bytes.indexOf(0); i !== -1; i = bytes.indexOf(0, at)) {
    out.push(bytes.subarray(at, i));
    at = i + 1;
  }
  return out;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Text as a reader can see it: quoted, each character outside printable ASCII as its escape. */
export function quoted(text) {
  return JSON.stringify(text).replace(/[^\x20-\x7e]/gu, (c) => {
    const point = c.codePointAt(0);
    return point > 0xffff ? `\\u{${point.toString(16)}}` : `\\u${point.toString(16).padStart(4, "0")}`;
  });
}

/** Bytes a process holds, as `quoted` text, or in hex when they are not UTF-8. */
function shown(bytes) {
  try {
    return quoted(UTF8.decode(bytes));
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return `the bytes ${Buffer.from(bytes).toString("hex")}, which are not UTF-8`;
  }
}

/**
 * Each way a process differs from what its bundle declares, a line each. It
 * is empty when the process holds every value as declared.
 *
 * @param {{argv: string[], env: Array<[string, string]>}} declared as `declaredProcess` gives it
 * @param {Uint8Array} cmdline the process's /proc/<pid>/cmdline
 * @param {Uint8Array} environ its /proc/<pid>/environ
 * @returns {string[]}
 */
export function processFindings(declared, cmdline, environ) {
  const findings = [];
  const held = entriesOf(cmdline, "the command line");
  if (held.length !== declared.argv.length) {
    findings.push(`the process was started with ${held.length} arguments, and cluster.toml declares ${declared.argv.length}`);
  }
  for (let i = 0; i < Math.min(held.length, declared.argv.length); i++) {
    if (!Buffer.from(declared.argv[i], "utf8").equals(held[i])) {
      findings.push(`argv[${i}]: cluster.toml declares ${quoted(declared.argv[i])}, and the process holds ${shown(held[i])}`);
    }
  }
  // Each variable the process holds, by name: the bytes before the first "=".
  const variables = new Map();
  for (const entry of entriesOf(environ, "the environment")) {
    const equals = entry.indexOf(0x3d);
    const name = Buffer.from(equals === -1 ? entry : entry.subarray(0, equals)).toString("latin1");
    variables.set(name, [...(variables.get(name) ?? []), equals === -1 ? null : entry.subarray(equals + 1)]);
  }
  for (const [name, value] of declared.env) {
    const values = variables.get(Buffer.from(name, "utf8").toString("latin1")) ?? [];
    if (values.length === 0) {
      findings.push(`env ${name}: cluster.toml declares ${quoted(value)}, and the process has no variable of that name`);
    } else if (values.length > 1) {
      findings.push(`env ${name}: the process holds ${values.length} variables of that name`);
    } else if (values[0] === null || !Buffer.from(value, "utf8").equals(values[0])) {
      findings.push(`env ${name}: cluster.toml declares ${quoted(value)}, and the process holds ${values[0] === null ? "the name with no value" : shown(values[0])}`);
    }
  }
  return findings;
}

if (startedAsScript(import.meta)) {
  if (process.argv.length !== 7) {
    console.error("usage: node dev/process-values.mjs <cluster.toml> <bundle> <env> <cmdline file> <environ file>");
    process.exit(2);
  }
  const [toml, bundle, env, cmdline, environ] = process.argv.slice(2);
  const declared = declaredProcess(await parseTomlToCluster(readFileSync(toml, "utf8")), bundle, env);
  // lint-allow-rawparse: these are what /proc gives for a command line and an environment, NUL-terminated entries in no format a parser reads.
  const findings = processFindings(declared, readFileSync(cmdline), readFileSync(environ));
  if (findings.length > 0) {
    console.error(`"${bundle}"'s process does not hold what cluster.toml declares:`);
    for (const finding of findings) console.error(`  ${finding}`);
    process.exit(1);
  }
  console.log(`ok: "${bundle}"'s process holds its ${declared.argv.length} arguments and ${declared.env.length} declared variables as cluster.toml declares them`);
}
