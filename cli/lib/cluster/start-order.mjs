// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/start-order.mjs — the order in which things start that wait
// for one another, or the cycle that leaves them none. Two placements start a
// bundle after what it dials: `cluster up --env` starts each microVM so
// (up.mjs), and the compose file each host of a Worker (emit-compose.mjs,
// ADR-0075 §23).

/**
 * `names`, each after every one it waits for, and otherwise in the order they
 * are given. Where some wait for one another there is no such order, and
 * `cycle` is the way from one of them back to itself.
 *
 * @param {string[]} names
 * @param {(name: string) => string[]} waitsFor names among `names`
 * @returns {{order: string[]} | {cycle: string[]}}
 */
export function inStartOrder(names, waitsFor) {
  /** @type {string[]} */
  const order = [];
  // Depth-first, visiting in the order given, so the order is deterministic
  // and a cycle is found with its path. Null once `name` is in `order`.
  const visit = (/** @type {string} */ name, /** @type {string[]} */ path) => {
    if (order.includes(name)) return null;
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name];
    for (const next of waitsFor(name)) {
      const cycle = visit(next, [...path, name]);
      if (cycle !== null) return cycle;
    }
    order.push(name);
    return null;
  };
  for (const name of names) {
    const cycle = visit(name, []);
    if (cycle !== null) return { cycle };
  }
  return { order };
}
