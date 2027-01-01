// SPDX-License-Identifier: AGPL-3.0-or-later
//
// workerd, run on a config, for a test that asks what a config does and not
// what it says. workerd-config.mjs beside this file reads a config as workerd
// would; this starts the workerd this repository pins on one, and asks its
// Workers over unix sockets.
//
// It also holds the one question the tests ask a running Worker: what became
// of each thing it asked for with no binding, by every way its global scope
// gives it. The answers are compared whole, so the question is written once.
//
// And it can run workerd under strace, where there is one, so a test can say
// that workerd dialled nothing: not the Worker's requests, and nothing of its
// own. Or which files it opened.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";

import { NO_NETWORK_BODY, NO_NETWORK_STATUS } from "../../cli/lib/cluster/workerd-no-network.mjs";
import { commandOnPath } from "../../cli/lib/executable.mjs";
import { wholeAnswer } from "./whole-answer.mjs";

/** The workerd binary for this platform, and its version. */
export const { default: WORKERD, version: WORKERD_VERSION } = createRequire(import.meta.url)("workerd");

/**
 * The newest compatibility date whose flags have all been read
 * (lint/lib/workerd-flags.mjs), and the one the tests' Workers are written on.
 * A cluster-tier Worker may have no later one (lint:bundle-isolation Inv 1).
 *
 * It is not the date workerd's package exports, which is the day the package
 * was built and moves with each release. A Worker's date does not (ADR-0013,
 * amended 2027-01-01).
 */
export const READ_DATE = "2026-05-11";

/**
 * A date before any compatibility flag's. A Worker dated so runs under the
 * flags workerd turns on at every date and no other, which
 * lint/test/workerd-flags.test.mjs holds.
 */
export const EARLY_DATE = "2020-01-01";

/**
 * A directory for a run's sockets and files. /tmp, not os.tmpdir(): on macOS
 * the latter is deep enough to eat half of sun_path's 104 bytes. Its real
 * path, because /tmp is a symlink there (cli/lib/cluster/up.mjs,
 * makeChannelDir).
 *
 * @param {string} prefix what the directory's name starts with
 * @returns {string}
 */
export const sandbox = (prefix) => realpathSync(mkdtempSync(`/tmp/${prefix}`));

/**
 * GET `path` from the server on the unix socket `socketPath`.
 *
 * @returns {Promise<{status: number, body: string}>}
 */
export async function get(socketPath, path) {
  const { status, text: body } = await wholeAnswer(request({ socketPath, path }).end());
  return { status, body };
}

/** GET `path` from the server on the unix socket `socketPath`, its body read as JSON. */
export async function getJson(socketPath, path) {
  const { status, body } = await get(socketPath, path);
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error(`not JSON (status ${status}): ${body}`, { cause: e });
  }
}

/**
 * The system calls by which a process dials an address or sends to one, and
 * the one by which it makes two sockets joined to each other, with each
 * descriptor named for the socket it is (`-yy`). workerd makes such a pair as
 * it starts, and sends itself a byte on it when it is told to stop.
 */
const DIALS = ["-yy", "-e", "trace=connect,sendto,sendmsg,sendmmsg,socketpair"];

/**
 * strace's class of the system calls that take a file's name: every open is
 * among them, by whichever call the architecture has for one.
 */
export const FILE_CALLS = "%file";

/**
 * The strace on this process's PATH, by its path. A traced workerd may be
 * given an environment of its own (`env`), which is strace's too and may hold
 * no PATH to find it by.
 */
function strace() {
  // None on PATH: the name, so that what could not be run is said by the run.
  return commandOnPath("strace", process.env) ?? "strace";
}

let untraceable;

/**
 * Why workerd's system calls cannot be watched on this machine, or null when
 * they can. It takes Linux, and an strace that may trace a child.
 *
 * @returns {string | null}
 */
