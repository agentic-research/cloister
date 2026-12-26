// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where the harness shim's certificates come from (src/harness-shim/
// certificate-source.ts), and what it does with one it was given.
//
// A source is asked when a request needs a certificate, so it may fail on any
// request (cloister-f2338f). The first tests drive a request through the
// shim's server and hold the runtime half of that:
//
//   1. an async source is awaited, not handed to the signer as a Promise
//      (which would fail far from the cause);
//   2. a source that REJECTS becomes the shim's 502, not an unhandled
//      rejection;
//   3. a source that throws SYNCHRONOUSLY does too: `source()` was once
//      evaluated as an argument, outside the promise chain whose `.catch`
//      writes the 502.
//
// The rest hold the sources themselves: the identity a source gives is read
// and checked before the shim signs with it, the shim renews it before a
// request it signs could reach the gateway after it expires, and it asks the
// run that started it, or a program the operator names, for each one.
//
// Every key here is made by the test, by a run's own authority
// (cli/lib/harness/dev-authority.mjs), so no key is written in this file.
//
// node:test, NOT vitest: the shim is a host-side Node program (ADR-0033 —
// workerd cannot spawn processes) and cloister's vitest suite runs inside
// real workerd, where `node:http.createServer` throws "not implemented".

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { devAuthority } from "../../cli/lib/harness/dev-authority.mjs";
import { CERTIFICATE_REQUEST } from "../../src/harness-shim/certificate-protocol.ts";
import {
  channelAsk,
  commandAsk,
  heldIdentity,
  renewingSource,
  usableAt,
} from "../../src/harness-shim/certificate-source.ts";
import { certificateSource, createShimServer, HARNESS_SURFACES } from "../../src/harness-shim/index.ts";
import { base64UrlEncode } from "../../src/wire/base64.ts";
import { closed, listening } from "./fixtures/harness-shim.mjs";

/** @typedef {import("../../src/harness-shim/lease-signer.ts").EphemeralIdentity} EphemeralIdentity */

/** When the test's clock starts: a whole Unix second, in milliseconds. */
const START_MS = 1_800_000_000_000;

/**
 * An authority whose clock is the test's, and the identity the shim reads
 * from each certificate it issues.
 *
 * @param {number} lifetimeSeconds
 * @param {() => number} [now]
 */
async function authorityOf(lifetimeSeconds, now = () => START_MS) {
  const authority = await devAuthority({ lifetimeSeconds, confinementDigest: null, now });
  return {
    authority,
    /** @returns {Promise<{identity: EphemeralIdentity, notBefore: number, notAfter: number}>} */
    async issue() {
      const c = await authority.issue();
      return {
        identity: { certB64: c.certDerB64Url, privSeedB64: c.ephemeralPrivSeedB64Url, pubKeyB64: c.ephemeralPubB64Url },
        notBefore: c.notBefore,
        notAfter: c.notAfter,
      };
    },
  };
}

const RUN = await authorityOf(300, Date.now);
/** An identity a run issued now, which signs. */
const { identity: IDENTITY } = await RUN.issue();

// ── what the shim does with a source ─────────────────────────────────────

/**
 * Drive one real request through a shim server on an ephemeral port.
 *
 * `cloisterBaseUrl` is deliberately unreachable: these assert cert-source
 * behaviour, which resolves BEFORE any upstream dial. So 502 is the expected
 * terminal status in every case here, and the status is never the whole
 * assertion — each test also pins what happened on the way.
 *
 * Captures the shim's operator-facing `console.error` so a test can assert
 * WHY a 502 happened: the shim returns one opaque body to the harness.
 *
 * @param {() => any} source
 * @returns {Promise<{status: number, body: string, failure: string}>}
 */
