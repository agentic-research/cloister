// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Hosts outside the cluster, as a need a bundle declares once (ADR-0078 §10).
//
// `outside = "any"` on a bundle's external facet means the bundle calls hosts
// outside the cluster, and every placement lets it or refuses it by name. One
// that declares none reaches what its connections name, and a placement that
// can hold it to that does. How is each driver's:
//
//   - compose puts its container on internal networks (http-networks.mjs);
//   - the config the gateway's workerd serves sends what its Worker fetches to
//     the no-network Worker (gateway-config.mjs);
//   - `cluster k8s` writes a NetworkPolicy that admits what the pods' connections
//     name (k8s-policies.mjs);
//   - a microVM guest has the channels its connections name and no other
//     network, so a bundle that calls out is refused there, when cluster.toml
//     is parsed (assertOutside).
//
// `cloister cluster graph` says which bundles of an environment leave the
// cluster, and what holds each one that does not declare it (graph.mjs).
//
// "any" is the one value. No placement reads which host a call is for, so a
// list of hosts would say what nothing holds, as a confinement grant did (§9).
// A host by its name is an edge, and comes with what holds it
// (cloister-1569a0; ADR-0082, "The north star").

import { checkableBundle, placedAt, serviceLabel } from "./connections.mjs";
import { gatewayHost } from "./gateway-host.mjs";
import { dialerOf } from "./hosts.mjs";

/** What a bundle that calls hosts outside the cluster declares. */
export const ANY_HOST = "any";

/** Whether a bundle, validated or checkable, declares that it calls hosts outside the cluster. */
export const callsOutside = (bundle) => (bundle?.kind?.external?.outside ?? bundle?.outside) === ANY_HOST;

/** The Service every Kubernetes cluster gives its own API server, whose address is no pod's. */
export const isApiServer = (service) => service?.name === "kubernetes" && service?.namespace === "default";

/** Why `bundle` cannot have what it declares, each said whole. */
function outsideProblems(bundle) {
  const outside = bundle.kind?.external?.outside ?? "";
  if (outside === "") return [];
  const said = `bundle ${JSON.stringify(bundle.name)} declares outside = ${JSON.stringify(outside)}`;
  if (!callsOutside(bundle)) {
    return [
      `${said}, and the one value is "${ANY_HOST}", which is any address outside the cluster: nothing holds a bundle to a ` +
        `host by its name yet (cloister-1569a0). Write outside = "${ANY_HOST}", or leave it out of a bundle that calls no ` +
        `host outside the cluster (ADR-0078 §10)`,
    ];
  }
  return placedAt(checkableBundle(bundle)).filter(({ kind }) => kind === "microvm").map(({ at }) =>
    `${said}, and ${at}. A guest there has the channels its connections name and no other network, so each of those ` +
      `calls would fail. What gives a guest a way out is ley-line-open's broker (ley-line-open-e2c5ce), which no launch ` +
      `plan names yet (ADR-0078 §10)`);
}

/**
 * Refuse a cluster in which a bundle declares a way out that its placement
 * does not give, or whose gateway calls out and does not say so, naming each.
 *
 * The gateway calls out for its vault alone (ADR-0082): the upstream of each
 * service it declares. A gateway that is no bundle's, as on Cloudflare, has
 * its way out from its platform.
 *
 * A bundle whose connection names the cluster's API server declares it too. The
 * policy on what a bundle's pods may call admits pods, and that server is none.
 *
 * @param {object} cluster validated (the parseTomlToCluster shape)
 */
export function assertOutside(cluster) {
  const problems = cluster.bundles.flatMap(outsideProblems);
  const host = gatewayHost(cluster);
  const services = (cluster.gateway?.vaultProxyServices ?? []).map((service) => JSON.stringify(service.name));
  if (host !== null && services.length > 0 && (host.kind.external.outside ?? "") === "") {
    problems.push(
      `bundle ${JSON.stringify(host.name)} runs the gateway, which calls the upstream of each service of its vault ` +
        `(${services.join(", ")}), a host outside the cluster, and it does not declare that it calls any. Write ` +
        `outside = "${ANY_HOST}" in its [bundles.external] table (ADR-0078 §10)`,
    );
  }
  const byName = new Map(cluster.bundles.map((b) => [b.name, b]));
  for (const c of cluster.connections ?? []) {
    const from = dialerOf(c, byName);
    if (callsOutside(byName.get(from))) continue;
    for (const { env, kubernetesService } of c.targets.filter((t) => isApiServer(t.kubernetesService))) {
      problems.push(
        `connection ${JSON.stringify(c.name)} (from ${JSON.stringify(c.from)}) env ${JSON.stringify(env)} reaches ` +
          `${serviceLabel(kubernetesService)}, the cluster's own API server, whose address is no pod's. The NetworkPolicy on what ` +
          `a bundle's pods may call admits pods alone, so a bundle that calls that server declares that it calls hosts outside the ` +
          `cluster. Write outside = "${ANY_HOST}" in the [bundles.external] table of ${JSON.stringify(from)} (ADR-0078 §10)`,
      );
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
}
