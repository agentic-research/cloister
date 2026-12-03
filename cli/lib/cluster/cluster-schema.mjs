// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference path="../bundle-globals.d.ts" />
//
// The generated zod schema for cluster.capnp (`src/generated/cluster.zod.ts`).
//
// It is TypeScript, and plain Node does not load TypeScript, so a checkout
// loads it through tsx. A bundle cannot follow that: the path is a runtime
// value. So a bundle build defines `globalThis.__CLOISTER_BUNDLE__` as `true`
// (gen/bundle.mjs): the bundler folds the test, keeps only the literal
// import, and drops the tsx branch, so the bundle needs no tsx. The two
// branches load the same file.
//
// It is loaded once per process. tsx's `tsImport` returns a new copy of the
// module on every call and keeps each one, so loading it per parse grew the
// heap by megabytes a call and slowed every parse after it. The file is
// generated before the process starts and does not change while it runs.

/** @type {Promise<typeof import("../../../src/generated/cluster.zod.ts")> | null} */
let loading = null;

/** @returns {Promise<typeof import("../../../src/generated/cluster.zod.ts")>} */
export function loadClusterSchema() {
  // A load that failed is tried again by the next caller, not remembered.
  loading ??= load().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

async function load() {
  if (globalThis.__CLOISTER_BUNDLE__ === true) {
    return import("../../../src/generated/cluster.zod.ts");
  } else {
    const { tsImport } = await import("tsx/esm/api");
    return tsImport(new URL("../../../src/generated/cluster.zod.ts", import.meta.url).href, { parentURL: import.meta.url });
  }
}
