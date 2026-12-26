// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the harness shim's tests start one with: an identity made for the run,
// and servers on loopback.

/**
 * An identity made for this run, and the public key its signatures verify
 * under: a key pair generated here, and a certificate that is not one. Nothing
 * these tests stand up verifies the chain, only a signature.
 */
export async function runIdentity() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    identity: { certB64: "Y2VydA", privSeedB64: jwk.d, pubKeyB64: jwk.x },
    publicKey: pair.publicKey,
  };
}

/**
 * Listen on an ephemeral loopback port, and say which.
 *
 * @param {import("node:net").Server} server
 */
export async function listening(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

/**
 * Close `server`, with each connection it still has, so that a test that
 * failed ends too.
 *
 * @param {import("node:http").Server} server
 */
export function closed(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
