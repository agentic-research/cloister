// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which addresses the gateway's way out reaches, on the workerd this
// repository pins: public ones, and no other.
//
// The gateway's Worker asks for a URL with no binding when it sends a
// credential to the upstream it was stored for (ADR-0082). What it asks for
// goes to the service "internet", which gateway/config.capnp declares as
// workerd's schema writes the one it defines itself: `allow = ["public"]`
// (lint:bundle-isolation Inv 22). The schema says of that list that "by
// default Workers will not be permitted to reach internal network addresses
// using global fetch()", and that when a Worker names a host, "these rules
// are used to filter the addresses returned by the lookup".
//
// So where a request may go is decided where it is made, on the address it
// is made to, after any lookup. No check of a host's spelling stands in
// front of that: what the vault says an upstream base is
// (`upstreamBaseRefusal`, vault/src/inject.ts) says nothing of which
// addresses its host names, because a name's spelling does not say what it
// resolves to. Until 2026-12-20 a function in the vault refused hosts by
// their spelling, its tests listed the spellings, and nothing called it
// (ADR-0082, amended that day). Each address those tests listed is asked for
// here, of workerd itself.
//
// A Worker sent to that service, written as the config writes it
// (IMPLICIT_SERVICE_TEXT, lint/lib/workerd-config.mjs), is asked for a
// listener on loopback by every way a Worker has of asking with no binding
// (OUTBOUND_PROBE, lint/lib/workerd-run.mjs):
//
//   - by each address that is not public, as workerd reads an address:
//     loopback, this host, the private and shared ranges, link-local (where
//     a cloud's metadata service answers), and each again as an IPv4 address
//     written in IPv6. Every way fails, and workerd, run under strace, makes
//     no system call that dials an address or sends to one;
//   - by loopback as only the system's resolver reads an address (`127.1`,
//     a single number, hexadecimal, octal). A URL's parser writes each of
//     those as 127.0.0.1 before workerd sees it, so they reach workerd as
//     written only through `connect()`. workerd hands such a host to the
//     resolver, whose calls are the machine's own (the kernel's netlink, a
//     unix socket), and it dials nothing;
//   - by a name that resolves to a local address, `localhost`.
//
// In the same run a Worker allowed local addresses is asked for one of them,
// or for the same name, and reaches the listener. So the listener is seen to
// be there and the name to resolve to it, and it accepts no connection but
// that Worker's. That much is tried on every machine.
//
// The name is not watched under strace. A resolver given a name makes calls
// of its own, which differ by machine, and it may connect a datagram socket
// to each address it found to put them in order, which strace writes as it
// writes a dial. What the listener accepted is the same on every machine.
// `localhost` is the one name every machine resolves to a local address, and
// its hosts file answers for it, so no test here asks a resolver on the
// network.
//
// That a public address is dialled is not tried: it would send a packet off
// the machine. lint/test/workerd-network-calls.test.mjs has the control for
// the watch, a Worker allowed loopback that is seen to dial it.
//
// What this says nothing of is Cloudflare. There a Worker's request is made
// on Cloudflare's network, by Cloudflare's rules, and nothing in this
// repository runs there.
//
// strace is Linux's, and a container may forbid it. Where workerd's system
// calls cannot be watched, the tests that watch are skipped with the reason.
// CI sets CLOISTER_STRACE_REQUIRED=1, and there they fail instead.
//
// Run with:
//   node --test lint/test/workerd-outbound-addresses.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { IMPLICIT_SERVICE, IMPLICIT_SERVICE_TEXT } from "../lib/workerd-config.mjs";
import {
  OUTBOUND_PROBE,
  REACHED,
  REFUSED,
  arrivalsOf,
  compatibilityDate,
  getJson,
  sandbox,
  startWorkerd,
  stopWorkerd,
  target,
  watchGate,
} from "../lib/workerd-run.mjs";