async function request(source) {
  const server = createShimServer(
    { port: 0, cloisterBaseUrl: "http://127.0.0.1:1", surfaces: HARNESS_SURFACES, preserveAuth: false, receipts: null, receiptLog: null },
    source,
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const realError = console.error;
  let failure = "";
  console.error = (...args) => {
    failure = args.map(String).join(" ");
  };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/vault/proxy/svc/v1/messages`, {
      method: "POST",
      body: "{}",
      // A deadline, because the failure case 3 guards is NO RESPONSE, not a
      // wrong one: a synchronously-throwing source that escapes the `.catch`
      // leaves the request hanging.
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, body: await res.text(), failure };
  } finally {
    console.error = realError;
    await new Promise((r) => server.close(r));
  }
}

test("a certificate is asked for once the request is whole, however long that takes", async (t) => {
  let asked = 0;
  const server = createShimServer(
    { port: 0, cloisterBaseUrl: "http://127.0.0.1:1", surfaces: HARNESS_SURFACES, preserveAuth: false, receipts: null, receiptLog: null },
    () => {
      asked += 1;
      return IDENTITY;
    },
  );
  const port = await listening(server);
  t.after(() => closed(server));
  t.mock.method(console, "error", () => {});
  const req = httpRequest({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/vault/proxy/svc/v1/messages",
    headers: { "content-length": "2", expect: "100-continue" },
    agent: false,
    timeout: 5_000,
  });
  req.on("timeout", () => req.destroy(new Error("the shim did not answer within 5 s")));
  req.flushHeaders();
  // The server tells its client to go on as it hands the shim the request, so
  // by now the shim has begun on it, and waits for its content.
  await once(req, "continue");
  assert.equal(asked, 0, "none is asked for while the content is on its way");
  req.end("{}");
  const [answer] = await once(req, "response");
  answer.resume();
  assert.equal(answer.statusCode, 502, "signed, and sent to a gateway that is not there");
  assert.equal(asked, 1);
});

test("an async source is awaited, not handed to the signer as a Promise", async () => {
  let resolved = null;
  const source = async () => {
    await Promise.resolve();
    resolved = IDENTITY;
    return IDENTITY;
  };
  const { status, failure } = await request(source);
  // Signing SUCCEEDED and the request died dialling the unreachable upstream.
  // Hand `signLease` a Promise instead and it dies at the key, which
  // is what the last assertion excludes.
  assert.deepEqual(resolved, IDENTITY, "the async source must have been invoked");
  assert.equal(status, 502);
  assert.doesNotMatch(failure, /keyData|key/i, `signing must have succeeded, not failed at the key: ${failure}`);
});

test("a REJECTED source becomes a 502, not an unhandled rejection", async () => {
  const source = async () => {
    throw new Error("the run issued no certificate");
  };
  const { status, body, failure } = await request(source);
  assert.equal(status, 502);
  assert.deepEqual(JSON.parse(body), { error: "shim_failure" });
  assert.equal(failure, "harness-shim request failed: the run issued no certificate");
});

test("a SYNCHRONOUSLY throwing source becomes a 502 as well", async () => {
  const source = () => {
    throw new Error("the certificate source failed");
  };
  const { status, body, failure } = await request(source);
  assert.equal(status, 502);
  assert.deepEqual(JSON.parse(body), { error: "shim_failure" });
  assert.equal(failure, "harness-shim request failed: the certificate source failed");
});

test("a plain synchronous source is consulted once per request", async () => {
  let calls = 0;
  const source = () => {
    calls += 1;
    return IDENTITY;
  };
  const { status } = await request(source);
  assert.equal(calls, 1);
  assert.equal(status, 502);
});

// ── the identity a source gives ──────────────────────────────────────────

test("an identity a run issued is read with its certificate's window", async () => {
  const run = await authorityOf(300);
  const issued = await run.issue();
  assert.deepEqual(await heldIdentity({ ...issued.identity }), {
    identity: issued.identity,
    notBefore: START_MS / 1000,
    notAfter: START_MS / 1000 + 300,
  });
});

test("an identity that is not three texts is refused, by what an identity is", async () => {
  const message = "harness-shim: an identity is an object of three texts, certB64, privSeedB64 and pubKeyB64";
  for (const value of [
    null,
    "identity",
    [],
    { certB64: IDENTITY.certB64, pubKeyB64: IDENTITY.pubKeyB64 },
    { ...IDENTITY, scope: "*" },
    { ...IDENTITY, privSeedB64: 7 },
  ]) {
    await assert.rejects(heldIdentity(value), { name: "Error", message }, JSON.stringify(value));
  }
});

test("a text that is not canonical base64url of what it holds is refused, naming the field and never the seed", async () => {
  const notCert = "harness-shim: certB64 is not a certificate's DER in base64url without padding";
  const notKey = "harness-shim: pubKeyB64 is not a 32-byte Ed25519 public key in base64url without padding";
  const notSeed = "harness-shim: privSeedB64 is not a 32-byte Ed25519 seed in base64url without padding";
  for (const [change, message] of [
    [{ certB64: "" }, notCert],
    [{ certB64: `${IDENTITY.certB64}==` }, notCert],
    [{ certB64: ` ${IDENTITY.certB64}` }, notCert],
    [{ certB64: `${IDENTITY.certB64.slice(0, -1)}+` }, notCert],
    [{ pubKeyB64: "AA" }, notKey],
    [{ pubKeyB64: `${IDENTITY.pubKeyB64}=` }, notKey],
    [{ privSeedB64: "AA" }, notSeed],
    [{ privSeedB64: `${IDENTITY.privSeedB64}=` }, notSeed],
  ]) {
    await assert.rejects(heldIdentity({ ...IDENTITY, ...change }), (error) => {
      assert.equal(error.message, message);
      assert.ok(!error.message.includes(IDENTITY.privSeedB64), "the refusal does not repeat the seed");
      return true;
    }, JSON.stringify(Object.keys(change)));
  }
});

test("a certificate that is not X.509 is refused", async () => {
  // An empty DER SEQUENCE: bytes a certificate's base64url reader takes, and
  // no certificate.
  await assert.rejects(
    heldIdentity({ ...IDENTITY, certB64: base64UrlEncode(new Uint8Array([0x30, 0x00])) }),
    { name: "Error", message: "harness-shim: certB64 is not an X.509 certificate" },
  );
});

test("a certificate that names another key, or a seed that is not the key's, is refused", async () => {
  const { identity: other } = await RUN.issue();
  await assert.rejects(
    heldIdentity({ ...IDENTITY, pubKeyB64: other.pubKeyB64, privSeedB64: other.privSeedB64 }),
    { name: "Error", message: "harness-shim: the certificate names another key than pubKeyB64" },
  );
  await assert.rejects(heldIdentity({ ...IDENTITY, privSeedB64: other.privSeedB64 }), (error) => {
    assert.equal(error.message, "harness-shim: privSeedB64 is not the seed of the key pubKeyB64 names");
    assert.equal(error.cause, undefined, "what Web Crypto said of the key is not carried");
    return true;
  });
});

// ── when the shim asks for the next ──────────────────────────────────────

test("a certificate signs while it is valid now and for the 60 s a request may take to reach the gateway, by the second", () => {
  const held = { identity: IDENTITY, notBefore: 1000, notAfter: 1300 };
  for (const [nowMs, usable] of [
    [999_999, false],
    [1_000_000, true],
    [1_240_000, true],
    [1_240_999, true],
    [1_241_000, false],
  ]) {
    assert.equal(usableAt(held, nowMs), usable, String(nowMs));
  }
});

test("the shim holds a certificate while it signs, and asks for the next when it would not", async () => {
  let clock = START_MS;
  const run = await authorityOf(120, () => clock);
  let asked = 0;
  const source = renewingSource(async () => {
    asked += 1;
    return (await run.issue()).identity;
  }, () => clock);
  const first = await source();
  assert.equal(asked, 1);
  // Valid 120 s from issue, it signs a request until 60 s before it ends.
  clock = START_MS + 60_999;
  assert.equal(await source(), first);
  assert.equal(asked, 1);
  clock = START_MS + 61_000;
  const second = await source();
  assert.equal(asked, 2);
  assert.notEqual(second.certB64, first.certB64);
});

test("requests that need a certificate while one is asked for wait for the same answer", async () => {
  /** @type {(value: unknown) => void} */
  let answer = () => {};
  let asked = 0;
  const source = renewingSource(() => {
    asked += 1;
    return new Promise((resolve) => { answer = resolve; });
  });
  const waiting = [source(), source(), source()];
  answer({ ...IDENTITY });
  const identities = await Promise.all(waiting);
  assert.equal(asked, 1);
  assert.deepEqual(identities, [IDENTITY, IDENTITY, IDENTITY]);
});

test("an ask that fails fails the requests waiting on it, and the next request asks again", async () => {
  let asked = 0;
  const source = renewingSource(async () => {
    asked += 1;
    if (asked === 1) throw new Error("the run issued no certificate: no authority");
    return { ...IDENTITY };
  });
  const waiting = [source(), source()];
  for (const request of waiting) {
    await assert.rejects(request, { name: "Error", message: "the run issued no certificate: no authority" });
  }
  assert.deepEqual(await source(), IDENTITY);
  assert.equal(asked, 2);
});

test("a certificate that would not reach the gateway valid is refused when it is given", async () => {
  // Valid 30 s, it is valid for less than the time a request may take.
  const run = await authorityOf(30);
  const source = renewingSource(async () => (await run.issue()).identity, () => START_MS);
  await assert.rejects(source(), {
    name: "Error",
    message: "harness-shim: the certificate the shim was given is not valid now and for the " +
      "60000 ms a request it signs may take to reach the gateway",
  });
});

// ── the run's channel ────────────────────────────────────────────────────

/** A channel to a run, as Node gives the shim one, whose run is the test. */
function runChannel() {
  /** @type {((message: unknown) => void)[]} */
  const messageListeners = [];
  /** @type {(() => void)[]} */
  const disconnectListeners = [];
  /** @type {unknown[]} */
  const sent = [];
  /** @type {Error | null} */
  let sendError = null;
  return {
    sent,
    /** @param {Error} error */
    failSends(error) { sendError = error; },
    /** @param {unknown} message @param {(error: Error | null) => void} callback */
    send(message, callback) {
      sent.push(message);
      const error = sendError;
      process.nextTick(callback, error);
    },
    /** @param {(message: unknown) => void} listener */
    onMessage(listener) { messageListeners.push(listener); },
    /** @param {() => void} listener */
    onDisconnect(listener) { disconnectListeners.push(listener); },
    /** The run sends `message`. */
    answer(/** @type {unknown} */ message) { for (const listener of messageListeners) listener(message); },
    /** The run ends. */
    close() { for (const listener of disconnectListeners) listener(); },
  };
}

test("the shim asks the run for a certificate, and is given the one the run issued", async () => {
  const channel = runChannel();
  const ask = channelAsk(channel, () => assert.fail("nothing is logged"));
  const asking = ask();
  assert.deepEqual(channel.sent, [CERTIFICATE_REQUEST]);
  channel.answer({ certificate: { ...IDENTITY } });
  assert.deepEqual(await asking, IDENTITY);
});

test("a run that issues none says why, and the shim's error says it", async () => {
  const channel = runChannel();
  const ask = channelAsk(channel, () => {});
  const refused = ask();
  channel.answer({ refused: "the authority is gone" });
  await assert.rejects(refused, { name: "Error", message: "harness-shim: the run issued no certificate: the authority is gone" });
  const neither = ask();
  channel.answer({ certificate: { ...IDENTITY }, refused: "both" });
  await assert.rejects(neither, {
    name: "Error",
    message: "harness-shim: the run answered with neither a certificate nor a refusal",
  });
});

test("a message the shim did not ask for is reported and read as nothing", async () => {
  const channel = runChannel();
  /** @type {string[]} */
  const logged = [];
  const ask = channelAsk(channel, (line) => logged.push(line));
  channel.answer({ certificate: { ...IDENTITY } });
  assert.deepEqual(logged, ["harness-shim: the run sent a message the shim did not ask for, and the shim reads none"]);
  const asking = ask();
  channel.answer({ certificate: { ...IDENTITY } });
  assert.deepEqual(await asking, IDENTITY);
});

test("a second ask while one is unanswered is refused, and the first is still answered", async () => {
  const channel = runChannel();
  const ask = channelAsk(channel, () => {});
  const first = ask();
  await assert.rejects(ask(), {
    name: "Error",
    message: "harness-shim: a certificate was asked for while another was being issued",
  });
  channel.answer({ certificate: { ...IDENTITY } });
  assert.deepEqual(await first, IDENTITY);
  assert.deepEqual(channel.sent, [CERTIFICATE_REQUEST]);
});

test("a channel that closes fails the ask waiting on it, and every ask after", async () => {
  const channel = runChannel();
  const ask = channelAsk(channel, () => {});
  const waiting = ask();
  channel.close();
  await assert.rejects(waiting, { name: "Error", message: "harness-shim: the run's channel closed before it answered" });
  await assert.rejects(ask(), { name: "Error", message: "harness-shim: the run's channel is closed" });
});

test("a request the channel cannot carry fails the ask, and the next ask is sent", async () => {
  const channel = runChannel();
  const ask = channelAsk(channel, () => {});
  channel.failSends(new Error("channel closed"));
  await assert.rejects(ask(), {
    name: "Error",
    message: "harness-shim: could not ask the run for a certificate: channel closed",
  });
  channel.failSends(null);
  const asking = ask();
  channel.answer({ certificate: { ...IDENTITY } });
  assert.deepEqual(await asking, IDENTITY);
  assert.equal(channel.sent.length, 2);
});

// ── a program the operator names ─────────────────────────────────────────

/**
 * A program at an absolute path in a directory of the test's own, which runs
 * `body` as a shell script.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} body
 */
function program(t, body) {
  const dir = mkdtempSync(join(tmpdir(), "shim-certificate-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "certificates");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("the shim runs the program with no arguments and reads the identity it prints", async (t) => {
  const path = program(t, `[ "$#" -eq 0 ] || exit 9\nprintf '%s' '${JSON.stringify(IDENTITY)}'`);
  assert.deepEqual(await commandAsk(path)(), IDENTITY);
});

test("a program that prints no JSON is refused, and what it printed is not repeated", async () => {
  const printed = "an identity written wrong, which may hold a seed";
  await assert.rejects(commandAsk("/fixture/certificates", async () => printed)(), (error) => {
    assert.equal(error.message, "harness-shim: the certificate command printed no JSON");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("a program that fails is reported by how it ended", async (t) => {
  await assert.rejects(commandAsk(program(t, "exit 3"))(), {
    name: "Error",
    message: "harness-shim: the certificate command exited with status 3",
  });
  await assert.rejects(commandAsk(program(t, "kill -TERM $$"))(), {
    name: "Error",
    message: "harness-shim: the certificate command was ended by SIGTERM",
  });
  const missing = join(tmpdir(), "nonexistent-shim-certificate-command");
  await assert.rejects(commandAsk(missing)(), {
    name: "Error",
    message: `harness-shim: could not run the certificate command: spawn ${missing} ENOENT`,
  });
});

// ── which source ─────────────────────────────────────────────────────────

test("a shim has one certificate source: the run that started it, or the program named by its absolute path", () => {
  /** @param {Record<string, string>} settings */
  const env = (settings) => (/** @type {string} */ key) => settings[key];
  assert.equal(typeof certificateSource(env({}), runChannel()), "function");
  assert.equal(
    typeof certificateSource(env({ HARNESS_SHIM_CERTIFICATE_COMMAND: "/opt/bin/certificates" }), null),
    "function",
  );
  assert.throws(
    () => certificateSource(env({ HARNESS_SHIM_CERTIFICATE_COMMAND: "/opt/bin/certificates" }), runChannel()),
    {
      name: "Error",
      message: "harness-shim: HARNESS_SHIM_CERTIFICATE_COMMAND names a certificate source, " +
        "and the run that started the shim is another: a shim has one",
    },
  );
  assert.throws(() => certificateSource(env({}), null), {
    name: "Error",
    message: "harness-shim: no certificate source: `cloister run` starts the shim with one, " +
      "or HARNESS_SHIM_CERTIFICATE_COMMAND names a program that prints the shim's identity",
  });
  assert.throws(() => certificateSource(env({ HARNESS_SHIM_CERTIFICATE_COMMAND: "bin/certificates" }), null), {
    name: "Error",
    message: "harness-shim: HARNESS_SHIM_CERTIFICATE_COMMAND is not an absolute path",
  });
});
