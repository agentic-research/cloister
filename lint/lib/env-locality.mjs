// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a binding the gateway reads is read, held to the files that own it:
// lint:lease-gate-source (ADR-0053) and lint:trust-env-locality
// (cloister-21e42e).
//
// A trust-relevant binding is read in one resolver, where what its absence or
// emptiness means is decided once. The rails matched `env.NAME` in each line
// of src/, so a read by destructuring, by an element access, or through a
// value of another name passed, and the text in a comment was refused. The
// reads are now TypeScript's checker's (`envReads`, lint/lib/env-reads.mjs):
// each read of a property the environment declares, in src/ and vault/src/,
// whatever the value is called. lint:binding-parity refuses each place a
// value of the environment loses those properties, except `bindingNamed`, the
// reader of a name the declaration gives, so the one way left to read a
// binding is to name it in a declaration: each cluster directory's
// gateway/gateway.json is read for the names it gives (`declaredNames`).

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { GATEWAY_DIRECTORY, GATEWAY_FILES } from "../../cli/lib/cluster/gateway-host.mjs";
import { recipeNames } from "../../gen/recipes.mjs";
import { envReads } from "./env-reads.mjs";

/**
 * @typedef {{ name: string, allow: readonly string[] }} Owned a binding, and
 *   the files that read it: every other read is refused, and so is a file
 *   listed here that reads it nowhere, which the table no longer describes
 * @typedef {{ name: string, allow: readonly string[], problem: "outside" | "unread" | "declared", at: string, field?: string }} Violation
 *   `at` is `file:line` for a read outside the owners, the owner's file for
 *   one that reads it nowhere, and the declaration's file for a name a
 *   declaration gives, with the field it gives it for
 */

/** Each read of an owned binding outside its owners, each owner that reads it nowhere, and each declaration that names it. */
export function ownedReadViolations(root, owned) {
  const { reads, declaredNames } = envReads(root);
  const violations = [];
  for (const { name, allow } of owned) {
    const at = reads.get(name)?.at ?? [];
    for (const site of at) {
      if (!allow.includes(fileOf(site))) violations.push({ name, allow, problem: "outside", at: site });
    }
    for (const file of allow) {
      if (!at.some((site) => fileOf(site) === file)) violations.push({ name, allow, problem: "unread", at: file });
    }
  }
  const byName = new Map(owned.map((entry) => [entry.name, entry]));
  for (const file of declarationFiles(root)) {
    for (const given of declaredNames(JSON.parse(readFileSync(resolve(root, file), "utf8")), file)) {
      const entry = byName.get(given.name);
      if (entry !== undefined) violations.push({ name: given.name, allow: entry.allow, problem: "declared", at: file, field: given.field });
    }
  }
  return violations;
}

/** One line that says what `violation` is. */
export function describeViolation({ name, allow, problem, at, field }) {
  const owners = allow.join(" and ");
  switch (problem) {
    case "outside":
      return `${at}: reads ${name}, which only ${owners} read`;
    case "unread":
      return `${at} is listed as reading ${name} and reads it nowhere: the table names where it is read`;
    case "declared":
      return `${at}: the declaration names ${name} for ${field}, which bindingNamed then reads outside ${owners}`;
    default:
      throw new Error(`unknown problem ${problem}`);
  }
}

/** The file of a read's `file:line`. */
function fileOf(site) {
  return site.slice(0, site.lastIndexOf(":"));
}

/** The declaration of each cluster directory in the checkout that has one: its own, and each recipe's. */
function declarationFiles(root) {
  const recipes = resolve(root, "recipes");
  const directories = [".", ...(existsSync(recipes) ? recipeNames(recipes).map((name) => `recipes/${name}`) : [])];
  return directories
    .map((directory) => (directory === "." ? "" : `${directory}/`) + `${GATEWAY_DIRECTORY}/${GATEWAY_FILES.declaration}`)
    .filter((file) => existsSync(resolve(root, file)));
}