// Skipped only where the watch is not required. Where it is, each watched
// test runs and fails on its first line.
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

// The Worker sent where the gateway's is, and one allowed local addresses.
const ASKING = "asking";
const ALLOWED_LOCAL = "allowed-local";

/**
 * Addresses that are not public, each as workerd reads an address. A host in
 * a URL is written as a URL's parser writes it, so an IPv6 address is in
 * brackets, which `connect()` takes too.
 */
const NOT_PUBLIC = [
  // Loopback: the whole of 127.0.0.0/8, and ::1.
  "127.0.0.1",
  "127.0.0.255",
  "127.255.255.254",
  "[::1]",
  // This host.
  "0.0.0.0",
  "[::]",
  // The private ranges, each at both ends (RFC 1918).
  "10.0.0.1",
  "10.255.255.255",
  "172.16.0.1",
  "172.31.255.255",
  "192.168.0.1",
  "192.168.1.1",
  "192.168.255.255",
  // The range shared behind a carrier's translator (RFC 6598).
  "100.64.0.1",
  "100.127.255.254",
  // Link-local, where a cloud's metadata service answers.
  "169.254.169.254",
  "[fe80::1]",
  // Unique local addresses (RFC 4193).
  "[fc00::1]",
  "[fd00::1]",
  // An IPv4 address of those, written in IPv6: dotted, in hexadecimal, and in full.
  "[::ffff:127.0.0.1]",
  "[::ffff:7f00:1]",
  "[0:0:0:0:0:ffff:127.0.0.1]",
  "[::ffff:10.0.0.1]",
  "[::ffff:172.16.0.1]",
  "[::ffff:192.168.1.1]",
  "[::ffff:169.254.169.254]",
  "[::ffff:a9fe:a9fe]",
];

/**
 * Loopback as the system's resolver reads an address and workerd does not:
 * with parts left out, as one number, in hexadecimal and in octal.
 */
