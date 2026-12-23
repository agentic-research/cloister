// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LLO's release assets, by the digest a checkout pins
// (cli/lib/runtime/llo-release.mjs, cloister-9170d0).
//
// The behaviour that matters is the REFUSAL: a published asset that does not
// match the pinned digest must fail, because the thing it protects against, a
// generator or a worker silently replaced under a stable tag, is invisible by
// construction. The stale-pin bug it replaces exited 0 for five minor
// versions.
//
// No test here reaches the network: each gives a fetch of its own, or reads
// a cache that is already warm. One serves on loopback, so the platform's own
// fetch reads what a server answers.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  LOCK_FILE,
  RETRY_WAITS_MS,
  assetTarget,
  ensureBinary,
  ensureWasm,
  readLock,
  sha256,
  wasmDir,
} from "../../lib/runtime/llo-release.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LOCK = readLock(ROOT);

/** A fetch that serves fixed bytes without touching the network, and records what it was asked for. */
function stubFetch(bytes, { ok = true, status = 200, asked = [] } = {}) {
  return async (url) => {
    asked.push(url);
    return {
      ok,
      status,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
}

/** A fetch for a call that must not reach the network. */
const noFetch = () => { throw new Error("network must not be touched"); };

/** A wait that takes no time, and records each it was asked for. */
const noWait = (waits) => async (ms) => {
  waits.push(ms);
};

/** `bytes` as the ArrayBuffer a body reads as. */
const bufferOf = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

/** A fetch that gives each answer of `answers` in turn, and records what it was asked for. */
function answering(answers, asked = []) {
  return async (url) => {
    asked.push(url);
    const answer = answers[asked.length - 1];
    assert.ok(answer, `asked ${asked.length} times, and ${answers.length} answers were given`);
    return answer();
  };
}

/** How Node's fetch rejects when no answer arrives: a TypeError that names what failed in its cause. */
const noAnswer = (cause) => async () => {
  throw new TypeError("fetch failed", { cause });
};

/** A checkout that pins one binary, `tool`, to the digest of `bytes`. */
function pinning(t, bytes) {
  return checkoutWith(t, {
    repo: "example/release",
    version: "v9.9.9",
    binaries: { tool: { "linux-amd64": sha256(bytes) } },
  });
}

/** A directory that stands for a checkout: it holds `lock` as its schema-bridge.lock.json. */
function checkoutWith(t, lock) {
  const root = mkdtempSync(join(tmpdir(), "llo-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (lock !== undefined) writeFileSync(join(root, LOCK_FILE), JSON.stringify(lock));
  return root;
}

// ── Host resolution ───────────────────────────────────────────────────────

test("a host maps to the suffix its published asset carries", () => {
  assert.equal(assetTarget("darwin", "arm64"), "darwin-arm64");
  assert.equal(assetTarget("linux", "x64"), "linux-amd64");
});

test("an unpublished host fails loudly rather than falling back to a source build", () => {
  // Silently building from source is how the stale-generator bug happened:
  // the fallback succeeded and nobody learned the binary was unavailable.
  assert.throws(() => assetTarget("win32", "x64"), /no published binary/);
});

// ── The checkout a call names ─────────────────────────────────────────────

test("the pins and the cache are the named checkout's", async (t) => {
  // The CLI runs from one place and is told which checkout to work in
  // (`cloister runtime install`, `cloister dev wasm`). What it fetches is what
  // THAT checkout pins, placed in that checkout, whatever the CLI's own says.
  const binary = Buffer.from("a worker");
  const module = Buffer.from("a module");
  const root = checkoutWith(t, {
    repo: "example/release",
    version: "v9.9.9",
    binaries: { tool: { "linux-amd64": sha256(binary) } },
    wasm: { "m.wasm": sha256(module) },
  });
  assert.equal(readLock(root).version, "v9.9.9");

  const asked = [];
  const tool = await ensureBinary("tool", { root, target: "linux-amd64", fetchImpl: stubFetch(binary, { asked }) });
  assert.equal(tool, join(root, "rs/target/schema-bridge/v9.9.9/tool"));
  assert.equal(statSync(tool).mode & 0o777, 0o755, "a binary is executable");

  const placed = await ensureWasm("m.wasm", { root, fetchImpl: stubFetch(module, { asked }) });
  assert.equal(placed, join(wasmDir(root), "m.wasm"));
  assert.equal(placed, join(root, "rs/target/llo-wasm/m.wasm"));

  assert.deepEqual(asked, [
    "https://github.com/example/release/releases/download/v9.9.9/tool-linux-amd64",
    "https://github.com/example/release/releases/download/v9.9.9/m.wasm",
  ]);

  // Warm now: neither call fetches again.
  assert.equal(await ensureBinary("tool", { root, target: "linux-amd64", fetchImpl: noFetch }), tool);
  assert.equal(await ensureWasm("m.wasm", { root, fetchImpl: noFetch }), placed);
});

test("a call that names no checkout is refused, and so is a checkout with no lock", async (t) => {
  await assert.rejects(() => ensureBinary("tool"), /a checkout directory is required/);
  await assert.rejects(() => ensureWasm("m.wasm", {}), /a checkout directory is required/);
  assert.throws(() => readLock(""), /a checkout directory is required/);
  assert.throws(() => wasmDir(undefined), /a checkout directory is required/);

  const empty = checkoutWith(t);
  await assert.rejects(() => ensureBinary("tool", { root: empty, fetchImpl: noFetch }), /schema-bridge\.lock\.json/);
});

// ── The refusal ───────────────────────────────────────────────────────────

test("a payload that does not match the pinned digest fails closed", async (t) => {
  const root = checkoutWith(t);
  const asked = [];
  await assert.rejects(
    () => ensureBinary("capnpc-schema-bridge-zod", {
      root,
      lock: LOCK,
      target: "linux-amd64",
      fetchImpl: stubFetch(Buffer.from("not the real generator"), { asked }),
      wait: () => assert.fail("a body that arrived whole is not asked for again"),
    }),
    /DIGEST MISMATCH/,
  );
  assert.deepEqual(readdirSync(root), [], "a rejected payload must not be written");
  // The bytes arrived, and they are not the pinned ones: the replacement the
  // pin exists to catch, which asking again would only fetch again.
  assert.equal(asked.length, 1);
});

test("a download failure is an error, not a silent skip", async (t) => {
  const asked = [];
  await assert.rejects(
    () => ensureBinary("capnpc-schema-bridge-zod", {
      root: checkoutWith(t),
      lock: LOCK,
      target: "linux-amd64",
      fetchImpl: stubFetch(Buffer.alloc(0), { ok: false, status: 404, asked }),
      wait: noWait([]),
    }),
    /download failed 404 .*; asked 3 times more: 404; 404; 404$/,
  );
  assert.equal(asked.length, 4);
});

// ── Asking again ──────────────────────────────────────────────────────────

test("a failed transfer is asked for again after curl's waits, and the asset then answered is used", async (t) => {
  const binary = Buffer.from("a generator");
  const root = pinning(t, binary);
  const cancelled = [];
  const asked = [];
  const waits = [];
  const fetchImpl = answering([
    // A gateway's answer: its body is cancelled, never read.
    async () => ({
      ok: false,
      status: 504,
      body: { cancel: async () => { cancelled.push(504); } },
      arrayBuffer: () => assert.fail("the body of an answer that is no success is not read"),
    }),
    noAnswer(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
    // A success whose body is cut short.
    async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => { throw new TypeError("terminated", { cause: new Error("other side closed") }); },
    }),
    async () => ({ ok: true, status: 200, arrayBuffer: async () => bufferOf(binary) }),
  ], asked);
  const path = await ensureBinary("tool", { root, target: "linux-amd64", fetchImpl, wait: noWait(waits) });
  assert.deepEqual(readFileSync(path), binary);
  assert.equal(asked.length, 4);
  assert.deepEqual(new Set(asked).size, 1, "each request asks for the same asset");
  // curl's waits for --retry: a second, then twice the last.
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.deepEqual(waits, [...RETRY_WAITS_MS]);
  assert.deepEqual(cancelled, [504]);
});

test("a download that fails every time says what each request was answered", async (t) => {
  const binary = Buffer.from("a generator");
  const root = pinning(t, binary);
  const url = "https://github.com/example/release/releases/download/v9.9.9/tool-linux-amd64";
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" });
  const fetchImpl = answering([
    async () => ({ ok: false, status: 502 }),
    noAnswer(refused),
    async () => ({ ok: false, status: 503 }),
    async () => ({ ok: true, status: 200, arrayBuffer: async () => { throw new TypeError("terminated"); } }),
  ]);
  await assert.rejects(
    () => ensureBinary("tool", { root, target: "linux-amd64", fetchImpl, wait: noWait([]) }),
    (error) => {
      assert.equal(
        error.message,
        `schema-bridge: download failed 502 ${url}; asked 3 times more: ` +
          "(fetch failed: connect ECONNREFUSED 127.0.0.1:443); 503; 200 (its body was cut short: terminated)",
      );
      return true;
    },
  );
  assert.deepEqual(readdirSync(root).sort(), [LOCK_FILE], "nothing is written for a download that failed");
});

test("a stop while a download waits to ask again ends it, and nothing more is asked", async (t) => {
  const binary = Buffer.from("a generator");
  const root = pinning(t, binary);
  const stopping = new AbortController();
  const asked = [];
  const fetchImpl = answering([
    async () => {
      stopping.abort(new Error("stopped by SIGTERM"));
      return { ok: false, status: 503 };
    },
  ], asked);
  // The platform's wait, which a stop ends at once.
  const started = Date.now();
  await assert.rejects(
    () => ensureBinary("tool", { root, target: "linux-amd64", fetchImpl, signal: stopping.signal }),
    /stopped by SIGTERM/,
  );
  assert.equal(asked.length, 1);
  assert.ok(Date.now() - started < RETRY_WAITS_MS[0], "the stop ended the wait");
});

test("through the platform's fetch, an answer that is no success and a body cut short are asked for again", async (t) => {
  const binary = Buffer.from("a generator, served on loopback");
  let served = 0;
  const server = createServer((_req, res) => {
    served += 1;
    if (served === 1) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("the release is busy");
    } else if (served === 2) {
      // A success whose connection closes before its body is all sent.
      res.writeHead(200, { "content-length": String(binary.length) });
      res.write(binary.subarray(0, 5), () => res.socket.destroy());
    } else {
      res.writeHead(200, { "content-length": String(binary.length) });
      res.end(binary);
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => {
    server.closeAllConnections();
    server.close(done);
  }));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const root = pinning(t, binary);
  const waits = [];
  const fetchImpl = (_url, init) => fetch(`http://127.0.0.1:${port}/tool-linux-amd64`, init);
  const path = await ensureBinary("tool", { root, target: "linux-amd64", fetchImpl, wait: noWait(waits) });
  assert.deepEqual(readFileSync(path), binary);
  assert.equal(served, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test("a download ends when its signal is aborted, and leaves nothing in the cache", async (t) => {
  const binary = Buffer.from("a worker");
  const root = checkoutWith(t, {
    repo: "example/release",
    version: "v9.9.9",
    binaries: { tool: { "linux-amd64": sha256(binary) } },
  });
  const stopping = new AbortController();
  const given = [];
  // A fetch as the platform's is: it rejects with the reason its signal was
  // aborted with.
  const fetchImpl = async (_url, options) => {
    given.push(options?.signal);
    stopping.abort(new Error("stopped by SIGINT"));
    options.signal.throwIfAborted();
    return { ok: true, status: 200, arrayBuffer: async () => binary.buffer };
  };
  await assert.rejects(
    () => ensureBinary("tool", { root, target: "linux-amd64", fetchImpl, signal: stopping.signal }),
    /stopped by SIGINT/,
  );
  assert.deepEqual(given, [stopping.signal]);
  assert.equal(existsSync(join(root, "rs/target/schema-bridge/v9.9.9")), false);
});

test("a binary with no pinned digest is refused rather than fetched unverified", async () => {
  await assert.rejects(
    () => ensureBinary("capnpc-schema-bridge-not-pinned", { root: ROOT, target: "linux-amd64", fetchImpl: noFetch }),
    /no pinned digest/,
  );
});

// ── The warm-cache path is real ───────────────────────────────────────────

test("a previously fetched binary resolves without network access", async (t) => {
  // Skips when cold: the first fetch is a network operation and this suite
  // must not require one. When warm, it proves `task lint` stays offline-
  // capable — the reason for caching at all.
  const target = assetTarget();
  const expected = LOCK.binaries["capnpc-schema-bridge-zod"]?.[target];
  const cached = resolve(ROOT, "rs/target/schema-bridge", LOCK.version, "capnpc-schema-bridge-zod");
  if (!expected || !existsSync(cached)) {
    t.skip("generator not fetched yet on this host");
    return;
  }
  assert.equal(await ensureBinary("capnpc-schema-bridge-zod", { root: ROOT, target, fetchImpl: noFetch }), cached);
});

test("sha256 helper matches the digest of a known input", () => {
  // Guards the comparison itself — a hash function that returned a constant
  // would make every verification above pass vacuously.
  assert.equal(
    sha256(Buffer.from("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

// ── wasm32 modules (cloister-dbe9c3) ──────────────────────────────────────

test("a wasm module that does not match its pinned digest fails closed", async (t) => {
  const root = checkoutWith(t);
  await assert.rejects(
    () => ensureWasm("leyline_sign.wasm", { root, lock: LOCK, fetchImpl: stubFetch(Buffer.from("not wasm")) }),
    /DIGEST MISMATCH/,
  );
  assert.equal(existsSync(join(wasmDir(root), "leyline_sign.wasm")), false, "a rejected payload must not be written");
});

test("an unpinned wasm module is refused rather than fetched unverified", async () => {
  await assert.rejects(
    () => ensureWasm("leyline_unpinned.wasm", { root: ROOT, fetchImpl: noFetch }),
    /no pinned digest/,
  );
});

test("a matching payload is written and its path returned", async (t) => {
  const dir = checkoutWith(t);
  const bytes = Buffer.from("pretend module");
  const lock = { ...LOCK, wasm: { "m.wasm": sha256(bytes) } };
  const p = await ensureWasm("m.wasm", { root: ROOT, lock, dir, fetchImpl: stubFetch(bytes) });
  assert.equal(p, join(dir, "m.wasm"), "a directory the caller names is where the module goes");
  assert.equal(sha256(readFileSync(p)), sha256(bytes));
});

// ── The cache path is replaced, never written in place (cloister-fb0616) ───
//
// Parallel lint tasks resolve the same generator. Writing the cache path in
// place let one task exec a file another was still writing: "Text file busy".

test("a stale cached file is replaced by rename, not rewritten in place", async (t) => {
  const root = checkoutWith(t);
  const bytes = Buffer.from("the real module");
  const lock = { ...LOCK, wasm: { "m.wasm": sha256(bytes) } };
  const cached = join(wasmDir(root), "m.wasm");
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, "half-writ");
  const staleInode = statSync(cached).ino;
  const p = await ensureWasm("m.wasm", { root, lock, fetchImpl: stubFetch(bytes) });
  assert.equal(p, cached);
  assert.equal(sha256(readFileSync(p)), sha256(bytes));
  // An in-place write keeps the inode; a rename gives the path a new one. A
  // process that exec'd the old inode is unaffected only by the second.
  assert.notEqual(statSync(p).ino, staleInode, "the cache path must name a new file");
});

test("concurrent fetches of one asset both succeed and leave only the asset", async (t) => {
  const root = checkoutWith(t);
  const bytes = Buffer.from("the real module");
  const lock = { ...LOCK, wasm: { "m.wasm": sha256(bytes) } };
  const paths = await Promise.all(
    [1, 2, 3, 4].map(() => ensureWasm("m.wasm", { root, lock, fetchImpl: stubFetch(bytes) })),
  );
  for (const p of paths) assert.equal(sha256(readFileSync(p)), sha256(bytes));
  assert.deepEqual(readdirSync(wasmDir(root)), ["m.wasm"], "no partial file is left behind");
});
