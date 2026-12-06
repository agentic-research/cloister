// SPDX-License-Identifier: AGPL-3.0-or-later
//
// workerd, run on a config, for a test that asks what a config does and not
// what it says. workerd-config.mjs beside this file reads a config as workerd
// would; this starts the workerd this repository pins on one, and asks its
// Workers over unix sockets.
//
// It also holds the one question three tests ask a running Worker: what its
// global outbound did with a request, by `fetch()` and by a TCP `connect()`.
// The answers are compared whole, so the question is written once.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";

import { NO_NETWORK_BODY, NO_NETWORK_STATUS } from "../../cli/lib/cluster/workerd-no-network.mjs";

/**
 * The workerd binary for this platform, and the compatibility date its package
 * exports: one the binary takes, and the one the tests' Workers are written
 * on. The binary takes later ones too, up to the date it names when it
 * refuses one.
 */
export const { default: WORKERD, compatibilityDate } = createRequire(import.meta.url)("workerd");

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
export function get(socketPath, path) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => done({ status: res.statusCode, body }));
    });
    req.on("error", fail);
    req.end();
  });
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
 * Start workerd with `args`. Returns once every unix socket in `sockets`
 * answers a GET of `path`, with any status; throws, with what workerd wrote,
 * when it exits first or does not answer in 20 seconds.
 *
 * @param {string[]} args workerd's arguments: `serve`, the config, flags
 * @param {string[]} sockets the unix sockets the config (or a `--socket-addr`) has it listen on
 * @param {{path?: string, binary?: string}} [options] the path asked for, and the binary, when not the pinned one
 * @returns {Promise<{child: import("node:child_process").ChildProcess, exited: Promise<{code: number | null, signal: string | null}>, output: () => string}>}
 */
export async function startWorkerd(args, sockets, { path = "/", binary = WORKERD } = {}) {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  const deadline = Date.now() + 20_000;
  const pending = new Set(sockets);
  for (;;) {
    const state = await Promise.race([exited, new Promise((done) => setTimeout(() => done(null), 50))]);
    if (state) throw new Error(`workerd exited (${JSON.stringify(state)}) before it served:\n${output}`);
    for (const socket of [...pending]) {
      if (!existsSync(socket)) continue;
      try {
        await get(socket, path);
        pending.delete(socket);
      } catch {
        // Bound, not yet accepting: try again until the deadline.
      }
    }
    if (pending.size === 0) return { child, exited, output: () => output };
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`workerd did not answer on ${[...pending].join(", ")} within 20s:\n${output}`);
    }
  }
}

/** Stop a workerd that `startWorkerd` returned, and wait for it to exit. */
export async function stopWorkerd(workerd) {
  workerd.child.kill("SIGTERM");
  await workerd.exited;
}

/**
 * Run workerd with `args` to its exit, for a config it is expected to refuse.
 * Throws when it is still running after 20 seconds, which is workerd serving
 * the config.
 *
 * @param {string[]} args workerd's arguments
 * @param {{binary?: string}} [options] the binary, when not the pinned one
 * @returns {Promise<{code: number | null, signal: string | null, output: string}>} how it exited, and what it wrote
 */
export async function runToExit(args, { binary = WORKERD } = {}) {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((done) => child.once("close", (code, signal) => done({ code, signal })));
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

/** What a `target()` answers every request with. */
export const TARGET_BODY = "the target";

/**
 * An HTTP listener on a loopback port that counts the connections it accepts,
 * so a test can say that nothing dialled it.
 *
 * @returns {Promise<{port: number, connections: () => number, close: () => void}>}
 */
export async function target() {
  let connections = 0;
  const server = createServer((_req, res) => res.end(TARGET_BODY));
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  return { port: server.address().port, connections: () => connections, close: () => server.close() };
}

/**
 * The start of a Worker's module: `probeOutbound(host, port)`, which says
 * what the Worker's global outbound did with a request to host:port, by
 * `fetch()` and by a TCP `connect()`.
 */
export const OUTBOUND_PROBE = `import { connect } from "cloudflare:sockets";

async function probeOutbound(host, port) {
  const out = { fetchIs: typeof fetch };
  try {
    const res = await fetch("http://" + host + ":" + port + "/");
    out.status = res.status;
    out.fetched = await res.text();
  } catch (e) {
    out.fetchThrew = true;
  }
  try {
    const socket = connect({ hostname: host, port });
    await socket.opened;
    out.connected = true;
    await socket.close();
  } catch (e) {
    out.connectThrew = true;
  }
  return out;
}
`;

/** What `probeOutbound` answers when both ways out reach a `target()`. */
export const REACHED = { fetchIs: "function", status: 200, fetched: TARGET_BODY, connected: true };
/** What it answers when a `network` service refuses both. */
export const REFUSED = { fetchIs: "function", fetchThrew: true, connectThrew: true };
/** What it answers when the no-network Worker takes both. */
export const HELD = { fetchIs: "function", status: NO_NETWORK_STATUS, fetched: NO_NETWORK_BODY, connectThrew: true };
