// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A run's receipt signer (ADR-0042, amended 2026-12-23). A run's gateway
// trusts the run's authority, whose master this process holds and cannot
// export (./dev-authority.mjs), so the run signs its gateway's receipts, as
// notme signs a deployed gateway's, by notme's contract read over HTTP
// (`httpReceiptSigner`, src/wire/receipt-delegated-signer.ts):
//
//   GET  /receipt-facts  → 200 {actorFp, epoch}, the facts a commitment carries
//   POST /sign-receipt   → 200 {signature, epoch}, or 422 {code, message}
//
// It listens on the host's loopback address, at a port the system gives it,
// which only the host's processes reach, as ADR-0019's helper does, and
// answers a request only when it carries the run's token as a bearer
// credential (RFC 6750 §2.1). A request without it is answered 401 before
// anything else of it is read. The token is 32 random
// bytes made for the run, in hex, which the run writes in the file the
// gateway is given and only the operator reads (`runVariables`,
// ./launch.mjs). A confined harness dials one loopback port, the shim's, so
// it reaches neither.
//
// A commitment is at most 64 KiB, the bound ADR-0019 sets on a request to its
// helper (req. 3). A request must arrive whole within 5 s of its start, and a
// connection that sends none is ended 5 s after it opens: a commitment is some
// hundred bytes sent over loopback. ADR-0019 also bounds its helper's
// signature, at 5 s (req. 4), for the keystore the helper may unlock; this
// master is in the process's memory, so its signature waits on nothing. Every
// answer closes its connection, so the gateway never sends a request on a
// connection the signer is closing, and no body sent with a refused request is
// read.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { MIMEType } from "node:util";
import { base64UrlEncode } from "../../../src/wire/base64.ts";
import {
  COMMITMENT_MEDIA_TYPE,
  RECEIPT_FACTS_PATH,
  REFUSED_COMMITMENT_STATUS,
  SIGN_RECEIPT_PATH,
} from "../../../src/wire/receipt-delegated-signer.ts";

/** The most bytes a commitment the signer reads may hold: ADR-0019's bound on a request to its helper. */
export const MAX_COMMITMENT_BYTES = 64 * 1024;

/**
 * How long the signer waits for a request's headers and for the whole
 * request, from its start, and for the first byte of one on a connection
 * that has sent none (Node's `headersTimeout` and `requestTimeout`).
 */
export const REQUEST_TIMEOUT_MS = 5_000;

/**
 * How often the server ends what has waited past REQUEST_TIMEOUT_MS. Node
 * looks for one on an interval, every 30 s unless told
 * (`connectionsCheckingInterval`), so without this the bound held only to
 * the next look.
 */
export const TIMEOUT_CHECK_INTERVAL_MS = 1_000;

/** The method each path answers. */
const ROUTES = new Map([
  [RECEIPT_FACTS_PATH, "GET"],
  [SIGN_RECEIPT_PATH, "POST"],
]);

/**
 * A run's receipt signer, listening.
 *
 * @typedef {object} ReceiptSignerServer
 * @property {string} origin  `http://127.0.0.1:<port>`, where it listens
 * @property {string} token  the bearer token it answers, which the gateway is given
 * @property {() => Promise<void>} close  stop listening and close every connection
 */

/**
 * Serve `authority`'s receipt signer on the host's loopback address.
 *
 * The server holds no process open: a run ends when what it started ends,
 * and stops the signer as it does (`closeReceiptSigner`, ./launch.mjs).
 *
 * @param {Pick<import("./dev-authority.mjs").DevAuthority, "actorFp" | "epoch" | "signReceipt">} authority
 * @param {{log?: (line: string) => void}} [options]  `log` is told of a request the signer could not answer
 * @returns {Promise<ReceiptSignerServer>}
 */
