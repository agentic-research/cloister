// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a Worker's global outbound lets it reach, on the workerd this
// repository pins.
//
// ADR-0013 holds a compromised tool bundle by leaving its Worker no way to a
// network but the bindings its config declares. Until 2026-12-05 it said the
// way to do that was to set no `globalOutbound`, and that `fetch()` was then
// undefined. workerd's schema gives the field a default, the service
// "internet". These tests run workerd to show what follows, which is what
// lint:bundle-isolation Inv 1 holds a cluster-tier Worker to:
//
//   - a Worker that sets no `globalOutbound` can ask for a URL all the same,
//     and what it asks for goes to the service called "internet";
//   - what a Worker asks for with no binding is handed to its global
//     outbound, by every way its global scope gives it: `fetch()`,
//     `new WebSocket()`, `new EventSource()` and `navigator.sendBeacon()`. A
//     Worker named as one receives each of them, and a TCP `connect()` is
//     refused;
//   - so a Worker whose `globalOutbound` is the no-network Worker
//     (cli/lib/cluster/workerd-no-network.mjs) is answered by that Worker,
//     and nothing is dialled, whether it names an address or a hostname;
//   - a Worker that sets no `cacheApiOutbound` has no cache: the cache API
//     throws, and asks nothing of the Worker's global outbound. One that
//     sets it reaches the service it names, whatever its global outbound.
//     Inv 1 lets a cluster-tier Worker set no field but the ones it reads,
//     and this is the one of the others whose API a Worker can call
//     whatever its config says.
//
// Each is shown for a Worker of two compatibility dates: one before any
// flag's, and the one the pinned workerd's package names. Inv 1 admits a date
// by the flags it turns on (lint/lib/workerd-flags.mjs), and one of them
// gives a Worker a way of asking it did not have: `global_navigator`, whose
// `navigator` has `sendBeacon()`. The Worker of the early date has no
// `navigator`, and the Worker of the late one sends a beacon.
//
// sendBeacon() returns once its request is handed over, so a Worker cannot
// say what became of it. The other end can. Where one is expected, the test
// waits for it there. Where none is, the listener is read once workerd has
// exited and every connection made to it has been read to its end. A beacon
// workerd had not yet handed over when it was stopped would be missed by
// that, and so by "nothing is dialled" for a beacon: where a beacon goes is
// what the recording Worker shows, and lint/test/workerd-network-calls.test.mjs
// watches workerd's own system calls.
//
// They need no network beyond loopback. The "internet" service is declared
// here, once allowing loopback and once allowing nothing, so which service an
// unset `globalOutbound` names is shown without a request leaving the host.
//
// What they do not show is why a `network` service that allows nothing is no
// substitute for the no-network Worker: workerd looks a hostname up before it
// applies the allow list. That is a query to the host's resolver, and a test
// of it would have every run send one. ADR-0013's amendments record it as
// watched under strace, and lint/test/workerd-config.test.mjs holds the
// sentence of workerd's schema that says it.
//
// Run with:
//   node --test lint/test/workerd-global-outbound.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { IMPLICIT_SERVICE } from "../lib/workerd-config.mjs";
import {
  EARLY_DATE,
  HELD,
  OUTBOUND_PROBE,
  REACHED,
  REFUSED,
  arrivalsOf,
  beforeNavigator,
  compatibilityDate,
  getJson,
  sandbox,
  startWorkerd,
  stopWorkerd,
  target,
} from "../lib/workerd-run.mjs";

// GET /?host=<h>&port=<n>&tag=<t> answers with what became of each thing this
// Worker asked of <h>:<n> with no binding, each under /<t>. GET /cache, with
// the same query, answers with what the cache API did with a URL under /<t>.
const PROBE = `${OUTBOUND_PROBE}
export default {
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/ready") return new Response("ready");
    const host = searchParams.get("host");
    const port = Number(searchParams.get("port"));
    const tag = searchParams.get("tag");
    if (pathname === "/cache") {
      const key = "http://" + host + ":" + port + "/" + tag + "/cache";
      const kept = () => new Response("kept", { headers: { "cache-control": "max-age=60" } });
      const tried = {};
      const attempt = async (name, call) => {
        try {
          await call();
          tried[name] = "returned";
        } catch (e) {
          tried[name] = e.message;
        }
      };
      await attempt("match", () => caches.default.match(key));
      await attempt("put", () => caches.default.put(key, kept()));
      await attempt("delete", () => caches.default.delete(key));
      await attempt("namedMatch", async () => (await caches.open("named")).match(key));
      await attempt("namedPut", async () => (await caches.open("named")).put(key, kept()));
      return Response.json(tried);
    }
    return Response.json(await probeOutbound(host, port, tag));
  },
};
`;

