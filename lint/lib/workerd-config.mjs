// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A workerd config as workerd reads it: `capnp eval` of a file's `config`
// constant, as JSON. The rails read the evaluated config rather than its
// text, because capnp resolves what the text only spells: constants,
// references such as `worker = .cloisterWorker`, and the defaults the schema
// declares.
//
// The schema it is evaluated against is the one in the workerd package this
// repository depends on, found by Node's own resolution from the repository's
// package.json. pnpm can hold more than one workerd (a tool's own dependency
// beside ours); picking one from the store by its name could pick a schema the
// binary that runs the config does not have.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * The directory to give capnp as `-I`, in which `/workerd/workerd.capnp` is
 * the schema of the workerd that `root`'s package.json depends on.
 *
 * @param {string} root the repository root
 * @returns {string}
 */
export function workerdSchemaDir(root) {
  let pkg;
  try {
    pkg = createRequire(join(root, "package.json")).resolve("workerd/package.json");
  } catch (e) {
    throw new Error(`the workerd package is not installed under ${root} (run pnpm install): ${e.message}`, { cause: e });
  }
  return dirname(dirname(pkg));
}

/**
 * `capnp eval` of `file`'s `config` constant, parsed.
 *
 * A config that embeds a module (`esModule = embed "dist/index.js"`) needs that
 * file beside it to evaluate. Its bytes are in the result.
 *
 * @param {string} file the config to evaluate
 * @param {string} root the repository whose workerd schema it is read against
 * @returns {any}
 */
export function evalWorkerdConfig(file, root) {
  const raw = execFileSync("capnp", ["eval", "--no-standard-import", "-I", workerdSchemaDir(root), file, "config", "-o", "json"], {
    encoding: "utf8",
    // The JSON carries every embedded module's bytes. A built dist/index.js is
    // over 1 MB, and execFileSync's default 1 MB buffer ended the eval with
    // ENOBUFS and no stderr.
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(raw);
}
