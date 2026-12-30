// SPDX-License-Identifier: AGPL-3.0-or-later
//
// vault-credentials — whether the vault of the gateway a cluster renders has a
// credential for each service that admits callers.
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
 * admits callers and has no credential for them, a sentence each. Of a service
 * that names its binding in a cluster no bundle of which runs the gateway,
 * nothing: its secret is given where the gateway runs.
 *
 * @param {object} cluster the parsed cluster.toml
 * @returns {string[]}
 */
export function servicesWithNoCredential(cluster) {
  const host = gatewayHost(cluster);
  return (cluster.gateway?.vaultProxyServices ?? [])
    .filter((service) => service.defaultAllowedSubs.length > 0)
    .flatMap(({ name, credentialBinding }) => {
      let lacks;
      if (credentialBinding === "") {
        lacks = `it names no credentialBinding, the binding that holds its key`;
      } else if (host !== null && !gatewayValueRows(host).some((row) => row.name === credentialBinding)) {
        lacks = `"${host.name}" declares no env row ${credentialBinding}, the secret that holds its key`;
      } else {
        return [];
      }
      return [`vault service "${name}" admits callers and has no credential, so the vault refuses each of its calls: ${lacks} (ADR-0058)`];
    });
}
