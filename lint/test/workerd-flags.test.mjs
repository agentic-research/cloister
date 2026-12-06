// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The compatibility flags that have been read (lint/lib/workerd-flags.mjs),
// held to the workerd this repository pins.
//
// lint:bundle-isolation Inv 1 admits a cluster-tier Worker's compatibility
// date when every flag the pinned workerd turns on at it has been read. These
// tests hold what that rests on:
//
//   - the list is the binary's: the flags read are the flags it turns on at
//     the date its package names, none missing and none extra, so a workerd
//     that turns on another fails here until the flag is read;
//   - what workerd tells a Worker of its flags is what the rail takes it to
//     be: every flag not marked experimental, the same with and without
//     `--experimental`, and the rest only to a Worker that sets
//     `experimental`;
//   - a date workerd refuses is answered with what workerd wrote;
//   - what the rail says of a date, for each of the ways one fails.
//
// And three readings in that file that say what a flag gives a Worker, where
// a test can hold the binary to the reading:
//
//   - which names a date adds to a Worker's global scope and to the `ctx` its
//     handlers are given, and which members `navigator` has. A workerd that
//     gives a Worker another fails here. Say what it is, and if it asks for
//     something, have lint/lib/workerd-run.mjs's probe ask by it;
//   - what a date gives the stub of a `service` binding: with `rpc`, a call
//     to any method the bound Worker's entrypoint has, and to nothing that is
//     not one;
//   - what `ctx.exports` names: the Worker's own exports.
//
// What they cannot hold is the reading of the other flags, which is of
// workerd's schema and not of its behaviour, and the modules a Worker can
// import, which nothing lists.
//
// Run with:
//   node --test lint/test/workerd-flags.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { EXPERIMENTAL, READ_FLAGS, READ_NAMES, dateProblems, flagsAt, flagsOn } from "../lib/workerd-flags.mjs";
import { EARLY_DATE, WORKERD_VERSION, compatibilityDate, getJson, sandbox, startWorkerd, stopWorkerd } from "../lib/workerd-run.mjs";

// The two dates the readings are held at: one before any flag's, and the one
// the pinned workerd's package names.
const DATES = { early: EARLY_DATE, late: compatibilityDate };

/**
 * Run workerd on Workers of one module, and ask each for "/".
 *
 * @param {{module: string, workers: Record<string, string>, services?: string[], options?: string[]}} run
 *   the module; by Worker name, the fields each sets beside it, as Cap'n
 *   Proto text; other services, each an entry of `services`; and workerd's
 *   options, before the config
 * @returns {Promise<Record<string, unknown>>} by Worker name, what it answered, read as JSON
 */
