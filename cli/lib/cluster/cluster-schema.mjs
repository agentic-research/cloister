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

import { capnpIssues } from "../../../src/manifest/schema-issues.ts";

/** @returns {Promise<typeof import("../../../src/generated/cluster.zod.ts")>} */
export function loadClusterSchema() {
  return import("../../../src/generated/cluster.zod.ts");
}

/**
 * What a value the schema refuses is refused for: one line per issue, at its
 * path from the value's root (`bundles.0.kind: …`, `<root>` for the root),
 * read into the member of each union the value names (`capnpIssues`), so
 * cluster.toml's parser, the lock's reader and the gateway's declaration
 * reader name a refused key alike. The value the parser hands a union holds
 * one member (toml-shape.mjs).
 *
 * @param {ReadonlyArray<import("../../../src/manifest/schema-issues.ts").SchemaIssue>} issues a ZodError's
 * @returns {string[]}
 */
export function issueLines(issues) {
  return capnpIssues(issues).map(({ path, message }) => `${path.join(".") || "<root>"}: ${message}`);
}
