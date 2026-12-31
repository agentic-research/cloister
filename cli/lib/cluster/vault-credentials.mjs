// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault-credentials — whether the vault of the gateway a cluster renders has a
// credential for each service that is used: one that admits callers, or one a
// backend has make its requests (ADR-0092).
//
// A service names the binding that holds its credential, and the bundle that
// runs the gateway declares that binding as a secret, which its placement sets
// (ADR-0058, amended 2026-12-29). Without either, the vault refuses every call
// of the service. That is no fault in the declaration, since a service may be
// declared before its key is given, so a command that renders a cluster or
// starts one says it, and refuses nothing.

import { gatewayHost } from "./gateway-host.mjs";
import { gatewayValueRows } from "./hosts.mjs";

/**
 * What the operator of `cluster` is told of each service of the vault's that
 * is used and has no credential, a sentence each. Of a service that names its
 * binding in a cluster no bundle of which runs the gateway, nothing: its secret
 * is given where the gateway runs.
 *
 * @param {object} cluster the parsed cluster.toml
 * @returns {string[]}
 */
export function servicesWithNoCredential(cluster) {
  const host = gatewayHost(cluster);
  const backends = (cluster.routes ?? []).flatMap(({ kind }) => kind.mcp?.backends ?? []);
  return (cluster.gateway?.vaultProxyServices ?? [])
    .flatMap(({ name, credentialBinding, defaultAllowedSubs }) => {
      const askers = backends.filter(({ kind }) => kind.mcpProxy?.vaultService === name).map((backend) => `"${backend.name}"`);
      const uses = [
        ...(defaultAllowedSubs.length === 0 ? [] : ["admits callers"]),
        ...(askers.length === 0 ? [] : [`makes the requests of ${askers.length === 1 ? "backend" : "backends"} ${askers.join(", ")}`]),
      ];
      if (uses.length === 0) return [];
      let lacks;
      if (credentialBinding === "") {
        lacks = `it names no credentialBinding, the binding that holds its key`;
      } else if (host !== null && !gatewayValueRows(host).some((row) => row.name === credentialBinding)) {
        lacks = `"${host.name}" declares no env row ${credentialBinding}, the secret that holds its key`;
      } else {
        return [];
      }
      return [`vault service "${name}" ${uses.join(" and ")}${uses.length === 1 ? "" : ","} and has no credential, so the vault refuses each of its calls: ${lacks} (ADR-0058)`];
    });
}
