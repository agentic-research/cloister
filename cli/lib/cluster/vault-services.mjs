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

/** @typedef {{backends: string[], inputs: string[]}} Asking the names of the backends and the inputs that name one service */

/**
 * The services that make a backend's requests (ADR-0092), in the declaration's
 * order, each with what names it in cluster.toml: a backend declared there, or
 * an input, whose backends the lock has.
 *
 * @param {Pick<Cluster, "routes" | "gateway" | "inputs">} cluster
 * @returns {(Asking & {service: VaultProxyService})[]}
 */
export function backendServices(cluster) {
  const declared = cluster.routes.flatMap(({ kind }) => ("mcp" in kind ? kind.mcp.backends : []));
  return cluster.gateway.vaultProxyServices.flatMap((service) => {
    const backends = declared.filter(({ kind }) => "mcpProxy" in kind && kind.mcpProxy.vaultService === service.name).map(({ name }) => name);
    const inputs = cluster.inputs.filter(({ vaultService }) => vaultService === service.name).map(({ name }) => name);
    return backends.length + inputs.length === 0 ? [] : [{ service, backends, inputs }];
  });
}

/**
 * What a service does for what names it, as the operator is told it.
 *
 * @param {Asking} asking one name at least
 */
export function makesRequestsOf({ backends, inputs }) {
  const said = (/** @type {string} */ what, /** @type {string[]} */ names) =>
    (names.length === 0 ? [] : [`${what}${names.length === 1 ? "" : "s"} ${names.map((name) => `"${name}"`).join(", ")}`]);
  return `makes the requests of ${[...said("backend", backends), ...said("input", inputs)].join(" and ")}`;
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
