// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The JSON outputs the CLI prints, held to their declaration (ADR-0077).
//
// Each output is a struct in manifest/cli.capnp. Its format version is
// recorded in schema/cli-formats.lock.json by gen/cli-schema.mjs, and read
// from there, so it is stated once. Before an output is printed it is parsed
// with the schema schema-bridge generated for it, and the result must equal
// what was built: an extra field fails the parse (the schema is strict), and a
// missing one shows up as a default the parse filled in. So the shape a
// consumer validates against is the shape it gets, in every build.

import { isDeepStrictEqual } from "node:util";

import LOCK from "../../schema/cli-formats.lock.json" with { type: "json" };
import { printedLine } from "./printed-text.mjs";

/**
 * The format version of an output, as recorded in the lock.
 *
 * @param {string} name the output's struct name in manifest/cli.capnp
 */
export function formatVersion(name) {
  const held = LOCK.outputs[name];
  if (!held) throw new Error(`output-format: no output named ${JSON.stringify(name)} in schema/cli-formats.lock.json`);
  return held.formatVersion;
}

/**
 * As cli/lib/cluster/cluster-schema.mjs: the generated TypeScript is imported
 * as written, since Node strips its types by itself, and the one-file build's
 * bundler follows the same import.
 *
 * @returns {Promise<typeof import("../../src/generated/cli.zod.ts")>}
 */
export function loadCliSchema() {
  return import("../../src/generated/cli.zod.ts");
}

/**
 * `body` as the output `name`, with its formatVersion first, checked against
 * its generated schema. Throws, naming what differs, when it does not match.
 *
 * @param {string} name the output's struct name in manifest/cli.capnp
 * @param {object} body the output, without formatVersion
 */
export async function declaredOutput(name, body) {
  const value = { formatVersion: formatVersion(name), ...body };
  const schema = (await loadCliSchema())[`${name}Schema`];
  if (!schema) throw new Error(`output-format: src/generated/cli.zod.ts has no ${name}Schema`);
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`output-format: this ${name} does not match manifest/cli.capnp: ${result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  if (!isDeepStrictEqual(result.data, value)) {
    throw new Error(`output-format: this ${name} lacks fields manifest/cli.capnp declares (the schema filled in defaults)`);
  }
  return value;
}

/**
 * The text of the output `name` as its command prints it: `declaredOutput`'s
 * value, as JSON over several lines. JSON escapes the control characters below
 * U+0020 and leaves the others, so each line is printed by `printedLine`.
 *
 * @param {string} name the output's struct name in manifest/cli.capnp
 * @param {object} body the output, without formatVersion
 */
export async function printedOutput(name, body) {
  return JSON.stringify(await declaredOutput(name, body), null, 2).split("\n").map(printedLine).join("\n");
}
