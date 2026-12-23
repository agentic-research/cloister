// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a rejected request says went wrong, whole. The registry probe
// (cli/lib/cluster/resolve-inputs.mjs) and the release download
// (cli/lib/runtime/llo-release.mjs) each say it of a request that failed, so
// an operator reads the same cause from both.

/**
 * What a rejected fetch says went wrong. Node's fetch rejects with
 * `TypeError("fetch failed")` and keeps what failed in its `cause` (a refused
 * or reset connection, a name that does not resolve), and an `AggregateError`
 * there holds one failure for each address it tried. Each error says its
 * message, or, with none, its code, or its name, and then what it holds.
 *
 * @param {unknown} error
 * @param {Set<unknown>} [seen]
 * @returns {string}
 */
export function rejectionDetail(error, seen = new Set()) {
  if (error === undefined || error === null || seen.has(error)) return "";
  seen.add(error);
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message !== "" ? error.message : String(/** @type {any} */ (error).code ?? error.name)];
  if (error instanceof AggregateError) parts.push(error.errors.map((inner) => rejectionDetail(inner, seen)).join(", "));
  parts.push(rejectionDetail(error.cause, seen));
  return parts.filter((part) => part !== "").join(": ");
}
