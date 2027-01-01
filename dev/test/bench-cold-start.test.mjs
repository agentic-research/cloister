// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The cold-start bench starts the checkout's gateway as `task dev` does
// (dev/bench-cold-start.mjs): wrangler dev, named the checkout's wrangler.toml
// and bound to its .env.local, or to an empty file where the checkout holds
// none. Each sample is of the server its run started, so a run stops every
// process of it, and none starts while something holds the port. Imported, it
// starts nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

import { freePort } from "../../cli/test/cluster/free-ports.mjs";
import { clusterCopy, servedEdit, staleDeclaration } from "../../cli/test/fixtures/cluster-copy.mjs";
import { eventually, stillRuns } from "../../cli/test/fixtures/stand-ins.mjs";
import { bench, benchWranglerArgs, timeStart } from "../bench-cold-start.mjs";

/** The port of a server of the test's own on loopback, which answers each request with `status()`. */
async function answering(t, status) {
  const server = createServer((_, res) => res.writeHead(status()).end());
  t.after(() => new Promise((closed) => { server.close(closed); server.closeAllConnections(); }));
  await new Promise((listening) => server.listen({ host: "127.0.0.1", port: 0 }, listening));
  return server.address().port;
}

/**
 * A server as wrangler is one: a program that starts another, and takes a
 * while to end once it is asked to. `ids` gives the id of each that runs by
 * now, the two of them once both do.
 */
function program(t) {
  const dir = mkdtempSync(join(tmpdir(), "bench-cold-start-"));
  const script = join(dir, "server.mjs");
  writeFileSync(script, `
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const [, script, dir, name] = process.argv;
if (name === "leader") {
  process.on("SIGTERM", () => setTimeout(() => process.exit(), 300));
  spawn(process.execPath, [script, dir, "other"], { stdio: "ignore" });
}
writeFileSync(dir + "/" + name + ".part", String(process.pid));
renameSync(dir + "/" + name + ".part", dir + "/" + name);
setInterval(() => {}, 1_000);
`);
  const ids = () => ["leader", "other"].map((name) => join(dir, name)).filter((file) => existsSync(file)).map((file) => Number(readFileSync(file, "utf8")));
  t.after(() => {
    for (const id of ids().filter(stillRuns)) process.kill(id, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  return { args: [script, dir, "leader"], ids };
}

/**
 * Holds when a run has stopped both processes of a program: both were asked
 * to end, and the run waited for the one it started.
 */
async function ended({ ids }) {
  const started = ids();
  assert.equal(started.length, 2, "the program and the one it starts both ran");
  assert.equal(stillRuns(started[0]), false, "the run waited for the program it started");
  await eventually(() => !started.some(stillRuns), () => `still running: ${started.filter(stillRuns)}`, 5_000);
}

test("a run times its server to its first 200, and stops every process of it", { timeout: 60_000 }, async (t) => {
  const server = program(t);
  const port = await answering(t, () => (server.ids().length === 2 ? 200 : 503));
  const { firstHealthyMs, totalMs } = await timeStart(process.execPath, server.args, { env: process.env, port, stop: new AbortController().signal });
  assert.ok(firstHealthyMs > 0 && firstHealthyMs < totalMs, `${firstHealthyMs} of ${totalMs}`);
  await ended(server);
});

test("a run that is stopped stops its server, and one whose server ends says how it ended", { timeout: 60_000 }, async (t) => {
  const server = program(t);
  const stop = new AbortController();
  const port = await answering(t, () => {
    if (server.ids().length === 2) stop.abort(new Error("stopped by the test"));
    return 503;
  });
  await assert.rejects(timeStart(process.execPath, server.args, { env: process.env, port, stop: stop.signal }), { message: "stopped by the test" });
  await ended(server);

  const never = await answering(t, () => 503);
  await assert.rejects(
    timeStart(process.execPath, ["-e", "process.exit(3)"], { env: process.env, port: never, stop: new AbortController().signal }),
    { message: "the server ended before it answered, by status 3" },
  );
});

test("no run starts while something holds the port", { timeout: 20_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const port = await answering(t, () => 200);
  await assert.rejects(
    bench({ port, stop: new AbortController().signal, spawn: () => assert.fail("a run started") }),
    { message: `something holds 127.0.0.1:${port}, and its answers would be timed: stop it first` },
  );
});

test("no run starts where the declaration the gateway would serve is not what cluster.toml renders now (ADR-0090 §4)", async (t) => {
  const { dir, edit } = await clusterCopy(t);
  edit(servedEdit);
  await assert.rejects(
    bench({ checkout: dir, stop: new AbortController().signal, spawn: () => assert.fail("a run started") }),
    { message: staleDeclaration(dir) },
  );
});

test("a run is the wrangler installed in the checkout, started there", async (t) => {
  t.mock.method(console, "log", () => {});
  const { dir } = await clusterCopy(t);
  const installed = join(dir, "node_modules", "wrangler");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ bin: "wrangler.js" }));
  const port = await freePort();
  const stop = new AbortController();
  const started = [];
  const spawn = (command, args, { cwd, env }) => {
    started.push({ command, args, cwd, explorer: env.X_LOCAL_EXPLORER, record: env.X_LOCAL_OBSERVABILITY });
    stop.abort(new Error("one run shows it"));
    throw stop.signal.reason;
  };
  await assert.rejects(bench({ checkout: dir, port, stop: stop.signal, spawn }), { message: "one run shows it" });
  // Its port answers as the Worker alone, unless this shell says otherwise (ADR-0042, amended 2027-01-01).
  const explorer = process.env.X_LOCAL_EXPLORER ?? "false";
  const record = process.env.X_LOCAL_OBSERVABILITY ?? explorer;
  assert.deepEqual(started, [{ command: process.execPath, args: [join(installed, "wrangler.js"), ...benchWranglerArgs(dir, port)], cwd: dir, explorer, record }]);
});

test("the bench runs wrangler dev named the checkout's wrangler.toml and .env.local, on port 8787, and an empty file where the checkout holds no .env.local", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "bench-cold-start-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const named = (file) => ["dev", "--config", join(checkout, "wrangler.toml"), "--port", "8787", "--env-file", file];
  assert.deepEqual(benchWranglerArgs(checkout), named(devNull));
  writeFileSync(join(checkout, ".env.local"), "");
  assert.deepEqual(benchWranglerArgs(checkout), named(join(checkout, ".env.local")));
});