export function cannotTrace() {
  if (untraceable !== undefined) return untraceable;
  if (process.platform !== "linux") return (untraceable = `it takes Linux's strace, and this is ${process.platform}`);
  const tried = spawnSync(strace(), ["-qq", ...DIALS, "-o", "/dev/null", process.execPath, "-e", "0"], { encoding: "utf8" });
  if (tried.error) return (untraceable = `strace did not start (${tried.error.message})`);
  if (tried.status !== 0) return (untraceable = `strace could not trace a child here: ${tried.stderr.trim()}`);
  return (untraceable = null);
}

/**
 * How a test that watches workerd's system calls is run. Where they cannot
 * be watched (`cannotTrace`), `skip` is the reason, for the test's options.
 * With CLOISTER_STRACE_REQUIRED=1, which CI sets, `skip` is false there too,
 * and `assertWatched()` throws: the test runs, and fails on its first line.
 *
 * @returns {{skip: string | false, assertWatched: () => void}}
 */
export function watchGate() {
  const reason = cannotTrace();
  const required = process.env.CLOISTER_STRACE_REQUIRED === "1";
  return {
    skip: reason !== null && !required ? `workerd's system calls cannot be watched here: ${reason}` : false,
    assertWatched() {
      if (reason !== null) throw new Error(`CLOISTER_STRACE_REQUIRED=1, and workerd's system calls cannot be watched here: ${reason}`);
    },
  };
}

/**
 * Start workerd with `args`. Returns once every unix socket in `sockets`
 * answers a GET of `path`, with any status; throws, with what workerd wrote,
 * when it exits first or does not answer in 20 seconds. The error of the
 * first has `exited` (how it exited) and `output` (what it wrote). An error
 * without them is the binary not having run at all.
 *
 * With `trace`, workerd runs under strace, which writes to that file each
 * system call by which workerd or a thread of it dials an address or sends
 * to one (connect, sendto, sendmsg, sendmmsg), from its first instruction.
 * The file is whole once `stopWorkerd` has returned, and `dialsIn` reads it.
 * It finds none where workerd dialled nothing: workerd reads and writes the
 * sockets it accepts with none of those calls. `cannotTrace()` says whether
 * this machine can.
 * `calls` names other calls to write down, as strace's `-e trace=` reads
 * them (FILE_CALLS, for the files workerd opens).
 *
 * workerd's environment is `env` and nothing else, as a placement gives one,
 * and so nothing of this shell's: a binding taken `fromEnvironment` reads it,
 * and workerd reads some variables itself (lint/test/workerd-start.test.mjs).
 *
 * @param {string[]} args workerd's arguments: `serve`, the config, flags
 * @param {string[]} sockets the unix sockets the config (or a `--socket-addr`) has it listen on
 * @param {{path?: string, binary?: string, trace?: string, calls?: string, env?: Record<string, string>}} [options] the path asked for; the binary, when not the pinned one; the file strace writes to, and the calls it writes down; workerd's environment
 * @returns {Promise<{child: import("node:child_process").ChildProcess, exited: Promise<{code: number | null, signal: string | null}>, output: () => string, signal: (name: string) => void}>}
 */