async function askWorkers({ module, workers, services = [], options = [] }) {
  const dir = sandbox("workerd-flags-test-");
  const socket = (name) => join(dir, `${name}.sock`);
  let workerd;
  try {
    writeFileSync(join(dir, "worker.js"), module);
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${Object.entries(workers)
  .map(([name, fields]) => `    ( name = "${name}", worker = ( modules = [ ( name = "worker.js", esModule = embed "worker.js" ) ], ${fields} ) ),`)
  .join("\n")}
${services.map((service) => `    ${service},`).join("\n")}
  ],
  sockets = [
${Object.keys(workers)
  .map((name) => `    ( name = "${name}", address = "unix:${socket(name)}", http = (), service = "${name}" ),`)
  .join("\n")}
  ],
);
`,
    );
    workerd = await startWorkerd(["serve", ...options, join(dir, "config.capnp")], Object.keys(workers).map(socket));
    const out = {};
    for (const name of Object.keys(workers)) out[name] = await getJson(socket(name), "/");
    return out;
  } finally {
    if (workerd) await stopWorkerd(workerd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One Worker for each of the two dates, each setting `fields` beside its date. */
const atBothDates = (fields = "") => Object.fromEntries(Object.entries(DATES).map(([when, date]) => [when, `compatibilityDate = "${date}"${fields}`]));

// ── The list, held to the binary ────────────────────────────────────────────

test("every flag that has been read is one the pinned workerd reports, written once, with what it changes and why that leaves a Worker held", async () => {
  const report = await flagsAt(compatibilityDate);
  assert.deepEqual(
    READ_NAMES.filter((name) => !(name in report.named)),
    [],
    `workerd ${WORKERD_VERSION} reports no flag of these names`,
  );
  assert.deepEqual(
    READ_NAMES.filter((name, at) => READ_NAMES.indexOf(name) !== at),
    [],
    "a flag is written under two reasons, and it is read for one",
  );
  for (const [reason, { leaves, flags }] of Object.entries(READ_FLAGS)) {
    assert.ok(typeof leaves === "string" && leaves.length > 0, `${reason} does not say why its flags leave a Worker held`);
    assert.ok(Object.keys(flags).length > 0, `${reason} holds no flag`);
    for (const [name, changes] of Object.entries(flags)) assert.ok(typeof changes === "string" && changes.length > 0, `${name} does not say what it changes`);
  }
});

test("the flags read are the flags the pinned workerd turns on at the date its package names: none missing, none extra", async () => {
  const report = await flagsAt(compatibilityDate);
  const { on, differs } = flagsOn(report);
  assert.deepEqual(differs, []);
  assert.deepEqual(
    on.filter((name) => !READ_NAMES.includes(name)),
    [],
    `workerd ${WORKERD_VERSION} turns these on at ${compatibilityDate} and nobody has read them. lint/lib/workerd-flags.mjs says how a flag is read`,
  );
  assert.deepEqual(
    READ_NAMES.filter((name) => !on.includes(name)),
    [],
    `these are written as read and workerd ${WORKERD_VERSION} does not turn them on at ${compatibilityDate}, so nothing holds what is written of them`,
  );
  assert.deepEqual(dateProblems(report), []);
});

test("a date before any flag's turns on the one flag workerd turns on at every date", async () => {
  const report = await flagsAt(EARLY_DATE);
  assert.deepEqual(flagsOn(report), { on: ["r2_public_beta_bindings"], differs: [] });
  assert.deepEqual(dateProblems(report), []);
});

// ── What workerd tells a Worker of its flags ────────────────────────────────

const FLAGS_MODULE = "export default { fetch() { return Response.json(globalThis.Cloudflare.compatibilityFlags); } };";

test("workerd tells a Worker that sets no flag the same with and without --experimental, and tells one that sets `experimental` of more flags, none of them on", async () => {
  // The rail asks a workerd started with --experimental, and a host may be
  // started with or without it.
  const without = await askWorkers({ module: FLAGS_MODULE, workers: atBothDates() });
  for (const [when, date] of Object.entries(DATES)) {
    const { plain, named } = await flagsAt(date);
    assert.deepEqual(without[when], plain, `a Worker dated ${date}`);
    // Every flag the first Worker is told of, the second is told the same.
    assert.deepEqual(flagsOn({ plain, named }).differs, [], `a Worker dated ${date}`);
    // The second is told of more, and of those only the flag it set is on.
    const more = Object.keys(named).filter((name) => !(name in plain));
    assert.ok(more.length > 1, `a Worker dated ${date} that sets \`${EXPERIMENTAL}\` is told of no flag beyond the ones any Worker is, so asking it adds nothing`);
    assert.deepEqual(
      more.filter((name) => named[name]),
      [EXPERIMENTAL],
      `a Worker dated ${date}`,
    );
    // The flag workerd refuses a Python module without: reported, and off.
    assert.equal(plain.python_workers, false, `a Worker dated ${date}`);
  }
});

test("a date workerd does not take is answered with what workerd wrote", async () => {
  const later = await flagsAt("2999-12-31");
  assert.deepEqual(Object.keys(later), ["date", "refused"]);
  assert.match(later.refused, /^service probe: This Worker requires compatibility date "2999-12-31", but the newest date supported by this server binary is "\d{4}-\d{2}-\d{2}"\.$/);
  assert.deepEqual(dateProblems(later), [
    `is dated "2999-12-31", and workerd ${WORKERD_VERSION} does not start a Worker of that date (Inv 1, ADR-0013). Asked with one, it wrote:\n${later.refused}`,
  ]);

  const unreadable = await flagsAt("not-a-date");
  assert.deepEqual(unreadable, { date: "not-a-date", refused: "service probe: Invalid compatibility date: not-a-date" });
  // One with no characters is a date workerd reads, and refuses as it does any other.
  assert.deepEqual(await flagsAt(""), { date: "", refused: "service probe: Invalid compatibility date:" });
});

