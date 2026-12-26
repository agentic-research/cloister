// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The shim a run starts (src/harness-shim/main.ts), started as a run starts
// it: by Node, with an IPC channel (`launchSession`, cli/lib/harness/launch.mjs).
// It asks the run for a certificate when a request needs one, signs with the
// one the run's authority issued, and ends when the channel closes, as Node
// closes it when the run ends, however it ends. It ends, too, when it cannot
// listen at the port the run names it, so a run never reaches another server
// there. A proxy its Node is told to take from the environment, it asks the
// gateway through.
//
// node:test, as the shim's other tests are: the shim is a Node program, and
// the worker tests run in workerd.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { devAuthority } from "../../cli/lib/harness/dev-authority.mjs";
import { freePort } from "../../cli/test/cluster/free-ports.mjs";
import { CERTIFICATE_REQUEST, certificateAnswer } from "../../src/harness-shim/certificate-protocol.ts";

const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/harness-shim/main.ts");

/** How long anything here may take. */
const BOUND_MS = 10_000;

/**
 * Resolve once `ready()` holds, re-checked on each of `emitter`'s `event`s;
 * reject, saying `what`, after BOUND_MS.
 *
 * @param {import("node:events").EventEmitter} emitter
 * @param {string} event
 * @param {() => boolean} ready
 * @param {() => string} what
 */
function until(emitter, event, ready, what) {
  return new Promise((done, failed) => {
    const timer = setTimeout(() => {
      emitter.off(event, check);
      failed(new Error(`timed out waiting: ${what()}`));
    }, BOUND_MS);
    function check() {
      if (!ready()) return;
      clearTimeout(timer);
      emitter.off(event, check);
      done(undefined);
    }
    emitter.on(event, check);
    check();
  });
}

/**
 * The shim, started as a run starts it, at `port`, forwarding to
 * `cloisterBaseUrl`, with `more` in its environment, and what it prints.
 *
 * @param {import("node:test").TestContext} t
 * @param {number} port
 * @param {string} cloisterBaseUrl
 * @param {Record<string, string>} [more]
 */
function spawnShim(t, port, cloisterBaseUrl, more = {}) {
  const shim = spawn(process.execPath, [MAIN], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { PATH: process.env.PATH, CLOISTER_BASE_URL: cloisterBaseUrl, HARNESS_SHIM_PORT: String(port), ...more },
  });
  const output = { stdout: "", stderr: "" };
  shim.stdout.setEncoding("utf8").on("data", (text) => { output.stdout += text; });
  shim.stderr.setEncoding("utf8").on("data", (text) => { output.stderr += text; });
  t.after(() => {
    if (shim.exitCode === null && shim.signalCode === null) shim.kill("SIGKILL");
  });
  return { shim, output };
}

/**
 * The shim, started at a free port, once it listens.
 *
 * @param {import("node:test").TestContext} t
 * @param {string} cloisterBaseUrl
 * @param {Record<string, string>} [more]
 */
async function startedShim(t, cloisterBaseUrl, more) {
  const port = await freePort();
  const { shim, output } = spawnShim(t, port, cloisterBaseUrl, more);
  const listening = `harness-shim listening on http://127.0.0.1:${port} → ${cloisterBaseUrl}\n`;
  await until(shim.stdout, "data", () => output.stdout === listening, () => JSON.stringify(output));
  return { shim, port, output };
}

/**
 * Answer each message of the shim's as a run does, with a certificate the
 * run's authority issues: what the shim asked, and what it was issued.
 *
 * @param {import("node:child_process").ChildProcess} shim
 */
async function answeredByARun(shim) {
  const authority = await devAuthority({ lifetimeSeconds: 300, confinementDigest: null });
  /** @type {unknown[]} */
  const asked = [];
  /** @type {import("../../cli/lib/harness/dev-authority.mjs").RunCertificate[]} */
  const issued = [];
  shim.on("message", async (message) => {
    asked.push(message);
    const c = await authority.issue();
    issued.push(c);
    shim.send(certificateAnswer({ certB64: c.certDerB64Url, privSeedB64: c.ephemeralPrivSeedB64Url, pubKeyB64: c.ephemeralPubB64Url }));
  });
  return { asked, issued };
}

