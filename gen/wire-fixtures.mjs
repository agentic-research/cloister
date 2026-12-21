#!/usr/bin/env node
/**
 * Generate reference wire-format fixtures via the capnp CLI.
 *
 * `wire/cross-check-fixtures.capnp` declares one list, `fixtures`, and capnp
 * is its reader. From the repository's root this asks it for the list,
 *   `capnp eval --no-standard-import wire/cross-check-fixtures.capnp fixtures -o json`
 * and for each fixture's bytes,
 *   `capnp eval --no-standard-import wire/cross-check-fixtures.capnp 'fixtures.all[<i>].<member>' -b`
 * and embeds them as Uint8Array literals in
 *   `test/wire/fixtures/canonical.ts`
 * each under its fixture's name. So no list of fixtures is written here: one
 * the capnp file lists is generated, and one it does not list is not.
 *
 * The fixtures import the schema beside them, `wire/cloister.capnp`, by a
 * relative path, and capnp is given no import path. So they are evaluated
 * against the schema of the checkout this script is in, wherever it lies:
 * an absolute import needed an import root with a `cloister/` directory in
 * it, and in a worktree the one found was the main checkout's.
 *
 * Tests in `test/wire/cross-check.test.ts` import that module and decode the
 * bytes with our hand-rolled decoder. If the decoded values match the
 * expected fixtures (the same logical values declared in the capnp file),
 * we have evidence that our reader interoperates with the reference encoder
 * — i.e., that cloister-companion (Rust, when shipped) will produce bytes
 * cloister-side can read.
 *
 * Phase 2D-codec.D substrate-equivalence proof, cloister-5183bc.
 *
 * Run: `task wire:fixtures` (or `node gen/wire-fixtures.mjs`).
 * Drift gate: `task wire:fixtures:check` (`node gen/wire-fixtures.mjs --check`),
 * in `task lint`: the committed file is what the capnp file evaluates to.
 *
 * Direction 2 of the cross-check (our encode → capnp decode) reads the same
 * list through `listFixtures` and `fixtureBytes`:
 * `dev/test/wire-roundtrip.test.mjs`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES_FILE = "wire/cross-check-fixtures.capnp";
export const OUTPUT = "test/wire/fixtures/canonical.ts";

/** The const that lists the fixtures, and the field of it that holds them. */
const LIST = "fixtures";
const ELEMENTS = "all";

/** What `capnp eval` writes for `args`, run in `root` against its schema. */
function capnpEval(root, args, encoding) {
  return execFileSync(
    "capnp",
    ["eval", "--no-standard-import", FIXTURES_FILE, ...args],
    // PWD is the directory capnp runs in, which it checks.
    { cwd: root, env: { ...process.env, PWD: root }, encoding, stdio: ["ignore", "pipe", "pipe"] },
  );
}

/**
 * What capnp takes as a const's name: a lowercase letter, then letters and
 * digits. A fixture's name is text in the list, where each was once a const,
 * so the rule capnp held it to is held here. It is written into `OUTPUT` as
 * the name of an export.
 */
const NAME = /^[a-z][A-Za-z0-9]*$/;

/**
 * The fixtures the capnp file under `root` lists, in its order, as capnp
 * reads them: each one's name, the member of `Fixture`'s union that holds its
 * value (so its wire type), and the path capnp evaluates its value at.
 *
 * No two share a name: the names are one module's exports.
 *
 * @returns {{name: string, member: string, path: string}[]}
 */