test("a date that cannot be written into a config is not asked, and is refused for that", async () => {
  // The config is Cap'n Proto text, and this file writes into one only the
  // characters it knows read back unchanged. Nothing is said to be on or off.
  const report = await flagsAt("2026-05-11\u00e9");
  assert.deepEqual(Object.keys(report), ["date", "unasked"]);
  assert.deepEqual(dateProblems(report), [
    `is dated "2026-05-11\u00e9", which could not be written into a config to ask workerd ${WORKERD_VERSION} what it turns on (Inv 1, ADR-0013): ${report.unasked}.`,
  ]);
});

// ── What the rail says of a date ────────────────────────────────────────────

test("a date is refused for a flag it turns on that has not been read, and for that flag alone", async () => {
  const report = await flagsAt(compatibilityDate);
  const [unread] = flagsOn(report).on;
  const [problem, ...others] = dateProblems(
    report,
    READ_NAMES.filter((name) => name !== unread),
  );
  assert.deepEqual(others, []);
  assert.equal(
    problem,
    `is dated "${compatibilityDate}". At that date workerd ${WORKERD_VERSION} turns on 1 flag(s) that nobody has read for what they reach: ${unread}. ` +
      `A date turns a flag on as setting it would, and a cluster-tier Worker runs under no flag that has not been read (Inv 1, ADR-0013). ` +
      `Give the Worker an earlier date, or read each flag: lint/lib/workerd-flags.mjs says how, and holds the ones that have been.`,
  );
  // With nothing read, every flag the date turns on is named.
  assert.match(dateProblems(report, [])[0], new RegExp(`turns on ${flagsOn(report).on.length} flag\\(s\\) that nobody has read`));
});

test("a flag only a Worker that sets `experimental` is told of counts as on, and a date the two Workers are told differently of is refused", () => {
  // Reports as workerd gives them, written here: no workerd reports these.
  const hidden = { date: "2000-01-01", plain: { read: true }, named: { read: true, [EXPERIMENTAL]: true, hidden: true } };
  assert.deepEqual(flagsOn(hidden), { on: ["hidden", "read"], differs: [] });
  assert.match(dateProblems(hidden, ["read"])[0], /turns on 1 flag\(s\) that nobody has read for what they reach: hidden\./);
  assert.deepEqual(dateProblems({ ...hidden, named: { ...hidden.named, hidden: false } }, ["read"]), []);

  const told = { date: "2000-01-01", plain: { read: true, other: false }, named: { read: false, other: false, [EXPERIMENTAL]: true } };
  assert.deepEqual(flagsOn(told).differs, ["read"]);
  assert.match(dateProblems(told, ["read"])[0], /^is dated "2000-01-01"\. At that date workerd \S+ tells a Worker that sets `experimental` something else about read than it tells one that sets no flag\./);
});

// ── What a date gives a Worker ──────────────────────────────────────────────

// Answers with every name in the Worker's global scope, every member of
// `navigator` where there is one, and every member of the `ctx` its handler
// is given with what kind of thing it is.
const SCOPE_MODULE = `const namesOf = (object) => {
  const names = new Set();
  for (let o = object; o && o !== Object.prototype && o !== Function.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  }
  return [...names].sort();
};
export default {
  fetch(request, env, ctx) {
    return Response.json({
      globals: namesOf(globalThis),
      navigator: typeof navigator === "object" ? namesOf(navigator) : null,
      ctx: Object.fromEntries(namesOf(ctx).map((name) => [name, typeof ctx[name]])),
    });
  },
};
`;

const words = (text) => text.trim().split(/\s+/);