test("the shim asks the run for a certificate when a request needs one, and signs with the one it is given", async (t) => {
  /** What reached the stand-in for cloister: each request's headers. */
  const arrived = [];
  const cloister = createServer((req, res) => {
    arrived.push(req.headers);
    req.resume().on("end", () => res.end("ok"));
  });
  await new Promise((listening) => cloister.listen(0, "127.0.0.1", () => listening(undefined)));
  t.after(() => new Promise((closed) => cloister.close(() => closed(undefined))));
  const cloisterBaseUrl = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (cloister.address()).port}`;

  const { shim, port } = await startedShim(t, cloisterBaseUrl);
  const { asked, issued } = await answeredByARun(shim);

  for (const body of ["{}", "[]"]) {
    const res = await fetch(`http://127.0.0.1:${port}/vault/proxy/svc/v1/messages`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(BOUND_MS),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  }
  // One certificate serves both requests: it is valid long after they are signed.
  assert.deepEqual(asked, [CERTIFICATE_REQUEST]);
  assert.equal(issued.length, 1);
  assert.deepEqual(arrived.map((headers) => headers.authorization), Array(2).fill(`Signet ${issued[0].certDerB64Url}`));
  const publicKey = await crypto.subtle.importKey(
    "jwk", { kty: "OKP", crv: "Ed25519", x: issued[0].ephemeralPubB64Url }, { name: "Ed25519" }, false, ["verify"],
  );
  const [first] = arrived;
  const signed = new TextEncoder().encode(
    `POST\n${cloisterBaseUrl}/vault/proxy/svc/v1/messages\n${first["x-signet-ts"]}\n${first["x-signet-nonce"]}\n{}`,
  );
  assert.equal(
    await crypto.subtle.verify("Ed25519", publicKey, Buffer.from(String(first["x-signet-sig"]), "base64url"), signed),
    true,
    "the request is signed with the key the run's certificate names",
  );
});

// Node's client reads a proxy from the environment when `NODE_USE_ENV_PROXY`
// says so, in the releases that know the flag of that name.
const readsProxies = process.allowedNodeEnvironmentFlags.has("--use-env-proxy");

test("a shim whose Node takes its proxy from the environment asks the gateway through it", { skip: !readsProxies }, async (t) => {
  /** @type {string[]} */
  const asked = [];
  const proxy = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => res.end("through the proxy"));
  });
  await new Promise((listening) => proxy.listen(0, "127.0.0.1", () => listening(undefined)));
  t.after(() => new Promise((closed) => proxy.close(() => closed(undefined))));
  const { shim, port } = await startedShim(t, "http://gateway.test", {
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (proxy.address()).port}`,
  });
  await answeredByARun(shim);
  const res = await fetch(`http://127.0.0.1:${port}/vault/proxy/svc/v1/messages`, {
    method: "POST",
    body: "{}",
    signal: AbortSignal.timeout(BOUND_MS),
  });
  assert.equal(await res.text(), "through the proxy");
  // A proxy is asked for the whole URL.
  assert.deepEqual(asked, ["POST http://gateway.test/vault/proxy/svc/v1/messages"]);
});

test("the shim ends when the channel to the run that started it closes", async (t) => {
  const { shim, output } = await startedShim(t, "http://127.0.0.1:9");
  /** @type {{code: number | null, signal: NodeJS.Signals | null} | null} */
  let ended = null;
  shim.on("exit", (code, signal) => { ended = { code, signal }; });
  shim.disconnect();
  await until(shim, "exit", () => ended !== null, () => JSON.stringify(output));
  assert.deepEqual(ended, { code: 0, signal: null });
  assert.equal(output.stderr, "harness-shim: the run that started the shim has ended, and so does the shim\n");
});

test("the shim ends when something else holds its port, and says which address", async (t) => {
  const holder = createServer();
  await new Promise((listening) => holder.listen(0, "127.0.0.1", () => listening(undefined)));
  t.after(() => new Promise((closed) => holder.close(() => closed(undefined))));
  const { port } = /** @type {import("node:net").AddressInfo} */ (holder.address());
  const { shim, output } = spawnShim(t, port, "http://127.0.0.1:9");
  const [code, signal] = await once(shim, "close", { signal: AbortSignal.timeout(BOUND_MS) });
  assert.deepEqual({ code, signal }, { code: 1, signal: null }, JSON.stringify(output));
  assert.equal(output.stdout, "", "it never says that it listens");
  assert.ok(output.stderr.includes(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`), output.stderr);
});
