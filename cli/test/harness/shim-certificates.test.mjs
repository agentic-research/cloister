// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How a run answers its shim (`serveCertificates`, cli/lib/harness/launch.mjs):
// the shim asks over the channel the run started it with, and the run answers
// each request once, in the order the requests came, with a certificate its
// authority issued or the reason it issued none (the protocol is
// src/harness-shim/certificate-protocol.ts). cli/test/harness/run-ends.test.mjs
// starts a shim that asks; these drive the answering with a channel and an
// authority of the test's own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { serveCertificates } from "../../lib/harness/launch.mjs";
import { CERTIFICATE_REQUEST } from "../../../src/harness-shim/certificate-protocol.ts";

/** A certificate as the run's authority gives one, by its number. */
const certificate = (/** @type {number} */ n) => ({
  certDerB64Url: `cert-${n}`,
  ephemeralPrivSeedB64Url: `seed-${n}-not-a-secret`,
  ephemeralPubB64Url: `key-${n}-not-a-key`,
  notBefore: 1,
  notAfter: 301,
});

/** The answer that carries certificate `n`. */
const answered = (/** @type {number} */ n) => ({
  certificate: { certB64: `cert-${n}`, privSeedB64: `seed-${n}-not-a-secret`, pubKeyB64: `key-${n}-not-a-key` },
});

/**
 * A shim's end of the channel, as the run holds it: the messages the shim
 * sends arrive as "message" events, and what the run sends is recorded.
 * `failing` says how each send fails, by its number: "callback" hands the
 * callback an error, "throw" throws.
 *
 * @param {Record<number, "callback" | "throw">} [failing]
 */
function shimChannel(failing = {}) {
  /** @type {unknown[]} */
  const sent = [];
  let sends = 0;
  const shim = Object.assign(new EventEmitter(), {
    sent,
    /** @param {unknown} message @param {(error: Error | null) => void} callback */
    send(message, callback) {
      sends += 1;
      if (failing[sends] === "throw") throw new Error("the channel is closed");
      if (failing[sends] === "callback") {
        process.nextTick(callback, new Error("channel closed"));
        return false;
      }
      sent.push(message);
      process.nextTick(callback, null);
      return true;
    },
  });
  return shim;
}

/** Wait until every answer the run has to send is sent: each is a few turns of the queue. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("each request is answered once, in the order it came, whichever certificate is issued first", async () => {
  const shim = shimChannel();
  /** @type {((value: ReturnType<typeof certificate>) => void)[]} */
  const issuing = [];
  const authority = { issue: () => new Promise((resolve) => { issuing.push(resolve); }) };
  serveCertificates(shim, authority, () => assert.fail("nothing is logged"));
  shim.emit("message", CERTIFICATE_REQUEST);
  shim.emit("message", CERTIFICATE_REQUEST);
  assert.equal(issuing.length, 2, "each request is issued a certificate at once");
  issuing[1](certificate(2));
  await settled();
  assert.deepEqual(shim.sent, [], "the second answer waits for the first");
  issuing[0](certificate(1));
  await settled();
  assert.deepEqual(shim.sent, [answered(1), answered(2)]);
});

test("an authority that issues none is answered with its reason, and the run says so", async () => {
  const shim = shimChannel();
  /** @type {string[]} */
  const logged = [];
  let issued = 0;
  const authority = {
    async issue() {
      issued += 1;
      if (issued === 1) throw new Error("the authority is gone");
      return certificate(issued);
    },
  };
  serveCertificates(shim, authority, (line) => logged.push(line));
  shim.emit("message", CERTIFICATE_REQUEST);
  shim.emit("message", CERTIFICATE_REQUEST);
  await settled();
  assert.deepEqual(shim.sent, [{ refused: "the authority is gone" }, answered(2)]);
  assert.deepEqual(logged, ["cloister — the run's authority issued no certificate for the harness shim: the authority is gone"]);
});

test("a message that asks for no certificate is not answered, and the run says so", async () => {
  const shim = shimChannel();
  /** @type {string[]} */
  const logged = [];
  const authority = { issue: async () => assert.fail("no certificate is issued") };
  serveCertificates(shim, authority, (line) => logged.push(line));
  for (const message of [{ want: "key" }, { want: "certificate", scope: "*" }, "certificate", null]) {
    shim.emit("message", message);
  }
  await settled();
  assert.deepEqual(shim.sent, []);
  assert.deepEqual(
    logged,
    Array(4).fill("cloister — the harness shim sent a message that asks for no certificate, and it is not answered"),
  );
});

test("an answer the channel does not carry is reported, and the next request is still answered", async () => {
  for (const failure of /** @type {const} */ (["callback", "throw"])) {
    const shim = shimChannel({ 1: failure });
    /** @type {string[]} */
    const logged = [];
    let issued = 0;
    serveCertificates(shim, { issue: async () => certificate(++issued) }, (line) => logged.push(line));
    shim.emit("message", CERTIFICATE_REQUEST);
    shim.emit("message", CERTIFICATE_REQUEST);
    await settled();
    assert.deepEqual(shim.sent, [answered(2)], failure);
    assert.deepEqual(logged, [
      `cloister — a certificate was not sent to the harness shim: ${failure === "callback" ? "channel closed" : "the channel is closed"}`,
    ], failure);
  }
});
