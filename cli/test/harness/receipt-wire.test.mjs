// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A receipt verifies over the answer a peer receives (RECEIPTS.md §2.1,
// §2.2.1, amended 2026-12-23). A Worker of the test's own answers through
// the gateway's emitter (`buildEmissionContext`, `attachReceipt`,
// src/routes/receipt-emitter.ts), with the gateway's compatibility date and
// flags, served by `wrangler dev` as a run serves its gateway
// (cli/test/harness/run-wrangler.test.mjs). A client asks it, and verifies
// each receipt with the verifier a peer runs (`verifyReceiptPLive`,
// src/wire/receipt-verify.ts) over the status, headers and body it received.
// The Worker's signing key is bound from a file, as a run binds its
// variables (cli/lib/dev/router.mjs), so wrangler prints it as hidden.
// The transport writes a length for a body of known length, so the emitter
// writes it too; and it recodes an answer for a client that accepts gzip, so a
// peer asks for the identity coding. The harness shim is such a peer: it asks
// for that coding whatever the harness's client accepts, and relays an answer
// once its receipt verifies (src/harness-shim/index.ts) and is kept, with what
// an auditor checks it against (src/harness-shim/kept-receipt.ts), as
// `cloister receipts verify` then does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { stopGroup } from "../../lib/child-processes.mjs";
import { wranglerBin } from "../../lib/dev/wrangler-bin.mjs";
import { ENV_FILE_SETTINGS, envFileArgs } from "../../lib/dev/wrangler-env-files.mjs";
import { wranglerEnvironment } from "../../lib/harness/environment.mjs";
import { createShimServer, HARNESS_SURFACES } from "../../../src/harness-shim/index.ts";
import { keptReceipts } from "../../../src/harness-shim/kept-receipt.ts";
import { openReceiptLog } from "../../../src/harness-shim/receipt-log.ts";
import { base64Encode, base64UrlEncode } from "../../../src/wire/base64.ts";
import { canonicalRequestBytes } from "../../../src/wire/lease-envelope.ts";
import { verifyReceiptPLive } from "../../../src/wire/receipt-verify.ts";

/** This checkout, whose emitter the Worker answers through. */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** A loopback port no process holds now. */
function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      server.close(() => done(port));
    });
  });
}

/** The Worker: each answer it gives goes through the gateway's emitter, signed by the key it is given. */
function workerSource() {
  const from = (/** @type {string} */ file) => JSON.stringify(join(REPO, file));
  return [
    `import { attachReceipt, buildEmissionContext } from ${from("src/routes/receipt-emitter.ts")};`,
    `import { base64UrlDecode } from ${from("src/wire/base64.ts")};`,
    `import { canonicalRequestBytes } from ${from("src/wire/lease-envelope.ts")};`,
    "export default {",
    "  async fetch(request, env) {",
    "    // The request's canonical bytes, as a lease's would be: the ts and nonce the client sent, over the body that arrived.",
    "    const body = new Uint8Array(await request.arrayBuffer());",
    '    const nonce = base64UrlDecode(request.headers.get("x-signet-nonce"));',
    '    const requestCanon = canonicalRequestBytes(request.method, request.url, request.headers.get("x-signet-ts"), nonce, body);',
    '    const context = await buildEmissionContext({ env, declared: "", requestCanon, nonce });',
    '    const answer = new URL(request.url).pathname === "/no-content"',
    "      ? new Response(null, { status: 204 })",
    "      : new Response('{\"ok\":true}', { headers: { \"content-type\": \"application/json\" } });",
    "    return attachReceipt(answer, context);",
    "  },",
    "};",
    "",
  ].join("\n");
}

