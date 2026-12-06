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
//   - a Worker that sets no `globalOutbound` has a global `fetch()`, and it
//     goes to the service called "internet";
//   - a Worker whose `globalOutbound` is the no-network Worker
//     (cli/lib/cluster/workerd-no-network.mjs) has one too, and every
//     request it makes is answered by that Worker: nothing is dialled, by
//     `fetch()` or by a TCP `connect()`, whether it names an address or a
//     hostname;
//   - a Worker that sets no `cacheApiOutbound` has no cache: the cache API
//     throws, and asks nothing of the Worker's global outbound. One that
//     sets it reaches the service it names, whatever its global outbound.
//     Inv 1 lets a cluster-tier Worker set no field but the ones it reads,
//     and this is the one of the others whose API a Worker can call
//     whatever its config says.
//
// They need no network beyond loopback. The "internet" service is declared
// here, once allowing loopback and once allowing nothing, so which service an
// unset `globalOutbound` names is shown without a request leaving the host.
//
// What they do not show is why a `network` service that allows nothing is no
// substitute for the no-network Worker: workerd looks a hostname up before it
// applies the allow list. That is a query to the host's resolver, which a
// test cannot watch without privileges. ADR-0013's amendment records the
// observation, and lint/test/workerd-config.test.mjs holds the sentence of
// workerd's schema that says it.
//
// Run with:
//   node --test lint/test/workerd-global-outbound.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { IMPLICIT_SERVICE } from "../lib/workerd-config.mjs";
import { HELD, OUTBOUND_PROBE, REACHED, REFUSED, compatibilityDate, getJson, sandbox, startWorkerd, stopWorkerd, target } from "../lib/workerd-run.mjs";

// GET /?host=<h>&port=<n> answers with what this Worker's global outbound did
// with a request to <h>:<n>, by fetch() and by a TCP connect(). With
// &via=cache it answers with what the cache API did with that URL instead.
const PROBE = `${OUTBOUND_PROBE}
export default {
  async fetch(request) {
    const { searchParams } = new URL(request.url);
    const host = searchParams.get("host");
    const port = Number(searchParams.get("port"));
    if (searchParams.get("via") === "cache") {
      const key = "http://" + host + ":" + port + "/";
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
    return Response.json(await probeOutbound(host, port));
  },
};
`;

/** What the probe answers about the cache API when the Worker's config names no service for it: workerd's own error, for every call. */
const NO_CACHE_ERROR = "No Cache was configured";
const NO_CACHE = { match: NO_CACHE_ERROR, put: NO_CACHE_ERROR, delete: NO_CACHE_ERROR, namedMatch: NO_CACHE_ERROR, namedPut: NO_CACHE_ERROR };

// Four Workers running the probe: one that sets no globalOutbound, one sent
// to a network service that allows loopback (the control: the target is
// there to be reached), one sent to the no-network Worker, and one sent to
// the no-network Worker whose cache API is sent to the loopback service (the
// control for the cache API: a cache outbound is dialled).
const WORKERS = ["unset", "loopback", "held", "cached"];

/** The config, with the service called "internet" allowing `internetAllow`. */
function configFor(dir, internetAllow) {
  const worker = (extra) => `( compatibilityDate = "${compatibilityDate}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ]${extra} )`;
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "unset",    worker = ${worker("")} ),
    ( name = "loopback", worker = ${worker(`, globalOutbound = "loopback-only"`)} ),
    ( name = "held",     worker = ${worker(`, globalOutbound = "${NO_NETWORK_SERVICE}"`)} ),
    ( name = "cached",   worker = ${worker(`, globalOutbound = "${NO_NETWORK_SERVICE}", cacheApiOutbound = "loopback-only"`)} ),
    ( name = "${IMPLICIT_SERVICE}", network = ( allow = ${JSON.stringify(internetAllow)} ) ),
    ( name = "loopback-only", network = ( allow = ["local"] ) ),
