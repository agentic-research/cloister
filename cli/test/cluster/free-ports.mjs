// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Loopback TCP ports nothing listens on, for tests that publish real ports, and
// an address of this host beside its loopback's own, for tests of where a server
// listens.
//
// Each port comes from binding port 0. Ports taken one at a time, each released
// before the next is taken, can come back equal, and two "free" ports that are
// one port fail a test for a reason it is not testing (a busy-port check named
// the wrong bundle in CI). So every port is held until all of them are chosen.

import { createServer } from "node:net";
import { networkInterfaces } from "node:os";

/** `n` distinct ports on `host` that nothing listens on now. */
export async function freePorts(n, host = "127.0.0.1") {
  const servers = Array.from({ length: n }, () => createServer());
  try {
    await Promise.all(servers.map((s) => new Promise((resolve, reject) => {
      s.once("error", reject);
      s.listen({ host, port: 0 }, resolve);
    })));
    return servers.map((s) => s.address().port);
  } finally {
    await Promise.all(servers.map((s) => new Promise((resolve) => (s.listening ? s.close(resolve) : resolve()))));
  }
}

/** One port on `host` that nothing listens on now. */
export async function freePort(host = "127.0.0.1") {
  const [port] = await freePorts(1, host);
  return port;
}

/**
 * An address of this host that is not 127.0.0.1 and that a server may listen
 * at: another of its loopback's, or a network's. Null where it has none, so
 * nothing could show that a server listens at 127.0.0.1 alone.
 */
export async function anotherAddress() {
  const networks = Object.values(networkInterfaces()).flat().filter((a) => a.family === "IPv4" && !a.internal);
  for (const host of ["127.0.0.2", ...networks.map((a) => a.address)]) {
    const server = createServer();
    const listens = await new Promise((said) => {
      server.once("error", () => said(false));
      server.listen({ host, port: 0 }, () => said(true));
    });
    if (!listens) continue;
    await new Promise((closed) => server.close(closed));
    return host;
  }
  return null;
}
