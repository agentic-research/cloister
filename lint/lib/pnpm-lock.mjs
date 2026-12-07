// SPDX-License-Identifier: AGPL-3.0-or-later
//
// pnpm-lock.yaml, read the way pnpm documents it for tools that read one
// (docs/lockfile.md in pnpm/pnpm, read at the release package.json pins).
//
// The file is YAML, and it is one document or two. The last document is
// always the project lockfile: the dependency graph, with its `importers`,
// `packages` and `snapshots`. When package.json pins pnpm through
// `packageManager`, pnpm 12 writes a document before it, the boot document:
// pnpm's own version under `packageManagerDependencies`, with the checksum of
// pnpm and of each platform's executable, so the pnpm an install switches to
// is held to the lockfile like any other package.
//
// A reader that parses one document refuses the file (the `yaml` package
// does) or reads the boot document for the project (a split on the first
// `snapshots:` does). Both happened here when the lockfile gained its second
// document, which is why there is one reader.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Every document of a pnpm lockfile, in the order the file holds them. */
export function lockfileDocuments(path = join(REPO, "pnpm-lock.yaml")) {
  return parseAllDocuments(readFileSync(path, "utf8")).map((document, index) => {
    if (document.errors.length > 0) {
      throw new Error(`${path}: document ${index + 1} is not YAML: ${document.errors[0].message}`);
    }
    return document.toJS();
  });
}

/**
 * The project's dependency graph: the last document. pnpm documents that as
 * right for every lockfile it has written, with or without a boot document.
 */
export function projectLockfile(path) {
  const documents = lockfileDocuments(path);
  if (documents.length === 0) throw new Error(`${path ?? "pnpm-lock.yaml"} holds no document`);
  return documents.at(-1);
}

/**
 * The boot document, which pins pnpm itself, or undefined for a lockfile of
 * one document.
 */
export function bootLockfile(path) {
  const documents = lockfileDocuments(path);
  return documents.length > 1 ? documents[0] : undefined;
}

/**
 * The versions a lockfile document resolves of the package `name`.
 *
 * A key of `packages` is `<name>@<version>`. A name holds no "@" but the one
 * a scope starts with, so the name ends at the first "@" after the first
 * character. The last "@" is not it: a version can be a URL that holds one.
 */
export function resolvedVersions(document, name) {
  return Object.keys(document.packages ?? {})
    .filter((key) => key.slice(0, key.indexOf("@", 1)) === name)
    .map((key) => key.slice(key.indexOf("@", 1) + 1));
}
