// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the workerd this repository pins does with a request whose caller
// goes away.
//
// The vault's Durable Object makes each request to an upstream that carries
// a credential, and a caller that goes away stops it (ADR-0082, amended
// 2026-12-23). The object is not told. A request it makes runs on when the
// caller of the RPC that asked for it goes away: until the upstream answers,
// and once the answer is on its way back, until the upstream next sends a
// byte of its body, so an upstream that holds its answer open, as an event
// stream does between events, holds the request open too. So the gateway
// hands the vault a lifeline with each call, a stream it never writes and
// holds for as long as its own request lasts, and the vault aborts its
// request to the upstream when the lifeline breaks. The answer returns as
// the object got it: a stream the gateway read it through to see where it
// ends would send it with no length. These tests run workerd on what that
// rests on, so a workerd that changes one fails here:
//
//   - a stream passed over RPC to a Durable Object breaks there when the
//     caller's request ends: when the caller goes away before the upstream
//     answers, when it goes away while the answer is read, and when it has
//     read the answer to its end. A request ends once the work it keeps
//     under `waitUntil` has ended too, so a stream passed by one that keeps
//     some holds until then, whenever its caller went: the vault's route
//     keeps none;
//   - a stream received over RPC that breaks while it is read as a body
//     is (`arrayBuffer`), as the vault reads its lifeline, leaves no
//     rejection unhandled in the object's isolate, where one a reader reads
//     leaves one of workerd's own;
//   - a request the object made with a signal it then aborts is stopped at
//     the upstream, before the upstream answers and while its body is read,
//     and an abort once the caller has the answer whole changes nothing: the
//     upstream had ended it, and the caller has it framed as the upstream
//     framed it;
//   - a request a Worker makes for its own caller (the audit passthrough's)
//     is stopped when that caller goes away, with no lifeline;
//   - a promise the object keeps of what it asked for comes to its end though
//     the caller that had it ask has gone, and the callers that come after are
//     given it. So the vault may keep that of its key, where what the
//     gateway's Worker keeps for several requests is a `SharedAsk`'s
//     (ADR-0006, amended 2026-12-31; `lint/test/kept-promises.test.mjs`).
//
// The Workers are written on the gateway's compatibility date and flags, as
// `wrangler.toml` states them, and the Durable Object is the gateway's
// Worker's own, as the vault is. The caller is an HTTP client on a unix
// socket, and the upstream a listener on loopback, which sees whether it
// ended each answer or had its connection closed first. Nothing else is
// reached.
//
// Run with:
//   node --test lint/test/workerd-caller-departure.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { eventually } from "../../cli/test/fixtures/stand-ins.mjs";
import { wholeAnswer } from "../lib/whole-answer.mjs";
import { get, sandbox, startWorkerd, stopWorkerd } from "../lib/workerd-run.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The gateway's compatibility date and flags, as its wrangler.toml states them. */
const GATEWAY = (() => {
  const config = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8"));
  return { date: String(config.compatibility_date), flags: (config.compatibility_flags ?? []).map(String) };
})();

// The gateway's part. `answer` is the vault's request: made with a signal
// the object aborts when the call's lifeline breaks, which it reads as the
// vault does and records, with whether the upstream had answered by then and
// how the abort went. Its answer returns as fetch() gave it. The route holds the lifeline for as long
// as its request lasts, as the vault's driver does. `kept` asks the vault the
// same way, keeping work of its own under `waitUntil` while it does, as the
// MCP edge keeps its roots fan-out (`AfterAnswer`, src/router.ts). `direct`
// is a request the Worker makes for its own caller, as the audit passthrough
// is. The Worker records each rejection its isolate leaves unhandled, the
// object's included (`/unhandled`), and each test asks for them at its end.
// `shared` asks the object for what it asks the upstream for once, and keeps.
const GATEWAY_MODULE = `import { DurableObject } from "cloudflare:workers";

const unhandled = [];
addEventListener("unhandledrejection", (event) => {
  unhandled.push(String(event.reason));
});

export class Vault extends DurableObject {
  async answer(url, lifeline) {
    const stop = new AbortController();
    let answered = false;
    this.ctx.waitUntil((async () => {
      try {
        await new Response(lifeline).arrayBuffer();
      } catch (err) {
        let abort = "returned";
        try {
          stop.abort(err);
        } catch (thrown) {
          abort = "threw " + String(thrown);
        }
        await this.ctx.storage.put("lifeline", { broke: true, answered, abort });
      }
    })());
    try {
      const response = await fetch(url, { signal: stop.signal });
      answered = true;
      return { response };
    } catch {
      return { stopped: stop.signal.aborted };
    }
  }
  async lifeline() {
    return (await this.ctx.storage.get("lifeline")) ?? { broke: false };
  }
  shared(url) {
    this.asked ??= fetch(url).then((answer) => answer.text());
    return this.asked;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const [, kind, id] = url.pathname.split("/");
    if (kind === "ready") return new Response("ready");
    if (kind === "unhandled") return Response.json(unhandled);
    const vault = () => env.VAULT.get(env.VAULT.idFromName(id));
    if (kind === "lifeline") return Response.json(await vault().lifeline());
    const base = "http://127.0.0.1:" + url.searchParams.get("port");
    if (kind === "direct") return fetch(base + "/direct/" + id);
    if (kind === "shared") return new Response(await vault().shared(base + "/keep/" + id));
    if (kind === "kept") ctx.waitUntil(fetch(base + "/keep/" + id + "-kept").then((kept) => kept.text()));
    const lifeline = new TransformStream();
    const outcome = await vault().answer(base + "/" + (kind === "kept" ? "held" : kind) + "/" + id, lifeline.readable);
    return outcome.response ?? Response.json(outcome);
  },
};
`;

