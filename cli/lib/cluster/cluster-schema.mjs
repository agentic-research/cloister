// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The generated zod schema for cluster.capnp (`src/generated/cluster.zod.ts`).
//
// It is TypeScript that Node loads by itself. Every Node `engines.node`
// admits strips a file's types when it imports one, and a generated file
// holds only what that takes: types to strip, and imports Node resolves (this
// one's is zod). So it is imported here as written, with no loader, and the
// one-file build's bundler follows the same import (gen/bundle.mjs).
// cli/test/generated-typescript.test.mjs loads it in a Node started with no
// loader.
//
// Node strips no file beneath a `node_modules` directory. cloister runs from
// a checkout, which `cloister install` links, or as the one-file build, and
// is no package's dependency.
//
// The module system keeps one copy, so every caller gets the same schema.

/** @returns {Promise<typeof import("../../../src/generated/cluster.zod.ts")>} */
export function loadClusterSchema() {
  return import("../../../src/generated/cluster.zod.ts");
}

/**
 * What a value the schema refuses is refused for: one line per issue, at its
 * path from the value's root (`bundles.0.kind: …`, `<root>` for the root),
 * so cluster.toml's parser and the lock's reader name a refused key alike.
 *
 * A capnp union is a choice of strict objects, each keyed by its member, and
 * the value the parser hands it holds one member (toml-shape.mjs). zod reports
 * a mistake inside that member as the union's own "Invalid input", with each
 * member's issues beside it, and the member that defines the value's key is
 * the one whose issues say what is wrong: every other member reports that key
 * as one it does not recognise.
 *
 * @param {Array<{code: string, path: PropertyKey[], message: string, errors?: Array}>} issues a ZodError's
 * @returns {string[]}
 */
export function issueLines(issues, prefix = []) {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
      const defining = issue.errors.filter(
        (member) => !member.some((i) => i.code === "unrecognized_keys" && i.path.length === 0),
      );
      if (defining.length === 1) return issueLines(defining[0], path);
    }
    return [`${path.join(".") || "<root>"}: ${issue.message}`];
  });
}
