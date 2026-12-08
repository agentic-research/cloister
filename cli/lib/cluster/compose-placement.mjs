// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which bundles the compose file runs (ADR-0070 §2 amendment 2026-11-19).
//
// `compose` is a placement kind. `emit-compose` writes a service for each
// external bundle placed `compose` in the compose env, and for no other. A
// bundle that says it is a microVM is no longer run as a plain container
// because compose happened to be the thing started.
//
// One compatibility rule, stated and not inferred per bundle: a cluster in
// which NO bundle declares a placement row was written before this existed,
// and compose ran every external bundle in it. It still does, and the file
// says so. The first placement row anywhere ends that: from then on the rows
// are what is run.
//
// `emit-compose` and `graph.mjs` both read this, so the graph cannot describe
// a service the file does not contain.

import { COMPOSE_ENV, checkableBundle, placementFor } from "./connections.mjs";
import { placedConnections } from "./hosts.mjs";

const isExternal = (bundle) => Boolean(bundle?.kind && typeof bundle.kind === "object" && "external" in bundle.kind);

/**
 * @param {object} cluster a parsed cluster
 * @param {string} [env] the env compose is emitted for
 * @returns {{
 *   env: string,
 *   legacy: boolean,
 *   cluster: object,
 *   skipped: Array<{name: string, kind: string|null, reason: string}>,
 * }}
 *   `cluster` is the input with the external bundles compose does not run
 *   removed (a Worker inside another bundle's workerd stays: it has no
 *   service either way), and with the connections that stay inside one host
 *   removed: those are bindings in the host's workerd config, and compose
 *   carries nothing for them (ADR-0089 §4). Which those are is read from the
 *   cluster as declared, where every host is. `skipped` names each removed
 *   bundle and why. `legacy` is true when no bundle declares a placement row.
 */
export function composeView(cluster, env = COMPOSE_ENV) {
  const bundles = cluster.bundles ?? [];
  const legacy = !bundles.some((b) => (b.placements ?? []).length > 0);
  const skipped = [];
  const kept = bundles.filter((b) => {
    if (!isExternal(b) || legacy) return true;
    const kind = placementFor(checkableBundle(b), env);
    if (kind === "compose") return true;
    skipped.push({
      name: b.name,
      kind,
      reason: kind === null
        ? `it has placements, and none is for env "${env}"`
        : `it is placed "${kind}" for env "${env}"${(b.placements ?? []).length === 0 ? " (implicitly, from its executionMode)" : ""}`,
    });
    return false;
  });
  return { env, legacy, cluster: { ...cluster, bundles: kept, connections: placedConnections(cluster) }, skipped };
}

/**
 * Which bundle's network namespace each bundle joins under compose: the one
 * its compose placement names in `sharesNetworkOf` (ADR-0075 §8). No bundle
 * joins one by its name. The rule that put `mache` in `cloister-router`'s
 * namespace, in a cluster with no placement row, is retired, and a cluster it
 * applied to is refused when it is parsed (`assertNoNamespaceByName`,
 * ADR-0075 §16).
 *
 * @param {object} cluster a parsed cluster (or the view's)
 * @param {string} [env] the compose env
 * @returns {Map<string, string>} bundle name → the bundle it joins. A bundle
 *   with a network of its own is absent.
 */
export function namespaceHosts(cluster, env = COMPOSE_ENV) {
  const hosts = new Map();
  for (const b of (cluster.bundles ?? []).filter(isExternal)) {
    const host = (b.placements ?? []).find((p) => p.env === env)?.sharesNetworkOf ?? "";
    if (host !== "") hosts.set(b.name, host);
  }
  return hosts;
}