export async function serveReceiptSigner(authority, { log = () => {} } = {}) {
  const token = randomBytes(32).toString("hex");
  const expected = TEXT.encode(token);
  const server = createServer(
    {
      requestTimeout: REQUEST_TIMEOUT_MS,
      headersTimeout: REQUEST_TIMEOUT_MS,
      connectionsCheckingInterval: TIMEOUT_CHECK_INTERVAL_MS,
    },
    (request, response) => {
      answer(request, response).catch((error) => {
        log(`cloister — the run's receipt signer could not answer: ${error instanceof Error ? error.name : "a failure"}`);
        if (response.headersSent) response.destroy();
        else refuse(response, 500, "signer_failure");
      });
    },
  );

  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   */
  async function answer(request, response) {
    if (!holdsToken(header(request, "authorization"), expected)) {
      refuse(response, 401, "unauthorized", { "www-authenticate": "Bearer" });
      return;
    }
    const path = request.url ?? "";
    const method = ROUTES.get(path);
    if (method === undefined) {
      refuse(response, 404, "not_found");
      return;
    }
    if (request.method !== method) {
      refuse(response, 405, "method_not_allowed", { allow: method });
      return;
    }
    if (path === RECEIPT_FACTS_PATH) {
      json(response, 200, { actorFp: base64UrlEncode(authority.actorFp), epoch: authority.epoch });
      return;
    }
    if (!isCommitmentType(header(request, "content-type"))) {
      refuse(response, 415, "unsupported_media_type", { accept: COMMITMENT_MEDIA_TYPE });
      return;
    }
    const commitment = await boundedBody(request, MAX_COMMITMENT_BYTES);
    if (commitment === ENDED) {
      // Its connection is gone, so there is no one to answer.
      log("cloister — a request to the run's receipt signer ended before its body was whole.");
      return;
    }
    if (commitment === null) {
      refuse(response, 413, "payload_too_large");
      return;
    }
    const signed = await authority.signReceipt(commitment);
    if (signed.ok) {
      json(response, 200, { signature: base64UrlEncode(signed.signature), epoch: signed.epoch });
    } else {
      json(response, REFUSED_COMMITMENT_STATUS, { code: signed.code, message: signed.message });
    }
  }

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", rejectListen);
      resolveListen(undefined);
    });
  });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("the run's receipt signer has no TCP address");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    token,
    close: () => new Promise((resolveClose) => {
      server.close(() => resolveClose(undefined));
      server.closeAllConnections();
    }),
  };
}

const TEXT = new TextEncoder();

/**
 * The value of `request`'s header `name`, which Node gives as one text for
 * every header the signer reads (it keeps the first of a repeated one).
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {string} name
 */
function header(request, name) {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Whether `authorization` is the run's credential: the scheme `Bearer`, in
 * any case, one or more spaces, and the run's token (RFC 6750 §2.1; RFC 9110
 * §11.1 and §11.6.2), the token compared in constant time. The `i` flag
 * folds ASCII letters alone, as the scheme's case is ASCII's.
 *
 * @param {string | undefined} authorization
 * @param {Uint8Array} expected  the token's bytes
 */
function holdsToken(authorization, expected) {
  const credentials = authorization === undefined ? null : /^bearer +(.+)$/i.exec(authorization);
  if (credentials === null) return false;
  const presented = TEXT.encode(credentials[1]);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Whether a request's Content-Type is a commitment's, read by the MIME
 * grammar (WHATWG MIME Sniffing's "parse a MIME type", which `MIMEType`
 * implements), as the gateway reads one (src/wire/media-type.ts).
 *
 * @param {string | undefined} value
 */
function isCommitmentType(value) {
  if (value === undefined) return false;
  try {
    return new MIMEType(value).essence === COMMITMENT_MEDIA_TYPE;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** What `boundedBody` gives for a request that ended before its body was whole. */
const ENDED = Symbol("ended");

/**
 * The bytes of `request`'s body when it holds at most `maxBytes`, null when
 * it holds more, or ENDED when the request ends first: its client went away,
 * or the server ended it at REQUEST_TIMEOUT_MS, either of which Node reports
 * by destroying the request with an error. A Content-Length that declares
 * more is refused before a byte is read, and the bytes are counted as they
 * arrive whatever it declares.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array<ArrayBuffer> | null | typeof ENDED>}
 */
function boundedBody(request, maxBytes) {
  const declared = header(request, "content-length");
  if (declared !== undefined && /^[0-9]+$/.test(declared) && Number(declared) > maxBytes) {
    return Promise.resolve(null);
  }
  return new Promise((resolveBody) => {
    /** @type {Uint8Array[]} */
    const chunks = [];
    let received = 0;
    /** @param {Uint8Array} chunk */
    const onData = (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        request.off("data", onData);
        request.off("end", onEnd);
        request.pause();
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      const body = new Uint8Array(received);
      let at = 0;
      for (const chunk of chunks) {
        body.set(chunk, at);
        at += chunk.length;
      }
      resolveBody(body);
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", () => resolveBody(ENDED));
  });
}

/**
 * Answer `status` with `error`.
 *
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {string} error
 * @param {Record<string, string>} [headers]
 */
function refuse(response, status, error, headers = {}) {
  json(response, status, { error }, headers);
}

/**
 * Answer `status` with `body` as JSON, and close the connection. A
 * connection a server keeps open is one it later closes, and a client that
 * sends its next request as it closes has that request fail, so the signer
 * keeps none: the gateway opens one for each request, on loopback.
 *
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function json(response, status, body, headers = {}) {
  const bytes = TEXT.encode(JSON.stringify(body));
  response.writeHead(status, {
    ...headers,
    connection: "close",
    "content-type": "application/json",
    "content-length": String(bytes.length),
    "cache-control": "no-store",
  });
  response.end(bytes);
}