export async function startWorkerd(args, sockets, { path = "/", binary = WORKERD, trace, calls, env = {} } = {}) {
  // Traced, workerd is strace's child, and the two get a process group of
  // their own. A signal to the group reaches workerd itself; strace sees it
  // exit, finishes the file and exits after it.
  const child = trace
    ? spawn(strace(), ["-f", "-qq", ...(calls === undefined ? DIALS : ["-e", `trace=${calls}`]), "-e", "signal=none", "-o", trace, binary, ...args], { stdio: ["ignore", "pipe", "pipe"], detached: true, env })
    : spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env });
  const signal = (name) => (trace ? process.kill(-child.pid, name) : child.kill(name));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done) => {
    // "close", not "exit": Node may say a process has exited before it has
    // handed over the last of what the process wrote, and a caller reads
    // `output` for why workerd refused a config.
    child.once("close", (code, signal) => done({ code, signal }));
    // The program could not be run, and so no exit follows.
    child.once("error", (error) => done({ unrun: error.message }));
  });
  const deadline = Date.now() + 20_000;
  const pending = new Set(sockets);
  for (;;) {
    const state = await Promise.race([exited, new Promise((done) => setTimeout(() => done(null), 10))]);
    if (state?.unrun) throw new Error(`${trace ? "strace" : binary} could not be run: ${state.unrun}`);
    // The error says how workerd exited and what it wrote, for a caller that
    // asks whether workerd takes a config at all.
    if (state) throw Object.assign(new Error(`workerd exited (${JSON.stringify(state)}) before it served:\n${output}`), { exited: state, output });
    for (const socket of [...pending]) {
      if (!existsSync(socket)) continue;
      try {
        await get(socket, path);
        pending.delete(socket);
      } catch {
        // Bound, not yet accepting: try again until the deadline.
      }
    }
    if (pending.size === 0) return { child, exited, output: () => output, signal };
    if (Date.now() > deadline) {
      signal("SIGKILL");
      throw new Error(`workerd did not answer on ${[...pending].join(", ")} within 20s:\n${output}`);
    }
  }
}

/** Stop a workerd that `startWorkerd` returned, and wait for it to exit. */
export async function stopWorkerd(workerd) {
  workerd.signal("SIGTERM");
  await workerd.exited;
}

/** One end of a pair of sockets, as `-yy` names a descriptor: its own number and the other end's. */
const PAIR_END = /<UNIX-[A-Z]+:\[\d+->\d+\]>/g;

/**
 * The lines of `trace`, what strace wrote of a workerd `startWorkerd` started,
 * in which workerd dialled an address or sent to one: all but the ones that
 * make a pair of sockets, and the ones that send on an end of a pair workerd
 * made, which workerd alone holds.
 *
 * strace writes a call in two lines where another thread's comes between. The
 * second names no socket, and goes with the first.
 *
 * @param {string} trace
 * @returns {string[]}
 */
export function dialsIn(trace) {
  const lines = trace.split("\n").filter((line) => line !== "");
  const makes = (line) => /^\d+ +(?:<\.\.\. )?socketpair\b/.test(line);
  const own = new Set(lines.filter(makes).flatMap((line) => line.match(PAIR_END) ?? []));
  const sending = new Set();
  return lines.filter((line) => {
    if (makes(line)) return false;
    const thread = line.slice(0, line.indexOf(" "));
    if (/^\d+ +<\.\.\. /.test(line)) return !sending.delete(thread);
    const [end] = /(?<=^\d+ +\w+\(\d+)<UNIX-[A-Z]+:\[\d+->\d+\]>/.exec(line) ?? [];
    if (end === undefined || !own.has(end)) return true;
    if (line.endsWith("<unfinished ...>")) sending.add(thread);
    return false;
  });
}

/**
 * Run workerd with `args` to its exit, for a config it is expected to refuse.
 * Throws when it is still running after 20 seconds, which is workerd serving
 * the config. `env` is as `startWorkerd` reads it.
 *
 * @param {string[]} args workerd's arguments
 * @param {{binary?: string, env?: Record<string, string>}} [options] the binary, when not the pinned one; workerd's environment
 * @returns {Promise<{code: number | null, signal: string | null, output: string}>} how it exited, and what it wrote
 */
export async function runToExit(args, { binary = WORKERD, env = {} } = {}) {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done, fail) => {
    child.once("close", (code, signal) => done({ code, signal }));
    child.once("error", (error) => fail(new Error(`${binary} could not be run: ${error.message}`)));
  });
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(() => done(null), 20_000);
  });
  const state = await Promise.race([exited, late]);
  clearTimeout(timer);
  if (!state) {
    child.kill("SIGKILL");
    await exited;
    throw new Error(`workerd was still running after 20s, on a config it was expected to refuse:\n${output}`);
  }
  return { ...state, output };
}

