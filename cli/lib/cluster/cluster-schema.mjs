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