${noNetworkServiceLines("    ").join("\n")}
  ],
  sockets = [
${WORKERS.map((name) => `    ( name = "${name}", address = "unix:${join(dir, `${name}.sock`)}", http = (), service = "${name}" ),`).join("\n")}
  ],
);
`;
}

/**
 * Run workerd with the service called "internet" allowing `internetAllow`,
 * and ask each Worker's probe about a listener on loopback.
 *
 * @param {string[]} internetAllow
 * @param {{host?: string, workers?: string[], cacheWorkers?: string[]}} [ask]
 *   what the probes name the listener's host as, which Workers are asked
 *   about their global outbound, and which are then asked about the cache API
 * @returns {Promise<Record<string, {answer: object, connections: number, cache?: {answer: object, connections: number}}>>}
 *   by Worker name: what its probe answered, and how many connections the
 *   listener accepted while it ran; under `cache`, the same for the cache API
 */
async function probeAll(internetAllow, { host = "127.0.0.1", workers = WORKERS, cacheWorkers = [] } = {}) {
  const dir = sandbox("global-outbound-");
  const listener = await target();
  let workerd;
  try {
    const { port } = listener;
    writeFileSync(join(dir, "probe.js"), PROBE);
    writeFileSync(join(dir, "config.capnp"), configFor(dir, internetAllow));
    const socket = (name) => join(dir, `${name}.sock`);
    // Readiness is asked about the loopback address, whatever `host` is.
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], WORKERS.map(socket), { path: `/?host=127.0.0.1&port=${port}` });
    const out = {};
    const ask = async (name, via) => {
      const before = listener.connections();
      const answer = await getJson(socket(name), `/?host=${encodeURIComponent(host)}&port=${port}${via}`);
      return { answer, connections: listener.connections() - before };
    };
    for (const name of workers) out[name] = await ask(name, "");
    for (const name of cacheWorkers) out[name].cache = await ask(name, "&via=cache");
    return out;
  } finally {
    if (workerd) await stopWorkerd(workerd);
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The control: the listener is there, and a Worker allowed loopback reaches it. */
function assertControl(run) {
  assert.deepEqual(run.loopback.answer, REACHED, "the control did not reach the target, so nothing below says anything");
  assert.ok(run.loopback.connections > 0, "the listener counted no connection from the control, so a count of none says nothing");
}

test(`a Worker that sets no globalOutbound has a global fetch(), and it goes to the service called "${IMPLICIT_SERVICE}"`, { timeout: 60_000 }, async () => {
  // What the unset Worker reaches is what that service allows, both ways.
  const open = await probeAll(["local"]);
  assertControl(open);
  assert.deepEqual(open.unset.answer, REACHED, `with "${IMPLICIT_SERVICE}" allowing loopback, a Worker that sets no globalOutbound did not reach the target through it`);
  assert.ok(open.unset.connections > 0);

  const closed = await probeAll([]);
  assertControl(closed);
  assert.deepEqual(closed.unset.answer, REFUSED, `with "${IMPLICIT_SERVICE}" allowing nothing, a Worker that sets no globalOutbound still reached the target, so its requests went somewhere else`);
  assert.equal(closed.unset.connections, 0);
});

test("a Worker whose globalOutbound is the no-network Worker is answered by it, and nothing is dialled", { timeout: 60_000 }, async () => {
  // Whatever the service called "internet" allows: this Worker is not sent to it.
  for (const internetAllow of [["local"], []]) {
    const run = await probeAll(internetAllow);
    assertControl(run);
    assert.deepEqual(run.held.answer, HELD);
    assert.equal(run.held.connections, 0, "the listener accepted a connection while the held Worker's probe ran");
  }
});

test("the no-network Worker answers a request that names a hostname, which no lookup could have", { timeout: 60_000 }, async () => {
  // RFC 6761 reserves .invalid: no resolver has an address for it. The held
  // Worker's fetch() is answered all the same, because workerd hands the
  // request to the no-network Worker and resolves nothing. Only that Worker
  // is asked: one sent to a network service would have the name looked up.
  const run = await probeAll(["local"], { host: "no-such-host.invalid", workers: ["held"] });
  assert.deepEqual(run.held.answer, HELD);
  assert.equal(run.held.connections, 0);
});

test("the cache API dials what cacheApiOutbound names, and with none it throws and asks nothing of the global outbound", { timeout: 60_000 }, async () => {
  // "internet" allows loopback here, so the Worker that sets no globalOutbound
  // does reach the listener by fetch(). If the cache API fell back to the
  // global outbound, the listener would count it.
  const run = await probeAll(["local"], { cacheWorkers: ["unset", "held", "cached"] });
  assertControl(run);
  assert.deepEqual(run.unset.answer, REACHED);
  // The control for the cache API, and why Inv 1 refuses the field when it is
  // set: this Worker's fetch() is held, and its cache API dials the listener.
  assert.deepEqual(run.cached.answer, HELD);
  assert.ok(run.cached.cache.connections > 0, `the listener counted no connection from a Worker whose cache API is sent to it (${JSON.stringify(run.cached.cache.answer)}), so a count of none says nothing`);
  for (const name of ["unset", "held"]) {
    assert.deepEqual(run[name].cache.answer, NO_CACHE, `${name}: the cache API did something other than refuse for want of a cache`);
    assert.equal(run[name].cache.connections, 0, `${name}: the listener accepted a connection while the cache API was asked`);
  }
});