// A Worker to be named as another's global outbound. It keeps each request
// handed to it, as "<method> <path>", and its entrypoint `report` says which.
const RECORDER_BODY = "recorded";
const RECORDER = `const seen = [];
export default {
  fetch(request) {
    seen.push(request.method + " " + new URL(request.url).pathname);
    return new Response("${RECORDER_BODY}");
  },
};
export const report = {
  fetch() {
    return Response.json(seen);
  },
};
`;

/** What the probe answers when its Worker's global outbound is the recorder: its requests are answered by it, and a TCP connection is not a request. */
const RECORDED = { beacon: true, fetch: [200, RECORDER_BODY], connect: "threw", webSocket: "failed", eventSource: "failed" };

/** What the probe answers about the cache API when the Worker's config names no service for it: workerd's own error, for every call. */
const NO_CACHE_ERROR = "No Cache was configured";
const NO_CACHE = { match: NO_CACHE_ERROR, put: NO_CACHE_ERROR, delete: NO_CACHE_ERROR, namedMatch: NO_CACHE_ERROR, namedPut: NO_CACHE_ERROR };
const CACHED = { match: "returned", put: "returned", delete: "returned", namedMatch: "returned", namedPut: "returned" };

// The two dates every Worker here is written on.
const DATES = { early: EARLY_DATE, late: compatibilityDate };
const WHENS = Object.keys(DATES);
/** An answer as a Worker of that date gives it: the early one has no `navigator`. */
const dated = (answer, when) => (when === "early" ? beforeNavigator(answer) : answer);

// Five kinds of Worker running the probe, each at both dates: one that sets
// no globalOutbound; one sent to a network service that allows loopback (the
// control: the target is there to be reached); one sent to the no-network
// Worker; one sent to the no-network Worker whose cache API is sent to the
// loopback service (the control for the cache API: a cache outbound is
// dialled); and one sent to the recorder.
const KINDS = {
  unset: "",
  loopback: `, globalOutbound = "loopback-only"`,
  held: `, globalOutbound = "${NO_NETWORK_SERVICE}"`,
  cached: `, globalOutbound = "${NO_NETWORK_SERVICE}", cacheApiOutbound = "loopback-only"`,
  recorded: `, globalOutbound = "recorder"`,
};
const nameOf = (kind, when) => `${kind}-${when}`;
const namesOf = (kind) => WHENS.map((when) => nameOf(kind, when));
const WORKERS = Object.keys(KINDS).flatMap(namesOf);

/** The config, with the service called "internet" allowing `internetAllow`. */
function configFor(dir, internetAllow) {
  const worker = (date, extra) => `( compatibilityDate = "${date}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ]${extra} )`;
  const socket = (name, service) => `    ( name = "${name}", address = "unix:${join(dir, `${name}.sock`)}", http = (), service = ${service} ),`;
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${Object.entries(KINDS)
  .flatMap(([kind, extra]) => WHENS.map((when) => `    ( name = "${nameOf(kind, when)}", worker = ${worker(DATES[when], extra)} ),`))
  .join("\n")}
    ( name = "recorder", worker = ( compatibilityDate = "${DATES.late}", modules = [ ( name = "recorder.js", esModule = embed "recorder.js" ) ], globalOutbound = "${NO_NETWORK_SERVICE}" ) ),
    ( name = "${IMPLICIT_SERVICE}", network = ( allow = ${JSON.stringify(internetAllow)} ) ),
    ( name = "loopback-only", network = ( allow = ["local"] ) ),
${noNetworkServiceLines("    ").join("\n")}
  ],
  sockets = [
${WORKERS.map((name) => socket(name, `"${name}"`)).join("\n")}
${socket("report", `( name = "recorder", entrypoint = "report" )`)}
  ],
);
`;
}

/** What the recorder has kept, once it has `line`. Fails when it has not within 5 seconds. */
async function reportWith(socket, line) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const seen = await getJson(socket, "/");
    if (seen.includes(line)) return seen;
    if (Date.now() > deadline) throw new Error(`the recorder did not see "${line}" within 5s. It saw ${JSON.stringify(seen)}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

