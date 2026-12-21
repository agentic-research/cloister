// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference path="./bundle-globals.d.ts" />
//
// Was this module the one node was started with, `node <this file>`, rather
// than one it imported?
//
// Several modules here are both a library and a script: `node
// lint/layers.mjs` runs the rail, and a test that imports it calls its
// functions. Node says which module it was started with: `import.meta.main`
// is true in that module alone, whatever path it was started by. It is in
// Node 22.18.0 and 24.2.0 on, and `engines.node` in package.json admits no
// earlier release. Deno and Bun say it the same way.
//
// A module that decides it for itself, by comparing its own path with
// `process.argv[1]`, the path node was given, is wrong somewhere, whichever
// way it compares them:
//   - a path written into a URL by hand (`file://${process.argv[1]}`) is
//     wrong when the path holds a character a URL escapes, a space among
//     them, since the module's URL holds it escaped;
//   - every comparison of paths is wrong through a symbolic link, since
//     `process.argv[1]` keeps the link and the module's URL is the file's own;
//   - every comparison is wrong in a bundle, where every module shares the
//     bundle's path, so each one runs its main.
// A script whose main does not run does nothing and exits 0. The tree stamp
// (dev/tree-stamp.mjs) is Task's `status:` for the slow checks, so when its
// main does not run, Task skips each of them as passed.
//
// So every module asks here, and cli/test/started-as-script.test.mjs refuses
// a tracked script that decides it any other way. A bundle turns the answer
// off: its build defines `globalThis.__CLOISTER_BUNDLE__` as `true`
// (gen/bundle.mjs), and its one entry calls what it means to call.

/**
 * @param {ImportMeta} meta the caller's own `import.meta`
 * @returns {boolean}
 */
export function startedAsScript(meta) {
  if (globalThis.__CLOISTER_BUNDLE__ === true) return false;
  const { main } = /** @type {ImportMeta & { main?: unknown }} */ (meta);
  if (typeof main !== "boolean") {
    throw new Error(
      `${meta.url}: this Node does not say whether it was started with this module (import.meta.main, ` +
        "in Node 22.18.0 and 24.2.0 on); engines.node in package.json names the releases cloister runs on",
    );
  }
  return main;
}