/** The config: the gateway's Worker on a unix socket, reaching loopback alone. */
function configFor(dir) {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "gateway", worker = (
        compatibilityDate = "${GATEWAY.date}",
        compatibilityFlags = ${JSON.stringify(GATEWAY.flags)},
        modules = [ ( name = "gateway.js", esModule = embed "gateway.js" ) ],
        durableObjectNamespaces = [ ( className = "Vault", uniqueKey = "caller-departure" ) ],
        durableObjectStorage = ( inMemory = void ),
        bindings = [ ( name = "VAULT", durableObjectNamespace = "Vault" ) ],
      ) ),
    ( name = "internet", network = ( allow = ["local"] ) ),
  ],
  sockets = [
    ( name = "http", address = "unix:${join(dir, "gateway.sock")}", http = (), service = "gateway" ),
  ],
);
`;
}

/**
 * A listener on loopback. A request to `/whole/<id>` gets five bytes with
 * their length; one to `/body/<id>` its head and a first line, and no more;
 * one to `/keep/<id>` no answer until `release(id)`; one to `/held/<id>` or
 * `/direct/<id>` none. `until(id, event)` resolves, and `has(id, event)` is
 * true, once the request of that id has `arrived`, once its answer has
 * `ended`, or once its connection was `cut` before the listener ended it.
 */
async function upstreamListener() {
  const seen = new Set();
  const kept = new Map();
  const server = createServer((req, res) => {
    const [, kind, id] = new URL(req.url, "http://upstream").pathname.split("/");
    res.on("close", () => seen.add(`${id} ${res.writableEnded ? "ended" : "cut"}`));
    if (kind === "whole") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "5" });
      res.end("hello");
    } else if (kind === "body") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first\n");
    } else if (kind === "keep") {
      kept.set(id, res);
    }
    seen.add(`${id} arrived`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: server.address().port,
    until: (id, event) => eventually(() => seen.has(`${id} ${event}`), () => `the upstream has not seen "${id} ${event}"`),
    has: (id, event) => seen.has(`${id} ${event}`),
    release(id) {
      kept.get(id).end("released");
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * Ask the gateway for `path` on its socket as a caller that goes away: once
 * `ready` resolves, or once the answer's first bytes arrive when `ready` is
 * "answer", the caller closes its connection.
 */
function callAndLeave(socketPath, path, ready) {
  const req = request({ socketPath, path, method: "GET", agent: false });
  req.on("error", () => {
    // The caller tears its own connection down; what that does to its
    // request is the test's to see at the upstream.
  });
  if (ready === "answer") {
    req.on("response", (res) => res.once("data", () => req.destroy()));
  } else {
    ready.then(() => req.destroy(), () => req.destroy());
  }
  req.end();
}

/** Ask the gateway for `path` and read the answer to its end. */
async function callAndRead(socketPath, path) {
  const { status, headers, text: body } = await wholeAnswer(request({ socketPath, path, agent: false }).end());
  return { status, length: headers["content-length"], body };
}

/**
 * Run `body` with workerd serving the gateway and the upstream listening,
 * then hold the gateway's isolate to leaving no rejection unhandled. Each
 * test has seen what it waits for by then, a lifeline's break the last of
 * it, and workerd reports a rejection no handler took in the turn it was
 * made.
 */
async function withGateway(body) {
  const dir = sandbox("caller-departure-");
  const upstream = await upstreamListener();
  let workerd;
  try {
    writeFileSync(join(dir, "gateway.js"), GATEWAY_MODULE);
    writeFileSync(join(dir, "config.capnp"), configFor(dir));
    const socket = join(dir, "gateway.sock");
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], [socket], { path: "/ready" });
    const query = `?port=${upstream.port}`;
    const lifeline = (id) =>
      eventually(async () => {
        const seen = JSON.parse((await get(socket, `/lifeline/${id}${query}`)).body);
        return seen.broke ? seen : undefined;
      }, () => `the lifeline of "${id}" has not broken`);
    await body({ socket, upstream, query, lifeline });
    assert.deepEqual(JSON.parse((await get(socket, "/unhandled")).body), [], "the gateway's isolate left a rejection unhandled");
  } finally {
    if (workerd) await stopWorkerd(workerd);
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a lifeline passed over RPC breaks at the Durable Object when its caller goes away before the upstream answers, and the request the object stops then is stopped at the upstream", async () => {
  await withGateway(async ({ socket, upstream, query, lifeline }) => {
    callAndLeave(socket, `/held/one${query}`, upstream.until("one", "arrived"));
    await upstream.until("one", "cut");
    assert.deepEqual(await lifeline("one"), { broke: true, answered: false, abort: "returned" });
  });
});

test("a lifeline passed over RPC breaks at the Durable Object when its caller goes away while the answer it returned is read, and the request the object stops then is stopped at the upstream", async () => {
  await withGateway(async ({ socket, upstream, query, lifeline }) => {
    callAndLeave(socket, `/body/two${query}`, "answer");
    await upstream.until("two", "cut");
    assert.deepEqual(await lifeline("two"), { broke: true, answered: true, abort: "returned" });
  });
});

test("a lifeline passed over RPC breaks at the Durable Object when its caller has read the answer to its end, and the abort then changes nothing", async () => {
  await withGateway(async ({ socket, upstream, query, lifeline }) => {
    assert.deepEqual(await callAndRead(socket, `/whole/three${query}`), { status: 200, length: "5", body: "hello" });
    assert.deepEqual(await lifeline("three"), { broke: true, answered: true, abort: "returned" });
    await upstream.until("three", "ended");
  });
});

// The caller goes once the vault's request and the work the gateway keeps
// have both reached the upstream. A lifeline that broke with its caller
// would break within a few milliseconds of it (the first test), so after
// KEPT_MS one that holds is one the kept work holds, and it breaks once that
// work ends.
const KEPT_MS = 500;

test("a lifeline passed over RPC holds while the request that passed it keeps work under waitUntil, though its caller has gone, and breaks once that work ends", async () => {
  await withGateway(async ({ socket, upstream, query, lifeline }) => {
    const reached = Promise.all([upstream.until("five", "arrived"), upstream.until("five-kept", "arrived")]);
    callAndLeave(socket, `/kept/five${query}`, reached);
    await reached;
    await new Promise((done) => setTimeout(done, KEPT_MS));
    assert.equal(upstream.has("five", "cut"), false, "the vault's request was stopped while the gateway kept work under waitUntil");
    upstream.release("five-kept");
    await upstream.until("five-kept", "ended");
    await upstream.until("five", "cut");
    assert.deepEqual(await lifeline("five"), { broke: true, answered: false, abort: "returned" });
  });
});

test("a request a Worker makes for its caller is stopped at the upstream when the caller goes away", async () => {
  await withGateway(async ({ socket, upstream, query }) => {
    callAndLeave(socket, `/direct/four${query}`, upstream.until("four", "arrived"));
    await upstream.until("four", "cut");
  });
});

test("a promise a Durable Object keeps of what it asked for comes to its end though the caller that had it ask has gone, and the next caller is given it", async () => {
  await withGateway(async ({ socket, upstream, query }) => {
    const reached = upstream.until("six", "arrived");
    callAndLeave(socket, `/shared/six${query}`, reached);
    await reached;
    // The gateway has answered another caller since that one left.
    await get(socket, "/ready");
    assert.equal(upstream.has("six", "cut"), false, "what the object asked for was stopped when its caller left");
    const next = callAndRead(socket, `/shared/six${query}`);
    upstream.release("six");
    assert.deepEqual(await next, { status: 200, length: "8", body: "released" });
  });
});