// A Worker's global scope at a date before any flag's.
const EARLY_GLOBALS = words(`
  AbortController AbortSignal AggregateError Array ArrayBuffer AsyncDisposableStack Atomics BigInt BigInt64Array BigUint64Array
  Blob Body Boolean ByteLengthQueuingStrategy Cache CacheStorage CloseEvent Cloudflare CompressionStream CountQueuingStrategy
  Crypto CryptoKey CustomEvent DOMException DataView Date DecompressionStream DisposableStack Error ErrorEvent EvalError Event
  EventSource EventTarget ExtendableEvent FetchEvent File FixedLengthStream Float16Array Float32Array Float64Array FormData
  Function HTMLRewriter Headers IdentityTransformStream Infinity Int16Array Int32Array Int8Array Intl Iterator JSON Map Math
  MessageEvent NaN Number Object Promise PromiseRejectionEvent Proxy RangeError ReadableStream ReadableStreamBYOBReader
  ReadableStreamDefaultReader ReferenceError Reflect RegExp Request Response ScheduledEvent ServiceWorkerGlobalScope Set
  SharedArrayBuffer String SubtleCrypto SuppressedError Symbol SyntaxError TailEvent TextDecoder TextDecoderStream TextEncoder
  TextEncoderStream TraceEvent TransformStream TypeError URIError URL URLPattern URLSearchParams Uint16Array Uint32Array
  Uint8Array Uint8ClampedArray WeakMap WeakSet WebAssembly WebSocket WebSocketPair WebSocketRequestResponsePair
  WorkerGlobalScope WritableStream WritableStreamDefaultWriter addEventListener atob btoa caches clearInterval clearTimeout
  console constructor crypto decodeURI decodeURIComponent dispatchEvent encodeURI encodeURIComponent escape eval fetch
  globalThis importScripts isFinite isNaN origin parseFloat parseInt performance queueMicrotask removeEventListener reportError
  scheduler self setInterval setTimeout structuredClone undefined unescape
`);
// What the package's date adds to it, and takes from it.
const ADDED_GLOBALS = words(`
  FinalizationRegistry MessageChannel MessagePort Navigator ReadableByteStreamController ReadableStreamBYOBRequest
  ReadableStreamDefaultController TransformStreamDefaultController WeakRef WritableStreamDefaultController navigator
`);
const REMOVED_GLOBALS = ["importScripts"];

const NAVIGATOR = ["constructor", "hardwareConcurrency", "language", "languages", "platform", "sendBeacon", "userAgent"];

// The `ctx` a handler is given. `cache` and `tracing` are there at both
// dates and are nothing: no flag a date turns on gives them a value.
const EARLY_CTX = { cache: "undefined", constructor: "function", passThroughOnException: "function", props: "object", tracing: "undefined", waitUntil: "function" };
const LATE_CTX = { ...EARLY_CTX, exports: "object" };

test("the names a date adds to a Worker's global scope and to its handlers' ctx, and the members of navigator", async () => {
  const { early, late } = await askWorkers({ module: SCOPE_MODULE, workers: atBothDates() });
  assert.deepEqual(early.globals, [...EARLY_GLOBALS].sort());
  assert.deepEqual(late.globals, [...EARLY_GLOBALS.filter((name) => !REMOVED_GLOBALS.includes(name)), ...ADDED_GLOBALS].sort());
  // Of the globals a Worker has, these ask for something with no binding:
  // fetch, WebSocket, EventSource and, at the late date, navigator (by
  // sendBeacon), which the outbound probe asks by; and caches, which the same
  // test file asks by. The probe also imports connect() from cloudflare:sockets.
  assert.equal(early.navigator, null);
  assert.deepEqual(late.navigator, NAVIGATOR);
  assert.deepEqual(early.ctx, EARLY_CTX);
  assert.deepEqual(late.ctx, LATE_CTX);
});

