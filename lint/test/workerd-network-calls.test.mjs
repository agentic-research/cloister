// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the workerd this repository pins dials while the Workers it runs are
// held to the no-network Worker: nothing.
//
// lint/test/workerd-global-outbound.test.mjs asks the two ends. A Worker says
// what became of each thing it asked for, and a listener says what reached
// it. Neither end sees workerd look a hostname up, connect to some other
// address, or reach out on its own account. This file watches workerd itself.
//
// workerd runs under strace from its first instruction to its exit, and
// strace writes down each system call by which workerd, or a thread of it,
// dials an address or sends to one: connect(), sendto(), sendmsg() and
// sendmmsg(). The tests reach workerd over unix sockets it accepts, which
// takes none of those calls. What it sends on a pair of sockets it made itself
// reaches workerd alone and is left out (`dialsIn`): it sends itself a byte
// when it is told to stop. So a workerd that dialled nothing leaves nothing
// else written.
//
//   - With a Worker allowed loopback, what strace writes names the port of
//     the listener that Worker was asked for. This is the control: the watch
//     sees a dial when there is one.
//   - With only held Workers, strace writes no such call. They are of both
//     dates the tests are written on, since lint:bundle-isolation Inv 1 admits
//     a date by the flags it turns on (lint/lib/workerd-flags.mjs). Each is
//     asked, by every way a Worker has of asking with no binding, for the
//     listener's address and for a hostname no resolver has.
//
// One thing a Worker asks for cannot be awaited: a beacon. The probe sends
// it before its other requests, and workerd is stopped after every Worker has
// answered for all of them. Where a beacon goes is what the other file shows,
// with a Worker that records what it is handed.
//
// What this does not watch is a Worker sent to a `network` service and asked
// for a hostname. workerd looks a hostname up before it applies that
// service's allow list, and watched this way it was seen to send the name to
// the host's resolver for a service that allows nothing (ADR-0013, the
// 2026-12-06 amendment on dates). A test of that would have every run ask a
// resolver, and these need no network beyond loopback. Asked for an address,
// such a Worker is watched in lint/test/workerd-outbound-addresses.test.mjs:
// the gateway's own way out, which allows public addresses.
//
// strace is Linux's, and a container may forbid it. Where workerd's system
// calls cannot be watched, the tests are skipped with the reason. CI sets
// CLOISTER_STRACE_REQUIRED=1, and there they fail instead.
//
// Run with:
//   node --test lint/test/workerd-network-calls.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NO_NETWORK_SERVICE, noNetworkServiceLines } from "../../cli/lib/cluster/workerd-no-network.mjs";
import {
  EARLY_DATE,
  HELD,
  OUTBOUND_PROBE,
  REACHED,
  arrivalsOf,
  beforeNavigator,
  READ_DATE,
  dialsIn,
  getJson,
  sandbox,
  startWorkerd,
  stopWorkerd,
  target,
  watchGate,
} from "../lib/workerd-run.mjs";

// Skipped only where the watch is not required. Where it is, each test runs
// and fails on its first line.
const { skip, assertWatched } = watchGate();

// GET /?host=<h>&port=<n>&tag=<t> answers with what became of each thing this
// Worker asked of <h>:<n> with no binding, each under /<t>.
const PROBE = `${OUTBOUND_PROBE}
export default {
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/ready") return new Response("ready");
    return Response.json(await probeOutbound(searchParams.get("host"), Number(searchParams.get("port")), searchParams.get("tag")));
  },
};
`;

// The held Workers: one of each date. `navigator` is whether its date gives it one.
const HELD_WORKERS = {
  "held-early": { date: EARLY_DATE, navigator: false },
  "held-late": { date: READ_DATE, navigator: true },
};
// The control: a Worker of the late date sent to a network service that allows loopback.
const REACHING = "reaching";

// RFC 6761 reserves .invalid: no resolver has an address for it.
const NO_SUCH_HOST = "no-such-host.invalid";

/**
 * Run workerd under strace on the held Workers, and on the control too when
 * `reaching`. Ask each held Worker's probe about a listener on loopback, by
 * its address and by a hostname, and the control's about its address. Then
 * stop workerd, and read what strace wrote once the listener has drained.
 *
 * @param {{reaching: boolean}} run
 * @returns {Promise<{answers: Record<string, object>, arrived: string[], silent: number, port: number, trace: string}>}
 *   what each probe answered, by `<worker>@<host>`; each request the listener
 *   saw, sorted, and how many connections it accepted that carried none; its
 *   port; and what strace wrote
 */