export function listFixtures(root = ROOT) {
  const listed = JSON.parse(capnpEval(root, [LIST, "-o", "json"], "utf8"))[ELEMENTS] ?? [];
  if (listed.length === 0) throw new Error(`${FIXTURES_FILE} lists no fixture: \`${LIST}.${ELEMENTS}\` is empty`);
  const seen = new Map();
  return listed.map((element, index) => {
    const at = `${LIST}.${ELEMENTS}[${index}]`;
    const { name, ...value } = element;
    if (name === undefined) throw new Error(`${FIXTURES_FILE}: ${at} has no name`);
    if (!NAME.test(name)) {
      throw new Error(`${FIXTURES_FILE}: ${at} is named ${JSON.stringify(name)}. A fixture's name is a lowercase letter, then letters and digits, as a const's is`);
    }
    if (seen.has(name)) throw new Error(`${FIXTURES_FILE}: ${seen.get(name)} and ${at} are both named "${name}"`);
    seen.set(name, at);
    // A union has one member set, and capnp writes it whatever its value.
    const members = Object.keys(value);
    if (members.length !== 1) {
      throw new Error(`${FIXTURES_FILE}: ${at} ("${name}") holds ${members.length} values (${members.join(", ")}), where a fixture holds one`);
    }
    return { name, member: members[0], path: `${at}.${members[0]}` };
  });
}

/** The bytes capnp evaluates `fixture` to: one message, its value the root. */
export function fixtureBytes(fixture, root = ROOT) {
  return capnpEval(root, [fixture.path, "-b"], null);
}

/** `fixture`'s export: its bytes as a Uint8Array literal, under its name. */
function exportOf(fixture, bytes) {
  // 16 bytes per line for readability.
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.subarray(i, Math.min(i + 16, bytes.length));
    chunks.push("  " + [...slice].map(b => "0x" + b.toString(16).padStart(2, "0")).join(", "));
  }
  return [`export const ${fixture.name} = new Uint8Array([`, chunks.join(",\n") + ",", "]);", ""].join("\n");
}

/** The fixtures module, as capnp evaluates the fixtures under `root`. */
export function render(root = ROOT) {
  const out = [];
  out.push("/**");
  out.push(" * AUTO-GENERATED reference fixtures — do NOT edit by hand.");
  out.push(` * Source: ${FIXTURES_FILE}`);
  out.push(" * Regenerate with: `task wire:fixtures`");
  out.push(" *");
  out.push(" * Each export is the byte sequence `capnp eval -b` writes for the fixture");
  out.push(" * of that name in cross-check-fixtures.capnp. Used by Phase 2D-codec.D");
  out.push(" * substrate-equivalence tests (cloister-5183bc).");
  out.push(" */");
  out.push("");
  for (const fixture of listFixtures(root)) out.push(exportOf(fixture, fixtureBytes(fixture, root)));
  return out.join("\n");
}

/**
 * Whether `OUTPUT` under `root` differs from what the fixtures evaluate to.
 * Writes it when it does, unless `check`.
 */
export function generate({ root = ROOT, check = false } = {}) {
  const body = render(root);
  const file = resolve(root, OUTPUT);
  if (existsSync(file) && readFileSync(file, "utf8") === body) return false;
  if (!check) writeGeneratedFile(file, body);
  return true;
}

function main(argv = process.argv.slice(2)) {
  const unknown = argv.find((arg) => arg !== "--check");
  if (unknown !== undefined) {
    process.stderr.write(`gen-wire-fixtures: unknown argument: ${unknown} (usage: node gen/wire-fixtures.mjs [--check])\n`);
    return 2;
  }
  const check = argv.includes("--check");
  let differed;
  try {
    differed = generate({ check });
  } catch (error) {
    process.stderr.write(`gen-wire-fixtures: ${error.stderr?.toString() || error.message}\n`);
    return 2;
  }
  if (check && differed) {
    process.stderr.write(`gen-wire-fixtures: DRIFT — ${OUTPUT} is not what ${FIXTURES_FILE} evaluates to.\n  regenerate: task wire:fixtures\n`);
    return 1;
  }
  if (check) process.stdout.write(`gen-wire-fixtures: OK — ${OUTPUT} matches ${FIXTURES_FILE}\n`);
  else process.stdout.write(`gen-wire-fixtures: ${differed ? "wrote" : "already current:"} ${OUTPUT}\n`);
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = main();
