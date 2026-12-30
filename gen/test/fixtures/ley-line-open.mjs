// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A ley-line-open a test makes, for the scripts that read a release of it: a
// git repository whose tag holds what gen/vendor-llo-spec.mjs takes of one.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { sha256 } from "../../../cli/lib/runtime/llo-release.mjs";
import { gitIn, repository } from "../../../lint/test/fixtures/repository.mjs";
import { COPIED } from "../../vendor-llo-spec.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

export const TAG = "v9.9.9";

const SCHEMA = "rs/ll-core/schema-spec/execution/v1/execution.capnp";

/** The list LLO keeps beside a directory's vectors. */
export const listOf = (from) => `${from}/VECTORS.sha256`;

/**
 * The files of a release, by their path there: each one the script copies, as
 * it is here; each one it leaves out; LLO's lists of both; and a schema for its
 * generator, which imports the annotations as LLO's does.
 *
 * @returns {Record<string, string | Buffer>}
 */
export function releaseFiles() {
  const files = { [SCHEMA]: '@0xb1d4f67c8c6e3b20;\nusing Traits = import "../../_traits.capnp";\nstruct A $Traits.doc("a") { name @0 :Text; }\n' };
  for (const { from, into, files: copied, leftOut } of COPIED) {
    for (const file of copied) files[`${from}/${file}`] = readFileSync(join(ROOT, into, file));
    if (leftOut === undefined) continue;
    for (const file of Object.keys(leftOut)) files[`${from}/${file}`] = `${file}\n`;
    // The vectors are in directories of their own. LLO lists them, and not the schemas and digests beside them.
    const listed = [...copied.filter((file) => file.includes("/")), ...Object.keys(leftOut)];
    files[listOf(from)] = listed.map((file) => `${sha256(files[`${from}/${file}`])}  ${file}\n`).join("");
  }
  return files;
}

/**
 * A ley-line-open whose TAG holds `files`, and whose branch, like its working
 * tree, has moved on and holds none of them.
 *
 * @param {{ after: (fn: () => void) => void }} t
 * @param {Record<string, string | Buffer>} files
 * @returns {string} its directory
 */
export function leyLineOpen(t, files) {
  const root = repository(t, files);
  gitIn(root, "commit", "-q", "-m", "a release");
  gitIn(root, "tag", TAG);
  gitIn(root, "rm", "-q", "-r", ".");
  gitIn(root, "commit", "-q", "-m", "after it");
  return root;
}