/**
 * Run workerd with the service called "internet" allowing `internetAllow`,
 * and ask each Worker's probe about a listener on loopback.
 *
 * A beacon is waited for where one is expected, before workerd is stopped: at
 * the listener for the late-dated Worker of each kind in `reaching`, and at
 * the recorder for the one sent to it. The listener is read after workerd has
 * exited and every connection made to it has closed.
 *
 * @param {string[]} internetAllow
 * @param {{host?: string, ask?: string[], cache?: string[], reaching?: string[]}} [run]
 *   what the probes name the listener's host as; the Workers asked; the
 *   Workers then asked about the cache API; and the kinds of Worker whose
 *   requests are expected at the listener
 * @returns {Promise<{answers: Record<string, object>, cache: Record<string, object>, recorded: string[], arrived: string[], silent: number}>}
 *   by Worker name, what its probe answered, and what it answered about the
 *   cache API; what the recorder kept, sorted; each request the listener saw,
 *   sorted; and how many connections it accepted that carried none
 */
async function probeAll(internetAllow, { host = "127.0.0.1", ask = WORKERS, cache = [], reaching = [] } = {}) {
  const dir = sandbox("global-outbound-");
  const listener = await target();
  let workerd;
  try {
    writeFileSync(join(dir, "probe.js"), PROBE);
    writeFileSync(join(dir, "recorder.js"), RECORDER);
    writeFileSync(join(dir, "config.capnp"), configFor(dir, internetAllow));
    const socket = (name) => join(dir, `${name}.sock`);
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], [...WORKERS, "report"].map(socket), { path: "/ready" });
    const query = (name) => `?host=${encodeURIComponent(host)}&port=${listener.port}&tag=${name}`;
    const out = { answers: {}, cache: {} };
    for (const name of ask) out.answers[name] = await getJson(socket(name), `/${query(name)}`);
    for (const name of cache) out.cache[name] = await getJson(socket(name), `/cache${query(name)}`);
    for (const kind of reaching) {
      if (ask.includes(nameOf(kind, "late"))) await listener.until(`POST /${nameOf(kind, "late")}/beacon`);
    }
    const beacon = `POST /${nameOf("recorded", "late")}/beacon`;
    out.recorded = (ask.includes(nameOf("recorded", "late")) ? await reportWith(socket("report"), beacon) : await getJson(socket("report"), "/")).sort();
    await stopWorkerd(workerd);
    workerd = undefined;
    await listener.drained();
    return { ...out, arrived: listener.arrived().sort(), silent: listener.silent() };
  } finally {
    if (workerd) await stopWorkerd(workerd);
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the listener sees of the probes of Workers of `kinds`, at both dates, sorted. */
const arrivalsOfKinds = (kinds) => kinds.flatMap((kind) => WHENS.flatMap((when) => arrivalsOf(nameOf(kind, when), { navigator: when !== "early" }))).sort();

/**
 * The listener saw every request of the Workers of `kinds`, which includes
 * the control, and nothing else: no request of another Worker's, and no
 * connection that carried none.
 */
function assertOnlyReached(run, kinds) {
  for (const when of WHENS) {
    assert.deepEqual(run.answers[nameOf("loopback", when)], dated(REACHED, when), "the control did not reach the target, so nothing here says anything");
  }
  assert.ok(kinds.includes("loopback"), "the control is one of the kinds expected at the listener");
  assert.deepEqual(run.arrived, arrivalsOfKinds(kinds));
  assert.equal(run.silent, 0, "the listener accepted a connection that carried no request, so it cannot say whose it was");
}

test(`a Worker that sets no globalOutbound can ask for a URL, and what it asks for goes to the service called "${IMPLICIT_SERVICE}"`, { timeout: 60_000 }, async () => {
  // What the unset Worker reaches is what that service allows, both ways.
  const open = await probeAll(["local"], { reaching: ["unset", "loopback"] });
  for (const when of WHENS) {
    assert.deepEqual(open.answers[nameOf("unset", when)], dated(REACHED, when), `with "${IMPLICIT_SERVICE}" allowing loopback, a Worker dated ${DATES[when]} that sets no globalOutbound did not reach the target through it`);
  }
  assertOnlyReached(open, ["unset", "loopback"]);

  const closed = await probeAll([], { reaching: ["loopback"] });
  for (const when of WHENS) {
    assert.deepEqual(closed.answers[nameOf("unset", when)], dated(REFUSED, when), `with "${IMPLICIT_SERVICE}" allowing nothing, a Worker dated ${DATES[when]} that sets no globalOutbound still reached the target, so its requests went somewhere else`);
  }
  assertOnlyReached(closed, ["loopback"]);
});

test("what a Worker asks for with no binding is handed to its global outbound: a Worker named as one receives each request, and a TCP connection is refused", { timeout: 60_000 }, async () => {
  const run = await probeAll(["local"], { reaching: ["unset", "loopback"] });
  for (const when of WHENS) assert.deepEqual(run.answers[nameOf("recorded", when)], dated(RECORDED, when));
  // Every way that makes a request, the beacon among them, and nothing of
  // any other Worker's: a global outbound is one Worker's.
  const requests = (when) => [`GET /${nameOf("recorded", when)}/event-source`, `GET /${nameOf("recorded", when)}/fetch`, `GET /${nameOf("recorded", when)}/web-socket`];
  assert.deepEqual(run.recorded, [...requests("early"), ...requests("late"), `POST /${nameOf("recorded", "late")}/beacon`].sort());
  // And none of it was dialled.
  assertOnlyReached(run, ["unset", "loopback"]);
});

test("a Worker whose globalOutbound is the no-network Worker is answered by it, and nothing is dialled", { timeout: 60_000 }, async () => {
  // Whatever the service called "internet" allows: this Worker is not sent to it.
  for (const [internetAllow, reaching] of [
    [["local"], ["unset", "loopback"]],
    [[], ["loopback"]],
  ]) {
    const run = await probeAll(internetAllow, { reaching });
    for (const when of WHENS) assert.deepEqual(run.answers[nameOf("held", when)], dated(HELD, when), `a Worker dated ${DATES[when]}`);
    assertOnlyReached(run, reaching);
  }
});

test("the no-network Worker answers a request that names a hostname, which no lookup could have", { timeout: 60_000 }, async () => {
  // RFC 6761 reserves .invalid: no resolver has an address for it. The held
  // Worker's fetch() is answered all the same, because workerd hands the
  // request to the no-network Worker and resolves nothing. Only that Worker
  // is asked: one sent to a network service would have the name looked up.
  const run = await probeAll(["local"], { host: "no-such-host.invalid", ask: namesOf("held") });
  for (const when of WHENS) assert.deepEqual(run.answers[nameOf("held", when)], dated(HELD, when), `a Worker dated ${DATES[when]}`);
});

test("the cache API dials what cacheApiOutbound names, and with none it throws and asks nothing of the global outbound", { timeout: 60_000 }, async () => {
  // "internet" allows loopback here, so the Worker that sets no globalOutbound
  // does reach the listener by fetch(). If the cache API fell back to the
  // global outbound, the listener would see it.
  const run = await probeAll(["local"], { cache: WORKERS, reaching: ["unset", "loopback"] });
  const ofCache = (line) => line.endsWith("/cache");
  for (const when of WHENS) {
    // The control for the cache API, and why Inv 1 refuses the field when it
    // is set: this Worker's fetch() is held, and its cache API dials the
    // listener.
    const cached = nameOf("cached", when);
    assert.deepEqual(run.answers[cached], dated(HELD, when));
    assert.deepEqual(run.cache[cached], CACHED);
    assert.ok(
      run.arrived.some((line) => line.endsWith(` /${cached}/cache`)),
      `the listener saw no request from a Worker dated ${DATES[when]} whose cache API is sent to it, so seeing none from the others says nothing`,
    );
    for (const kind of ["unset", "loopback", "held", "recorded"]) {
      assert.deepEqual(run.cache[nameOf(kind, when)], NO_CACHE, `${nameOf(kind, when)}: the cache API did something other than refuse for want of a cache`);
    }
  }
  // Every request of the cache API's that the listener saw is one of those two Workers'.
  const theirs = namesOf("cached").map((name) => `/${name}/cache`);
  assert.deepEqual(
    run.arrived.filter(ofCache).filter((line) => !theirs.some((path) => line.endsWith(` ${path}`))),
    [],
  );
  assert.ok(!run.recorded.some(ofCache), "the recorder was handed a request of the cache API's");
  assertOnlyReached({ ...run, arrived: run.arrived.filter((line) => !ofCache(line)) }, ["unset", "loopback"]);
});
