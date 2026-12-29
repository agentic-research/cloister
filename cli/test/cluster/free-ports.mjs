// SPDX-License-Identifier: AGPL-3.0-or-later
//
// TCP ports of a test's own, for a program or a server it tells where to listen,
// and an address of this host beside its loopback's own, for tests of where a
// server listens.
//
// Test files run side by side, so a port is no test's for being free when it is
// asked about. One that a server got by asking for port 0 may be the next one's
// that asks, once that server has closed, and one that is free at an address may
// be held at another: each has failed a test in CI for a reason it was not
// testing. So a port from here is leased, as Google's portserver leases one: it
// is of a range the system gives no server that asks for any port, and no other
// test file is given it while this one runs.

import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";

import { addressInUse } from "../../lib/ports.mjs";

/**
 * The ports a test is given, beneath those a system gives a server that asks
 * for any: Linux gives them from 32768 on, and macOS from 49152, unless the
 * machine is told otherwise.
 */
export const FIRST = 20_000;
export const LAST = 29_999;

/** What holds this process's leases: UDP sockets, bound until it ends. */
const leases = [];

/**
 * Whether `port` is leased to this process by this call. The lease is a UDP
 * socket of the port's number: the system lets one process have it, and takes
 * it back when that ends, however it ends.
 */
const leased = (/** @type {number} */ port) => new Promise((/** @type {(is: boolean) => void} */ resolve, reject) => {
  const socket = createSocket("udp4");
  socket.once("error", (error) => {
    socket.close();
    if (error.code === "EADDRINUSE") resolve(false);
    else reject(error);
  });
  socket.bind({ address: "127.0.0.1", port }, () => {
    leases.push(socket.unref());
    resolve(true);
  });
});

/** Whether this call makes `port` this process's own: no process had it, and nothing listens on it. */
export const takes = async (/** @type {number} */ port) => await leased(port) && await addressInUse(port) === null;

/** `n` ports of this process's own, until it ends. */
export async function freePorts(/** @type {number} */ n) {
  const ports = [];
  for (let asked = FIRST; ports.length < n; asked += 1) {
    if (asked > LAST) throw new Error(`no ${n} ports of ${FIRST}-${LAST} were free, of as many asked about`);
    const port = randomInt(FIRST, LAST + 1);
    if (await takes(port)) ports.push(port);
  }
  return ports;
}

/** A port of this process's own, until it ends. */
export async function freePort() {
  const [port] = await freePorts(1);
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
