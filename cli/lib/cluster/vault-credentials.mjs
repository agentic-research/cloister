// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault-credentials — whether the vault of the gateway a cluster renders has a
// credential for each service that is used: one that admits callers, or one
// that makes a backend's requests (ADR-0092).
//
// The bundle that runs the gateway declares the binding a service names as a
// secret, which its placement sets (ADR-0058, amended 2026-12-29). A command
// that renders a cluster or starts one says where it does not
// (./vault-services.mjs).

import { gatewayHost } from "./gateway-host.mjs";
import { gatewayValueRows } from "./hosts.mjs";
import { backendServices, makesRequestsOf, withNoCredential } from "./vault-services.mjs";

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
  const lacks = (binding) => (host === null || gatewayValueRows(host).some((row) => row.name === binding) ? null
    : `"${host.name}" declares no env row ${binding}, the secret that holds its key`);
  const asked = new Map(backendServices(cluster).map(({ service, backends }) => [service, backends]));
  return cluster.gateway.vaultProxyServices.flatMap((service) => {
    const uses = [
      ...(service.defaultAllowedSubs.length === 0 ? [] : ["admits callers"]),
      ...(asked.has(service) ? [makesRequestsOf(asked.get(service))] : []),
    ];
    return uses.length === 0 ? [] : withNoCredential(service, uses, lacks);
  });
}
