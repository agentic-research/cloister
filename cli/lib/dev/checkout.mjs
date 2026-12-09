// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a command declared `worksIn: "checkout"` (cli/surface.mjs) works on: a
// Cloister checkout, the directory `cloister dev serve` runs the Worker from.
//
// A checkout is a directory whose package.json names the package this CLI's
// own checkout names. A cluster directory is not one: it has no package.json.
// `cloister dev bootstrap` run in one wrote an .env.local that nothing there
// reads, and reported the identity surfaces on.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout this CLI runs from. */
const OWN = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The `name` a directory's package.json states, or undefined when it has none. */
function packageName(dir) {
  let text;
  try {
    text = readFileSync(resolve(dir, "package.json"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text).name;
}

/**
 * Why `dir` is not a Cloister checkout, or null when it is.
 *
 * @param {string} dir
 * @param {string} [own] the checkout this CLI runs from
 */
export function checkoutProblem(dir, own = OWN) {
  const want = packageName(own);
  if (typeof want !== "string" || want === "") {
    throw new Error(`${resolve(own, "package.json")} names no package, so a checkout cannot be recognised by it`);
  }
  const name = packageName(dir);
  if (name === want) return null;
  return name === undefined
    ? `${dir} is not a Cloister checkout: it has no package.json`
    : `${dir} is not a Cloister checkout: its package.json names ${JSON.stringify(name)}, and a checkout's names ${JSON.stringify(want)}`;
}
