#!/usr/bin/env node
/**
 * Generate reference wire-format fixtures via the capnp CLI.
 *
 * For each named const in `wire/cross-check-fixtures.capnp`, runs
 *   `capnp eval --no-standard-import wire/cross-check-fixtures.capnp <name> -b`
 * from the repository's root, and embeds the resulting bytes as a Uint8Array
 * literal in
 *   `test/wire/fixtures/canonical.ts`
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
 * Note: this script DOES NOT round-trip our encoder back through capnp.
 * That is Direction 2 of the cross-check (our encode → capnp decode) and
 * is a separate Taskfile entry — see `task wire:verify-roundtrip`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeGeneratedFile } from "../cli/lib/atomic-write.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES_FILE = "wire/cross-check-fixtures.capnp";
export const OUTPUT = "test/wire/fixtures/canonical.ts";

// Logical fixtures — paired with the capnp const names declared in
// cross-check-fixtures.capnp. The TS variable names are the same as the
// capnp const names; tests reference them by name.
const FIXTURES = [
  "manifestCanonical",
  "manifestZeroSequence",
  "toolCallBasic",
  "toolCallEmpty",
  "toolCallWithArgs",
  "toolResultEmpty",
  "toolResultErrorEmpty",
  "toolResultText",
  "toolResultResource",
  "toolResultBinary",
  "toolResultMixed",
  "toolResultErrorWithText",
];

/** The fixtures module, as capnp evaluates the fixtures under `root`. */
export function render(root = ROOT) {
  const out = [];
  out.push("/**");
  out.push(" * AUTO-GENERATED reference fixtures — do NOT edit by hand.");
  out.push(` * Source: ${FIXTURES_FILE}`);
  out.push(" * Regenerate with: `task wire:fixtures`");
  out.push(" *");
  out.push(" * Each export is the byte sequence produced by `capnp eval -b` for the");
  out.push(" * named const in cross-check-fixtures.capnp. Used by Phase 2D-codec.D");
  out.push(" * substrate-equivalence tests (cloister-5183bc).");
  out.push(" */");
  out.push("");

  for (const name of FIXTURES) {
    const bytes = execFileSync(
      "capnp",
      ["eval", "--no-standard-import", FIXTURES_FILE, name, "-b"],
      // raw Buffer. PWD is the directory capnp runs in, which it checks.
      { cwd: root, env: { ...process.env, PWD: root }, encoding: null, stdio: ["ignore", "pipe", "pipe"] },
    );
    // Format as Uint8Array literal — 16 bytes per line for readability.
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 16) {
      const slice = bytes.subarray(i, Math.min(i + 16, bytes.length));
      chunks.push("  " + [...slice].map(b => "0x" + b.toString(16).padStart(2, "0")).join(", "));
    }
    out.push(`export const ${name} = new Uint8Array([`);
    out.push(chunks.join(",\n") + ",");
    out.push("]);");
    out.push("");
  }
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
  else process.stdout.write(`gen-wire-fixtures: ${differed ? "wrote" : "already current:"} ${OUTPUT} (${FIXTURES.length} fixtures)\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) process.exitCode = main();
