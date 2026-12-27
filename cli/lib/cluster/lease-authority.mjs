// SPDX-License-Identifier: AGPL-3.0-or-later
//
// lease-authority — whether the gateway a cluster renders can check a lease.
//
// The gateway checks a lease under the key it pins, INTERLACE_ROOT_PUBKEY,
// with the CA bundle it asks notme for through the service NOTME
// (src/storage/ca-bundle-source.ts). Without either it refuses every request
// that needs a lease (ADR-0053). That is no fault in the declaration: a new
// cluster's notme makes its key when it first runs, so its first start has
// none. So a command that renders a cluster or starts one says it, and
// refuses nothing (ADR-0053, amended 2026-12-27).

import { routeAnswerers } from "../../../src/manifest/route-claims.ts";
import { ed25519PublicKeyBytes } from "../../../src/wire/public-key.ts";
import { envSource } from "./connections.mjs";
import { clusterServices } from "./gateway-config.mjs";
import { GATEWAY_WORKER, gatewayHost } from "./gateway-host.mjs";
import { gatewayValueRows } from "./hosts.mjs";

const KEY = "INTERLACE_ROOT_PUBKEY";
const GUIDE =
  "https://github.com/agentic-research/cloister/blob/main/docs/deployment/cluster-in-a-pod.md#ca-bundle-unavailable-503-from-mcp";

/**
 * Where the gateway of `declaration` asks for a lease: the path of each route
 * that does, or, of one mounted at the root, the path of its claim.
 *
 * @param {object} declaration gateway/gateway.json, parsed
 * @returns {string[]}
 */
const leasedPaths = (declaration) => [
  ...new Set(
    (declaration.routes ?? []).flatMap((route) =>
      routeAnswerers(route)
        .flatMap(({ claims }) => claims)
        .filter(({ leased }) => leased)
        .map(({ pathname }) => (route.path === "/" ? pathname : route.path)),
    ),
  ),
];

/** What is wrong with the key `host` gives its gateway, or undefined. */
function keyProblem(host) {
  const row = gatewayValueRows(host).find(({ name }) => name === KEY);
  const secret = row !== undefined && envSource(row) === "secret";
  if (!secret && (row?.value ?? "") === "") return `"${host.name}" declares no ${KEY}, the public key of the authority that signs its leases`;
  if (secret) return undefined;
  try {
    ed25519PublicKeyBytes(row.value, KEY);
    return undefined;
  } catch (error) {
    if (error instanceof RangeError) return `"${host.name}" declares a key it cannot read: ${error.message}`;
    throw error;
  }
}

/**
 * What the operator of `cluster` is told when its gateway can check no lease:
 * where it asks for one, what it lacks, and where the guide says how it is
 * given. Null when it lacks nothing, when no route of `declaration` asks for a
 * lease, and when no bundle of the cluster runs the gateway, whose settings
 * are then given where it runs. A key given as a secret is one: what it holds
 * is not read here.
 *
 * @param {object} cluster the parsed cluster.toml
 * @param {object} declaration the gateway.json it renders, parsed
 * @returns {string | null}
 */
export function noLeaseAdmitted(cluster, declaration) {
  const host = gatewayHost(cluster);
  const paths = leasedPaths(declaration);
  if (host === null || paths.length === 0) return null;
  const lacks = [
    keyProblem(host),
    clusterServices(cluster, GATEWAY_WORKER).some(({ name }) => name === "NOTME")
      ? undefined
      : `the cluster gives it no NOTME, the service it asks for that authority's certificates`,
  ].filter((lack) => lack !== undefined);
  if (lacks.length === 0) return null;
  return `the gateway refuses every request that needs a lease (${paths.join(", ")}): ${lacks.join(", and ")}. See ${GUIDE} (ADR-0053)`;
}