test("a receipt the gateway makes verifies over the answer a peer of a run's wrangler dev receives, when the peer asks for the identity coding (RECEIPTS.md §2.1, §2.2.1, amended 2026-12-23)", async (t) => {
  const installed = wranglerBin(REPO);
  assert.ok(installed, "the checkout has a wrangler installed");
  // The key the Worker signs with, made for this test alone.
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(/** @type {string} */ (privateKey.export({ format: "jwk" }).d), "base64url");
  const pub = new Uint8Array(Buffer.from(/** @type {string} */ (publicKey.export({ format: "jwk" }).x), "base64url"));
  const signingKey = Buffer.concat([seed, pub]).toString("base64");

  const dir = mkdtempSync(join(tmpdir(), "receipt-wire-"));
  const home = join(dir, "home");
  const worker = join(dir, "worker");
  const dirs = { tmpDir: join(dir, "run", "tmp"), registryDir: join(dir, "run", "registry") };
  for (const made of [home, worker, dirs.tmpDir, dirs.registryDir]) mkdirSync(made, { recursive: true });
  // The gateway's compatibility date and flags, as its wrangler.toml states them.
  const gateway = parseToml(readFileSync(join(REPO, "wrangler.toml"), "utf8"));
  writeFileSync(join(worker, "wrangler.toml"), stringifyToml({
    name: "receipt-wire-fixture",
    main: "index.mjs",
    compatibility_date: gateway.compatibility_date,
    compatibility_flags: gateway.compatibility_flags,
    send_metrics: false,
  }));
  const variables = join(dir, "run.env");
  writeFileSync(variables, `RECEIPT_SIGNING_KEY=${signingKey}\n`, { mode: 0o600 });
  writeFileSync(join(worker, "index.mjs"), workerSource());
  // The update check's answer, as recent: were it asked, it asks no registry.
  mkdirSync(join(dirs.tmpDir, "update-check"));
  writeFileSync(join(dirs.tmpDir, "update-check", "wrangler-latest.json"),
    JSON.stringify({ latest: installed.version, lastUpdate: Date.now() }));
  const env = { ...wranglerEnvironment({ HOME: home, PATH: process.env.PATH ?? "" }, dirs), ...ENV_FILE_SETTINGS };

  const port = await freePort();
  const inspectorPort = await freePort();
  const child = spawn(process.execPath, [
    installed.bin, "dev", "--config", join(worker, "wrangler.toml"), ...envFileArgs([variables]),
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspectorPort),
  ], { cwd: worker, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  let exited = false;
  child.once("exit", () => { exited = true; });
  t.after(async () => {
    await stopGroup(child);
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  /**
   * The answer `path` gives a request asking for `coding`, and what a peer's
   * verification says of its receipt.
   *
   * @param {string} path
   * @param {string} coding
   */
  async function asked(path, coding) {
    const url = `${origin}${path}`;
    const nonce = new Uint8Array(randomBytes(16));
    const ts = String(Date.now());
    const body = new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    const answer = await fetch(url, {
      method: "POST",
      body,
      headers: { "x-signet-ts": ts, "x-signet-nonce": base64UrlEncode(nonce), "accept-encoding": coding },
      signal: AbortSignal.timeout(5_000),
    });
    const responseBody = new Uint8Array(await answer.arrayBuffer());
    const verified = await verifyReceiptPLive({
      headerValue: answer.headers.get("interlace-receipt") ?? "",
      expectedActorFp: new Uint8Array(createHash("sha256").update(pub).digest()),
      currentEpoch: 1,
      resolvePubkey: (epoch) => (epoch === 1 ? pub : null),
      requestCanon: canonicalRequestBytes("POST", url, ts, nonce, body),
      responseBody,
      responseHeaders: answer.headers,
      responseStatus: answer.status,
      nowMs: Date.now(),
    });
    return { answer, responseBody, verified };
  }

  const until = Date.now() + 60_000;
  let up = false;
  while (!up && Date.now() < until && !exited) {
    try {
      await asked("/", "identity");
      up = true;
    } catch {
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  assert.ok(up, `wrangler dev answered within 60 s (exited: ${exited}); it printed:\n${output}`);

  await t.test("an answer whose route wrote no length carries the length its receipt commits to, and verifies", async () => {
    const { answer, responseBody, verified } = await asked("/", "identity");
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("content-length"), "11");
    assert.equal(answer.headers.get("content-encoding"), null);
    assert.equal(new TextDecoder().decode(responseBody), '{"ok":true}');
    assert.equal(verified.ok, true, verified.ok ? "" : verified.reason);
  });

  await t.test("a 204 carries no length, its receipt commits to none, and it verifies", async () => {
    const { answer, verified } = await asked("/no-content", "identity");
    assert.equal(answer.status, 204);
    assert.equal(answer.headers.get("content-length"), null);
    assert.equal(verified.ok, true, verified.ok ? "" : verified.reason);
  });

  await t.test("an answer the transport recodes for a peer that accepts gzip carries a coding its receipt does not commit to, and is refused", async () => {
    const { answer, responseBody, verified } = await asked("/", "gzip");
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("content-encoding"), "gzip");
    assert.equal(new TextDecoder().decode(responseBody), '{"ok":true}');
    assert.deepEqual(verified, { ok: false, reason: "headers_hash mismatch" });
  });

  await t.test("the shim relays an answer once its receipt verifies and is kept, having asked for it in the identity coding though the harness's client accepts gzip", async (t) => {
    // The shim's identity, made here: the Worker reads the lease's ts and
    // nonce and verifies no certificate.
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const identity = { certB64: "Y2VydA", privSeedB64: jwk.d, pubKeyB64: jwk.x };
    const receipts = { key: pub, epoch: 1, actorFp: new Uint8Array(createHash("sha256").update(pub).digest()) };
    const logPath = join(dir, "receipts.jsonl");
    const receiptLog = openReceiptLog(logPath);
    t.after(() => receiptLog.close());
    const shim = createShimServer(
      { port: 0, cloisterBaseUrl: origin, surfaces: HARNESS_SURFACES, preserveAuth: false, receipts, receiptLog },
      () => identity,
    );
    await new Promise((done) => shim.listen(0, "127.0.0.1", () => done(undefined)));
    t.after(() => new Promise((done) => shim.close(() => done(undefined))));
    const { port: shimPort } = /** @type {import("node:net").AddressInfo} */ (shim.address());
    /** @type {unknown[]} */
    const said = [];
    t.mock.method(console, "error", (/** @type {unknown} */ line) => said.push(line));
    const answer = await fetch(`http://127.0.0.1:${shimPort}/mcp`, {
      method: "POST",
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      headers: { "content-type": "application/json", "accept-encoding": "gzip" },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await answer.text();
    assert.deepEqual(said, []);
    assert.equal(answer.status, 200, text);
    assert.equal(text, '{"ok":true}');
    assert.equal(answer.headers.get("content-encoding"), null);
    const relayed = answer.headers.get("interlace-receipt");
    assert.notEqual(relayed, null);
    // Kept before it was relayed, with what an auditor checks it against: an
    // auditor holding the actor's key verifies it (RECEIPTS.md §2.2.2).
    const lines = [];
    for await (const { kept } of keptReceipts(createReadStream(logPath))) lines.push(kept.ok ? kept.value.receipt : kept.reason);
    assert.deepEqual(lines, [relayed]);
    const audited = spawnSync(
      process.execPath,
      [join(REPO, "bin/cloister.mjs"), "receipts", "verify", logPath, "--key", base64Encode(pub), "--json"],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(audited.status, 0, audited.stderr);
    const { verified, refused } = JSON.parse(audited.stdout);
    assert.deepEqual(refused, []);
    // The request as the gateway received it.
    assert.deepEqual(
      verified.map((/** @type {{method: string, url: string, status: number}} */ { method, url, status }) => [method, url, status]),
      [["POST", `${origin}/mcp`, 200]],
    );
  });
});
