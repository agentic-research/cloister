// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/workerd-no-network.mjs — the global outbound of a Worker
// that is given no network (ADR-0013, 2026-12-05 amendment).
//
// workerd sends what a Worker requests without a binding (fetch(), a
// WebSocket, a TCP connect()) to the service its `globalOutbound` names. The
// schema names "internet" for a Worker that sets none, so no Worker is
// without one, and holding a Worker to no network means naming a service
// that carries none.
//
// A `network` service does not, whatever its `allow` list. workerd looks a
// hostname up before it applies the list ("these rules are used to filter the
// addresses returned by the lookup", workerd.capnp), so a Worker sent to one
// that allows nothing still hands names of its choosing to the host's
// resolver. A Worker does: workerd gives it the request and resolves nothing.
//
// This module is that Worker, as one entry of a workerd config's `services`.
// It answers every request itself, and exports no connect handler, so a TCP
// connect() to it fails. Its own global outbound is itself. Its module is
// inline text, so the entry needs no file beside the config.
//
// The emitter writes the entry into every config (workerd-bindings.mjs), so a
// config declares none by hand, and lint:bundle-isolation Inv 16 (a) refuses
// one that does. Inv 1 accepts no other global outbound on a cluster-tier
// Worker. lint/test/workerd-global-outbound.test.mjs runs workerd on it.

/** The service's name. The entry's own `globalOutbound` names it, so it is part of what the entry is. */
export const NO_NETWORK_SERVICE = "no-network";

/** What the Worker answers every request with. */
export const NO_NETWORK_STATUS = 403;
export const NO_NETWORK_BODY = "This Worker has no network. It reaches a peer through a binding its bundle declares.";

/** The Worker's one module. */
export const NO_NETWORK_MODULE = `// The global outbound of a Worker that is given no network (ADR-0013).
// Written by cloister, from cli/lib/cluster/workerd-no-network.mjs.
export default {
  fetch() {
    return new Response(${JSON.stringify(NO_NETWORK_BODY)}, { status: ${NO_NETWORK_STATUS} });
  },
};
`;

const MODULE_NAME = "no-network.js";
// Any date workerd supports: the module uses nothing a compatibility date changes.
const COMPATIBILITY_DATE = "2025-01-01";

/**
 * `text` as a Cap'n Proto string literal, for a workerd config written as
 * text. Only printable ASCII and newlines are written, for which JSON's
 * escapes (\n, \", \\) are Cap'n Proto's too.
 *
 * @param {string} text
 * @returns {string}
 */
export function capnpString(text) {
  const other = /[^\x20-\x7e\n]/.exec(text);
  if (other) {
    throw new Error(
      `workerd config: ${JSON.stringify(text)} holds ${JSON.stringify(other[0])} at offset ${other.index}. ` +
        `It is written into a workerd config as a string literal, and only printable ASCII and newlines are known to read back unchanged`,
    );
  }
  return JSON.stringify(text);
}

/**
 * The service, as a Cap'n Proto value of workerd's `Service`.
 *
 * @param {string} [indent] what each line after the first starts with
 * @returns {string}
 */
export function noNetworkServiceValue(indent = "") {
  return [
    `( name = "${NO_NETWORK_SERVICE}",`,
    `${indent}  worker = (`,
    `${indent}    compatibilityDate = "${COMPATIBILITY_DATE}",`,
    `${indent}    modules = [ ( name = "${MODULE_NAME}", esModule = ${capnpString(NO_NETWORK_MODULE)} ) ],`,
    `${indent}    globalOutbound = "${NO_NETWORK_SERVICE}",`,
    `${indent}  ),`,
    `${indent})`,
  ].join("\n");
}

/**
 * The service, as the lines of an entry of a config's `services` list.
 *
 * @param {string} [indent] what each line starts with
 * @returns {string[]}
 */
export function noNetworkServiceLines(indent = "") {
  return [
    `${indent}# The global outbound of each Worker that is given no network (ADR-0013).`,
    `${indent}# Written by cli/lib/cluster/workerd-no-network.mjs, into every config.`,
    ...`${indent}${noNetworkServiceValue(indent)},`.split("\n"),
  ];
}