// GET / answers with what each of two stubs does: its fetch(), a method the
// bound Worker's entrypoint has, a name it does not have, and the bound
// Worker's own `env` and `ctx`, which are not methods of its entrypoint.
const CALLER_MODULE = `const call = async (stub, name, ...args) => {
  if (typeof stub[name] !== "function") return "no such method";
  try {
    return await stub[name](...args);
  } catch (e) {
    return "refused";
  }
};
export default {
  async fetch(request, env) {
    const out = {};
    for (const binding of ["CLASS", "OBJECT"]) {
      const stub = env[binding];
      out[binding] = {
        fetch: await (await stub.fetch("http://callee/")).text(),
        hello: await call(stub, "hello", "the caller"),
        absent: await call(stub, "absent"),
        env: await call(stub, "env"),
        ctx: await call(stub, "ctx"),
      };
    }
    return Response.json(out);
  },
};
`;
// The two ways a Worker writes an entrypoint, each with a method beside fetch().
const CALLEE_CLASS = `import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  fetch() { return new Response("the class's fetch"); }
  hello(who) { return "the class greets " + who; }
}`;
const CALLEE_OBJECT = `export default {
  fetch() { return new Response("the object's fetch"); },
  hello(who) { return "the object greets " + who; },
};`;

test("what a date gives the stub of a service binding: any method of the bound Worker's entrypoint, and nothing that is not one", async () => {
  // The bound Workers are of the early date: it is the calling Worker's date
  // that gives its stub RPC, whatever the bound Worker's.
  const callee = (name, module) => `( name = "${name}", worker = ( compatibilityDate = "${EARLY_DATE}", modules = [ ( name = "callee.js", esModule = ${JSON.stringify(module)} ) ] ) )`;
  const { early, late } = await askWorkers({
    module: CALLER_MODULE,
    workers: atBothDates(`, bindings = [ ( name = "CLASS", service = "callee-class" ), ( name = "OBJECT", service = "callee-object" ) ]`),
    services: [callee("callee-class", CALLEE_CLASS), callee("callee-object", CALLEE_OBJECT)],
  });
  const none = "no such method";
  assert.deepEqual(early, {
    CLASS: { fetch: "the class's fetch", hello: none, absent: none, env: none, ctx: none },
    OBJECT: { fetch: "the object's fetch", hello: none, absent: none, env: none, ctx: none },
  });
  // With `rpc`: every name is a call, and one the entrypoint has no method for is refused.
  assert.deepEqual(late, {
    CLASS: { fetch: "the class's fetch", hello: "the class greets the caller", absent: "refused", env: "refused", ctx: "refused" },
    OBJECT: { fetch: "the object's fetch", hello: "the object greets the caller", absent: "refused", env: "refused", ctx: "refused" },
  });
});

// GET / answers with what ctx.exports names, and what a call on each reaches.
const EXPORTS_MODULE = `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
const namesOf = (object) => {
  const names = new Set();
  for (let o = object; o && o !== Object.prototype && o !== Function.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) names.add(name);
  }
  return [...names].sort();
};
export class Other extends WorkerEntrypoint {
  greet() { return "this Worker's own class"; }
}
export class Kept extends DurableObject {}
export const plain = { fetch() { return new Response("this Worker's own object"); } };
export default {
  async fetch(request, env, ctx) {
    if (ctx.exports === undefined) return Response.json(null);
    return Response.json({
      names: Object.keys(ctx.exports).sort(),
      Other: await ctx.exports.Other.greet(),
      plain: await (await ctx.exports.plain.fetch("http://self/")).text(),
      Kept: namesOf(ctx.exports.Kept),
    });
  },
};
`;

test("what a date gives a Worker as ctx.exports: its own exports, and no way to an object of a Durable Object class it exports", async () => {
  const { early, late } = await askWorkers({ module: EXPORTS_MODULE, workers: atBothDates() });
  assert.equal(early, null);
  assert.deepEqual(late, {
    names: ["Kept", "Other", "default", "plain"],
    Other: "this Worker's own class",
    plain: "this Worker's own object",
    // A class, and nothing to call on it: no idFromName(), no get(). ADR-0013
    // gives a cluster-tier Worker no Durable Object, and Inv 1 refuses the
    // fields that would declare one.
    Kept: ["constructor"],
  });
});