async function watched({ reaching }) {
  const dir = sandbox("network-calls-");
  const listener = await target();
  let workerd;
  try {
    const names = [...Object.keys(HELD_WORKERS), ...(reaching ? [REACHING] : [])];
    const socket = (name) => join(dir, `${name}.sock`);
    const worker = (date, outbound) => `( compatibilityDate = "${date}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ], globalOutbound = "${outbound}" )`;
    writeFileSync(join(dir, "probe.js"), PROBE);
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${Object.entries(HELD_WORKERS)
  .map(([name, { date }]) => `    ( name = "${name}", worker = ${worker(date, NO_NETWORK_SERVICE)} ),`)
  .join("\n")}
${reaching ? `    ( name = "${REACHING}", worker = ${worker(READ_DATE, "loopback-only")} ),\n    ( name = "loopback-only", network = ( allow = ["local"] ) ),` : ""}
${noNetworkServiceLines("    ").join("\n")}
  ],
  sockets = [
${names.map((name) => `    ( name = "${name}", address = "unix:${socket(name)}", http = (), service = "${name}" ),`).join("\n")}
  ],
);
`,
    );
    const trace = join(dir, "trace");
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], names.map(socket), { path: "/ready", trace });
    const answers = {};
    const ask = async (name, host) => {
      answers[`${name}@${host}`] = await getJson(socket(name), `/?host=${encodeURIComponent(host)}&port=${listener.port}&tag=${name}`);
    };
    for (const name of Object.keys(HELD_WORKERS)) {
      await ask(name, "127.0.0.1");
      await ask(name, NO_SUCH_HOST);
    }
    if (reaching) {
      await ask(REACHING, "127.0.0.1");
      // Its beacon is the last thing it was asked for to arrive.
      await listener.until(`POST /${REACHING}/beacon`);
    }
    await stopWorkerd(workerd);
    workerd = undefined;
    await listener.drained();
    return { answers, arrived: listener.arrived().sort(), silent: listener.silent(), port: listener.port, trace: readFileSync(trace, "utf8") };
  } finally {
    if (workerd) await stopWorkerd(workerd);
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every held Worker was answered by the no-network Worker, for the address and for the hostname. */
function assertHeld(run) {
  for (const [name, { navigator }] of Object.entries(HELD_WORKERS)) {
    for (const host of ["127.0.0.1", NO_SUCH_HOST]) {
      assert.deepEqual(run.answers[`${name}@${host}`], navigator ? HELD : beforeNavigator(HELD), `${name}, asked for ${host}`);
    }
  }
}

test("the watch sees workerd dial: with a Worker allowed loopback, what strace writes names the listener's port", { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const run = await watched({ reaching: true });
  assert.deepEqual(run.answers[`${REACHING}@127.0.0.1`], REACHED);
  assert.deepEqual(run.arrived, arrivalsOf(REACHING));
  const dials = dialsIn(run.trace).filter((line) => line.includes("connect(") && line.includes(`htons(${run.port})`));
  assert.ok(dials.length > 0, `the listener saw ${run.arrived.length} request(s) from workerd, and strace wrote no connect() to its port ${run.port}:\n${run.trace}`);
  // The held Workers were asked in this run too, and are held in it.
  assertHeld(run);
});

test("what workerd sends on a pair of sockets it made is left out of the watch, in one line or in two, and nothing else is", () => {
  const made = "12 socketpair(AF_UNIX, SOCK_STREAM, 0, [6<UNIX-STREAM:[21->22]>, 7<UNIX-STREAM:[22->21]>]) = 0";
  const own = [
    made,
    '12 sendto(7<UNIX-STREAM:[22->21]>, "\\1", 1, MSG_NOSIGNAL, NULL, 0) = 1',
    "13 socketpair(AF_UNIX, SOCK_DGRAM, 0,  <unfinished ...>",
    "13 <... socketpair resumed>[8<UNIX-DGRAM:[31->32]>, 9<UNIX-DGRAM:[32->31]>]) = 0",
    '13 sendto(8<UNIX-DGRAM:[31->32]>, "x", 1, 0, NULL, 0 <unfinished ...>',
  ];
  const others = [
    // An address, at once and in two lines.
    '12 connect(10<TCP:[41]>, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("192.0.2.1")}, 16) = 0',
    '12 connect(11<TCP:[42]>, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("192.0.2.2")}, 16 <unfinished ...>',
    "12 <... connect resumed>) = -1 EINPROGRESS (Operation now in progress)",
    // A pair workerd did not make, and another program's socket.
    '12 sendto(3<UNIX-STREAM:[51->52]>, "x", 1, 0, NULL, 0) = 1',
    '12 sendto(4<UNIX-STREAM:[61->62,"/run/other.sock"]>, "x", 1, 0, NULL, 0) = 1',
  ];
  assert.deepEqual(dialsIn([...own, ...others, "13 <... sendto resumed>) = 1", ""].join("\n")), others);
  assert.deepEqual(dialsIn(""), []);
});

test("workerd running only Workers held to the no-network Worker dials nothing and sends to nothing, from its start to its exit", { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const run = await watched({ reaching: false });
  assertHeld(run);
  assert.deepEqual(dialsIn(run.trace), [], `workerd made a system call that dials an address or sends to one:\n${run.trace}`);
  // What the listener says agrees: no request, and no connection without one.
  assert.deepEqual(run.arrived, []);
  assert.equal(run.silent, 0);
});
