// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the harness shim's tests start one with: an identity made for the run,
// and servers on loopback; and how they send it a request, and read what
// arrives, line by line.

import { once } from "node:events";
import { createServer, request } from "node:http";
import { setImmediate as turn } from "node:timers/promises";

import { createShimServer, HARNESS_SURFACES } from "../../../src/harness-shim/index.ts";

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

/**
 * The lines of a message's header section, in their order, by lowercase name.
 *
 * @param {import("node:http").IncomingMessage} message
 * @returns {Array<[string, string]>}
 */
export function linesOf({ rawHeaders }) {
  return Array.from({ length: rawHeaders.length / 2 }, (_, at) => [rawHeaders[2 * at].toLowerCase(), rawHeaders[2 * at + 1]]);
}

/**
 * Whether the lease a request arrived with signs it: Ed25519 by the identity's
 * key, over the method, the URL the gateway received, the lease's time and
 * nonce, each ended by an LF, and then the body (interlace-spec 0.1.0 §3.2),
 * written here from the request as it arrived.
 *
 * @param {CryptoKey} publicKey
 * @param {string} origin  the gateway's
 * @param {{ method: string, url: string, headers: import("node:http").IncomingHttpHeaders, body: Uint8Array }} arrived
 */
export function signedByItsLease(publicKey, origin, { method, url, headers, body }) {
  const head = new TextEncoder().encode(`${method}\n${origin}${url}\n${headers["x-signet-ts"]}\n${headers["x-signet-nonce"]}\n`);
  const signature = Buffer.from(String(headers["x-signet-sig"]), "base64url");
  return crypto.subtle.verify("Ed25519", publicKey, signature, new Uint8Array([...head, ...body]));
}

/**
 * A server in the gateway's place, for the test.
 *
 * @param {import("node:test").TestContext} t
 * @param {import("node:http").RequestListener} answer
 * @param {import("node:http").ServerOptions} [options]
 */
export async function gatewayAnswering(t, answer, options = {}) {
  const gateway = createServer(options, answer);
  const origin = `http://127.0.0.1:${await listening(gateway)}`;
  t.after(() => closed(gateway));
  return { gateway, origin };
}

/**
 * A shim before the gateway at `cloisterBaseUrl`, for the test: each line it
 * says on stderr, how often it asks for a certificate, and the public key what
 * it signs verifies under.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} cloisterBaseUrl
 * @param {Partial<import("../../../src/harness-shim/index.ts").ShimConfig>} [config]
 */
export async function shimBefore(t, cloisterBaseUrl, config = {}) {
  const { identity, publicKey } = await runIdentity();
  const asked = { count: 0 };
  const shim = createShimServer(
    { port: 0, cloisterBaseUrl, surfaces: HARNESS_SURFACES, preserveAuth: false, receipts: null, receiptLog: null, ...config },
    () => {
      asked.count += 1;
      return identity;
    },
  );
  const port = await listening(shim);
  t.after(() => closed(shim));
  /** @type {string[]} */
  const said = [];
  t.mock.method(console, "error", (/** @type {string} */ line) => said.push(line));
  return { shim, port, said, asked, publicKey };
}

/**
 * A request to the shim at `port`, sent as it is written here, on a connection
 * of its own.
 *
 * @param {number} port
 * @param {{ method: string, path: string, lines?: Array<[string, string]>, content?: string | Uint8Array }} message
 */
export function askingShim(port, { method, path, lines = [], content = "" }) {
  return request({
    host: "127.0.0.1",
    port,
    method,
    path,
    headers: [["Host", `127.0.0.1:${port}`], ...lines].flat(),
    agent: false,
  }).end(content);
}

/**
 * The answer to `req`, once its head has arrived.
 *
 * @param {import("node:http").ClientRequest} req
 * @returns {Promise<import("node:http").IncomingMessage>}
 */
export async function answerTo(req) {
  const [answer] = await once(req, "response");
  return answer;
}

/** Resolves once the shim has done, and said, what it does of a connection that has just ended. */
export async function settled() {
  for (let turns = 0; turns < 5; turns += 1) await turn();
}
