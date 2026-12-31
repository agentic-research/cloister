// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The relay that presents a port its program serves on loopback alone
// (ADR-0091).
//
// A container is reached over its networks at its own address, never at its
// loopback. So compose runs one more container for each such port: workerd,
// with a config of one socket and the one server behind it (relay.capnp, which
// the gateway's image carries). It listens at the port's number on every
// address of the bundle's network namespace, and hands each request to the
// program on loopback, at the number the placement told it (`relayedPorts`,
// connections.mjs).
//
// The first relay's container holds the namespace, and is on the bundle's
// networks under the bundle's name. The bundle's container joins it, so a
// program that ends and is started again is reached as before.

import { BUNDLE_LABEL } from "./compose-containers.mjs";
import { ComposeMap, quoted } from "./compose-file.mjs";
import { heldTo } from "./compose-privileges.mjs";
import { EVERY_ADDRESS, LOOPBACK } from "./connections.mjs";
import { GATEWAY_IMPORT_PATH } from "./gateway-host.mjs";
import { rightsKept } from "./privileges.mjs";

/** Where the gateway's image carries the config a relay runs. */
export const RELAY_CONFIG = `${GATEWAY_IMPORT_PATH}/cloister/relay.capnp`;

/**
 * The compose service of one relay: `image`, the one the gateway's host runs,
 * started with the config that image carries, whose socket is `port` and whose
 * server is `program`. Compose gives both addresses, as it gives the gateway's
 * host the addresses of its bindings (ADR-0075 §14). Its labels name the
 * bundle it is a container of, as that bundle's own does, and the port it
 * presents. It keeps none of root's rights but the one its port asks for
 * (ADR-0078 §11).
 *
 * @param {{name: string, port: number, program: number}} relay a row of `relayedPorts`
 * @param {string} bundle
 * @param {string} image
 */
export function relayService({ name, port, program }, bundle, image) {
  const service = new ComposeMap()
    .set("image", image)
    .set("pull_policy", "never")
    .set("labels", [
      quoted(`${BUNDLE_LABEL}=${bundle}`),
      quoted(`cloister.relay=${name}`),
      quoted(`cloister.description=${image} — presents port "${name}" of "${bundle}", which its program serves on loopback alone (ADR-0091)`),
    ]);
  return heldTo(service, rightsKept({ root: false, ports: [port] }))
    .set("command", ["serve", RELAY_CONFIG, `--socket-addr=port=${EVERY_ADDRESS}:${port}`, `--external-addr=program=${LOOPBACK}:${program}`].map(quoted));
}
