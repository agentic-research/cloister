// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault-services — which services of the vault's make a backend's requests, and
// what an operator is told of a service that has no credential.
//
// A service names the binding that holds its credential (ADR-0058, amended
// 2026-12-29). What gives a gateway that binding's value is its caller's to say
// here: the bundle that runs the gateway in a cluster (./vault-credentials.mjs),
// and `.env.local` in a run (../harness/launch.mjs). Given none, the vault
// refuses every call of the service. That is no fault in the declaration, since
// a service may be declared before its key is given, so an operator is told it,
// and nothing is refused.
//
// It imports types alone: the harness's strict type check
// (cli/lib/harness/tsconfig.json) reads each module the harness imports, and
// holds none of those beside this one.

/** @typedef {import("../../../src/generated/cluster.zod.ts").Cluster} Cluster */
/** @typedef {import("../../../src/generated/cluster.zod.ts").VaultProxyService} VaultProxyService */

/**
 * The services that make a backend's requests (ADR-0092), in the declaration's
 * order, each with the names of the backends it makes them for.
 *
 * @param {Pick<Cluster, "routes" | "gateway">} cluster
 * @returns {{service: VaultProxyService, backends: string[]}[]}
 */
export function backendServices(cluster) {
  const backends = cluster.routes.flatMap(({ kind }) => ("mcp" in kind ? kind.mcp.backends : []));
  return cluster.gateway.vaultProxyServices.flatMap((service) => {
    const asking = backends.filter(({ kind }) => "mcpProxy" in kind && kind.mcpProxy.vaultService === service.name);
    return asking.length === 0 ? [] : [{ service, backends: asking.map(({ name }) => name) }];
  });
}

/**
 * What a service does for `backends`, as the operator is told it.
 *
 * @param {string[]} backends their names, one at least
 */
export function makesRequestsOf(backends) {
  return `makes the requests of ${backends.length === 1 ? "backend" : "backends"} ${backends.map((name) => `"${name}"`).join(", ")}`;
}

/**
 * What the operator is told of a service that is used, in one sentence, where
 * the gateway has no credential for it. Nothing where it has one.
 *
 * @param {VaultProxyService} service
 * @param {string[]} uses what it is used for, one at least
 * @param {(binding: string) => string | null} lacks why the gateway is given no
 *   value for a binding, or null where it is given one
 * @returns {string[]}
 */
export function withNoCredential({ name, credentialBinding }, uses, lacks) {
  const why = credentialBinding === "" ? "it names no credentialBinding, the binding that holds its key" : lacks(credentialBinding);
  if (why === null) return [];
  return [`vault service "${name}" ${uses.join(" and ")}${uses.length === 1 ? "" : ","} and has no credential, so the vault refuses each of its calls: ${why} (ADR-0058)`];
}