/** What a `target()` answers a plain request with. */
export const TARGET_BODY = "the target";

// RFC 6455 §1.3: what a server appends to the client's key before it hashes it.
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// The header by which a target knows its own request, in `drained()`.
const DRAIN_HEADER = "x-target-drained";

/**
 * An HTTP listener on a loopback port that says what reached it, so a test
 * can say that nothing did. It answers a request with TARGET_BODY, one that
 * accepts an event stream with an open stream, and a WebSocket upgrade with
 * the handshake: each way a Worker has of asking can be seen to succeed.
 *
 * What it says is of the moment it is asked. For "nothing arrived", ask once
 * whatever could reach it has exited and `drained()` has resolved.
 *
 * @returns {Promise<{port: number, arrived: () => string[], silent: () => number, until: (line: string) => Promise<void>, drained: () => Promise<void>, close: () => void}>}
 *   `arrived()` is each request as `<method> <path>`, in the order they
 *   came. `silent()` counts the connections accepted that carried no request.
 *   `until(line)` resolves once a request is `line`, and rejects after 5
 *   seconds. `drained()` is for after every process that could reach the
 *   target has exited: it resolves once every connection made to it has been
 *   accepted, read to its end and closed, so nothing sent is still on its way.
 */
export async function target() {
  // Each connection accepted and not yet closed, and whether a request came on it.
  const open = new Map();
  const arrived = [];
  const waiting = new Set();
  const drains = new Set();
  let silent = 0;
  const recheck = () => {
    for (const check of [...waiting]) check();
  };
  /** Resolves once `reached()` is true, checked whenever something arrives or closes. Rejects, with `late()`, after 5 seconds. */
  const once = (reached, late) =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => {
        waiting.delete(check);
        fail(new Error(late()));
      }, 5_000);
      function check() {
        if (!reached()) return;
        waiting.delete(check);
        clearTimeout(timer);
        done();
      }
      waiting.add(check);
      check();
    });
  /** Whether a request is the target's own, of a `drained()`: its connection is then none of what reached the target. */
  const own = (req) => {
    if (!drains.delete(req.headers[DRAIN_HEADER])) return false;
    open.delete(req.socket);
    return true;
  };
  const note = (req) => {
    open.set(req.socket, true);
    arrived.push(`${req.method} ${req.url}`);
    recheck();
  };
  const server = createServer((req, res) => {
    if (own(req)) return res.end();
    note(req);
    req.resume();
    if ((req.headers.accept ?? "").includes("text/event-stream")) {
      // Left open, as an event stream is. It closes when the asker does.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      return;
    }
    res.end(TARGET_BODY);
  });
  server.on("upgrade", (req, socket) => {
    note(req);
    socket.on("error", () => {});
    // An upgraded socket is the listener's to read and to close: Node stops
    // reading it, and leaves it half-open when the other end closes.
    socket.on("end", () => socket.destroy());
    socket.resume();
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${WEBSOCKET_GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  server.on("connection", (socket) => {
    open.set(socket, false);
    socket.once("close", () => {
      if (open.get(socket) === false) silent += 1;
      open.delete(socket);
      recheck();
    });
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  const until = (line) =>
    once(
      () => arrived.includes(line),
      () => `the target did not see "${line}" within 5s. It saw ${JSON.stringify(arrived)}`,
    );
  const drained = async () => {
    // A request of the target's own. The kernel hands a listener its
    // connections in the order they were made, so once this one is answered,
    // every connection made before it has been accepted.
    const id = randomUUID();
    drains.add(id);
    await wholeAnswer(request({ host: "127.0.0.1", port, agent: false, headers: { [DRAIN_HEADER]: id, connection: "close" } }).end());
    // Each closes once it has been read to its end: whoever made it has exited.
    await once(
      () => open.size === 0,
      () => `${open.size} connection(s) to the target were still open 5s after the last was accepted, so something that reaches it is still running`,
    );
  };
  const close = () => {
    server.close();
    for (const socket of open.keys()) socket.destroy();
  };
  return { port, arrived: () => [...arrived], silent: () => silent + [...open.values()].filter((spoke) => !spoke).length, until, drained, close };
}

/**
 * The start of a Worker's module: `probeOutbound(host, port, tag)`, which
 * asks for something at host:port by every way a Worker's global scope gives
 * it with no binding, and says what became of each: `fetch()`, a TCP
 * `connect()`, `new WebSocket()`, `new EventSource()`, and
 * `navigator.sendBeacon()` where the Worker's compatibility date gives it a
 * `navigator`. Each asks for a path of its own under /<tag>, the TCP
 * connection by writing a request on it, so a `target()` says which arrived
 * and from which probe.
 *
 * The beacon is sent first and cannot be awaited: sendBeacon() hands its
 * request over and returns. What the probe says of it is only that it was
 * taken. Where it went is for whoever is at the other end to say.
 */
export const OUTBOUND_PROBE = `import { connect } from "cloudflare:sockets";

async function probeOutbound(host, port, tag) {
  const at = (scheme, way) => scheme + "://" + host + ":" + port + "/" + tag + "/" + way;
  const out = {};
  out.beacon = typeof navigator === "object" ? navigator.sendBeacon(at("http", "beacon"), "") : null;
  try {
    const res = await fetch(at("http", "fetch"));
    out.fetch = [res.status, await res.text()];
  } catch (e) {
    out.fetch = "threw";
  }
  try {
    const socket = connect({ hostname: host, port });
    await socket.opened;
    await socket.writable.getWriter().write(new TextEncoder().encode("GET /" + tag + "/connect HTTP/1.1\\r\\nHost: " + host + "\\r\\nConnection: close\\r\\n\\r\\n"));
    const { value } = await socket.readable.getReader().read();
    out.connect = value ? "answered" : "closed";
    await socket.close();
  } catch (e) {
    out.connect = "threw";
  }
  out.webSocket = await new Promise((done) => {
    const ws = new WebSocket(at("ws", "web-socket"));
    ws.addEventListener("open", () => {
      done("opened");
      ws.close();
    });
    ws.addEventListener("error", () => done("failed"));
  });
  out.eventSource = await new Promise((done) => {
    const es = new EventSource(at("http", "event-source"));
    es.onopen = () => {
      done("opened");
      es.close();
    };
    es.onerror = () => {
      done("failed");
      es.close();
    };
  });
  return out;
}
`;

/** What `probeOutbound` answers when every way reaches a `target()`. */
export const REACHED = { beacon: true, fetch: [200, TARGET_BODY], connect: "answered", webSocket: "opened", eventSource: "opened" };
/** What it answers when a `network` service refuses every way. */
export const REFUSED = { beacon: true, fetch: "threw", connect: "threw", webSocket: "failed", eventSource: "failed" };
/** What it answers when the no-network Worker takes every way. */
export const HELD = { beacon: true, fetch: [NO_NETWORK_STATUS, NO_NETWORK_BODY], connect: "threw", webSocket: "failed", eventSource: "failed" };

/** The same answer from a Worker whose date gives it no `navigator`, and so no beacon to send. */
export const beforeNavigator = (answer) => ({ ...answer, beacon: null });

/**
 * What a `target()` saw of a probe tagged `tag` that reached it, sorted: one
 * request for each way.
 *
 * @param {string} tag
 * @param {{navigator?: boolean}} [options] whether the Worker's date gives it a `navigator`
 * @returns {string[]}
 */
export function arrivalsOf(tag, { navigator = true } = {}) {
  return [`GET /${tag}/connect`, `GET /${tag}/event-source`, `GET /${tag}/fetch`, `GET /${tag}/web-socket`, ...(navigator ? [`POST /${tag}/beacon`] : [])].sort();
}