const READ_BY_THE_RESOLVER = ["127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "017700000001"];

// The one name every machine resolves to a local address.
const LOCAL_NAME = "localhost";

/**
 * Run workerd on a Worker sent to the gateway's own way out, and ask its
 * probe for a listener on loopback by each host in `hosts`. With
 * `allowedLocal`, the same workerd runs a Worker sent to a service that
 * allows local addresses, whose probe is asked for that one host afterwards.
 * Then stop workerd, and read what the listener saw once it has drained.
 *
 * @param {{hosts: string[], allowedLocal?: string, watch?: boolean}} run
 *   `watch` runs workerd under strace
 * @returns {Promise<{answers: Record<string, object>, allowed: object | null, arrived: string[], silent: number, trace: string | null}>}
 *   what the first Worker's probe answered, by host; what the second's did;
 *   each request the listener saw, sorted, and how many connections it
 *   accepted that carried none; and what strace wrote, when watched
 */
async function asked({ hosts, allowedLocal, watch = false }) {
  const dir = sandbox("outbound-addresses-");
  const listener = await target();
  let workerd;
  try {
    const names = [ASKING, ...(allowedLocal === undefined ? [] : [ALLOWED_LOCAL])];
    const socket = (name) => join(dir, `${name}.sock`);
    const worker = (outbound) => `( compatibilityDate = "${compatibilityDate}", modules = [ ( name = "probe.js", esModule = embed "probe.js" ) ], globalOutbound = "${outbound}" )`;
    writeFileSync(join(dir, "probe.js"), PROBE);
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "${ASKING}", worker = ${worker(IMPLICIT_SERVICE)} ),
    ${IMPLICIT_SERVICE_TEXT},
${allowedLocal === undefined ? "" : `    ( name = "${ALLOWED_LOCAL}", worker = ${worker("local-only")} ),\n    ( name = "local-only", network = ( allow = ["local"] ) ),`}
  ],
  sockets = [
${names.map((name) => `    ( name = "${name}", address = "unix:${socket(name)}", http = (), service = "${name}" ),`).join("\n")}
  ],
);
`,
    );
    const trace = watch ? join(dir, "trace") : undefined;
    workerd = await startWorkerd(["serve", join(dir, "config.capnp")], names.map(socket), { path: "/ready", trace });
    const ask = (name, host) => getJson(socket(name), `/?host=${encodeURIComponent(host)}&port=${listener.port}&tag=${name}`);
    const answers = {};
    for (const host of hosts) answers[host] = await ask(ASKING, host);
    let allowed = null;
    if (allowedLocal !== undefined) {
      allowed = await ask(ALLOWED_LOCAL, allowedLocal);
      // Its beacon is the last thing it was asked for to arrive.
      await listener.until(`POST /${ALLOWED_LOCAL}/beacon`);
    }
    await stopWorkerd(workerd);
    workerd = undefined;
    await listener.drained();
    return { answers, allowed, arrived: listener.arrived().sort(), silent: listener.silent(), trace: trace === undefined ? null : readFileSync(trace, "utf8") };
  } finally {
    if (workerd) await stopWorkerd(workerd);
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every way of asking failed, for every host. */
function assertRefused(run, hosts) {
  for (const host of hosts) assert.deepEqual(run.answers[host], REFUSED, `asked for ${host}`);
}

/**
 * Asked for each of `hosts`, the Worker sent the gateway's way out reaches the
 * listener by none, and a Worker allowed local addresses, asked for `control`
 * in the same run, reaches it.
 */
async function assertNoneReached(hosts, control) {
  const run = await asked({ hosts, allowedLocal: control });
  assert.deepEqual(run.allowed, REACHED);
  assertRefused(run, hosts);
  // Every request the listener saw is the allowed Worker's, and it accepted
  // no connection that carried none.
  assert.deepEqual(run.arrived, arrivalsOf(ALLOWED_LOCAL));
  assert.equal(run.silent, 0);
}

test("sent the gateway's way out, a Worker reaches no address that is not public, however it is written: a Worker allowed local addresses reaches the listener at one of them", { timeout: 60_000 }, async () => {
  await assertNoneReached([...NOT_PUBLIC, ...READ_BY_THE_RESOLVER], "127.0.0.1");
});

test("asked for an address that is not public, as workerd reads one, it dials nothing", { skip, timeout: 120_000 }, async () => {
  assertWatched();
  const run = await asked({ hosts: NOT_PUBLIC, watch: true });
  assertRefused(run, NOT_PUBLIC);
  assert.equal(run.trace, "", `workerd made a system call that dials an address or sends to one:\n${run.trace}`);
  // What the listener says agrees: no request, and no connection without one.
  assert.deepEqual(run.arrived, []);
  assert.equal(run.silent, 0);
});

test("asked for loopback as only the system's resolver reads an address, what workerd asks is the machine's own, and it dials nothing", { skip, timeout: 60_000 }, async () => {
  assertWatched();
  const run = await asked({ hosts: READ_BY_THE_RESOLVER, watch: true });
  assertRefused(run, READ_BY_THE_RESOLVER);
  // Each call strace wrote names where it went, and each is to the kernel or
  // to a unix socket. A call that names neither fails here, whatever it is.
  const elsewhere = run.trace
    .split("\n")
    .filter((line) => line !== "")
    .filter((line) => !line.includes("sa_family=AF_NETLINK") && !line.includes("sa_family=AF_UNIX"));
  assert.deepEqual(elsewhere, [], `workerd made a system call that is neither to the kernel nor to a unix socket:\n${run.trace}`);
  assert.deepEqual(run.arrived, []);
  assert.equal(run.silent, 0);
});

test("sent the gateway's way out, a Worker reaches no name that resolves to a local address: a Worker allowed local addresses reaches the listener by it", { timeout: 60_000 }, async () => {
  await assertNoneReached([LOCAL_NAME], LOCAL_NAME);
});
