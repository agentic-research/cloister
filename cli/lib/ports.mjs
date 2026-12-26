// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/ports.mjs: whether something holds a TCP port on this machine, asked
// of the kernel by binding the port and letting it go, as the server that is to
// listen there will.
//
// A server binds a port at an address, and one that listens at a loopback
// address holds the port there alone. On Linux a wildcard bind is refused beside
// it, and it beside a wildcard one; on macOS neither is (Node sets
// SO_REUSEADDR), and one of the two servers takes the other's clients. So a port
// is asked about at the loopback and the wildcard address of each IP version.
//
// The answer is about the moment it is asked. A port taken since is refused by
// the server that binds it, which is why each process cloister starts is named
// its port.

import { createServer as netCreateServer } from "node:net";

/**
 * The addresses a port is asked about at. A loopback one comes first, so that
 * the answer says where: a wildcard bind is refused beside any listener.
 */
const HOSTS = Object.freeze(["127.0.0.1", "0.0.0.0", "::1", "::"]);

/** What a bind of an IPv6 address answers on a machine that has none. */
const NO_IPV6 = Object.freeze(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/**
 * What binding the address is refused with, or null once it is bound and let
 * go. A client that connects in between is closed: a connection would keep the
 * port from being let go.
 */
const refusal = (/** @type {typeof netCreateServer} */ createServer, /** @type {{host: string, port: number}} */ address) =>
  new Promise((/** @type {(refused: (Error & {code?: string}) | null) => void} */ resolve) => {
    const server = createServer((client) => client.destroy());
    server.once("error", resolve);
    server.listen({ host: address.host, port: address.port }, () => server.close(() => resolve(null)));
  });

/**
 * The address something holds `port` at, as `127.0.0.1:8787` or `[::1]:8787`,
 * or null where nothing holds it. It throws where a bind is refused for another
 * reason, as that of a port below 1024 is for a user who may not bind one: such
 * a port is not known to be free.
 *
 * @param {number} port
 * @param {{createServer?: typeof netCreateServer}} [deps]
 * @returns {Promise<string | null>}
 */
export async function addressInUse(port, { createServer = netCreateServer } = {}) {
  for (const host of HOSTS) {
    const refused = await refusal(createServer, { host, port });
    if (refused === null) continue;
    const v6 = host.includes(":");
    if (refused.code === "EADDRINUSE") return v6 ? `[${host}]:${port}` : `${host}:${port}`;
    if (v6 && NO_IPV6.includes(refused.code ?? "")) continue;
    throw new Error(`could not tell whether port ${port} is free: ${refused.message}`, { cause: refused });
  }
  return null;
}
