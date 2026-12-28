// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A port a test is given (free-ports.mjs) is its own until its process ends.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";

import { FIRST, LAST, freePort, freePorts, takes } from "./free-ports.mjs";

for (const [ends, end] of [
  ["has nothing left to do", (other) => other.stdin.end()],
  ["is killed", (other) => other.kill("SIGKILL")],
]) {
  test(`a port is one process's until that ${ends}`, async (t) => {
    const other = spawn(process.execPath, ["--input-type=module", "--eval", [
      `import { freePort } from ${JSON.stringify(new URL("./free-ports.mjs", import.meta.url).href)};`,
      "console.log(await freePort());",
      "process.stdin.resume();",
    ].join("\n")], { stdio: ["pipe", "pipe", "inherit"] });
    t.after(() => other.kill("SIGKILL"));
    const signal = AbortSignal.timeout(30_000);
    const port = Number(String(await once(other.stdout, "data", { signal })));
    assert.equal(await takes(port), false, "another process has it");
    end(other);
    await once(other, "exit", { signal });
    assert.equal(await takes(port), true, "that process has ended");
    assert.equal(await takes(port), false, "this one has it already");
  });
}

test("a port something listens on is given to no test", async (t) => {
  const holder = createServer();
  await new Promise((listening) => holder.listen({ host: "127.0.0.1", port: 0 }, () => listening(undefined)));
  t.after(() => holder.close());
  assert.equal(await takes(holder.address().port), false);
});

test("a test is given as many ports as it asks for, of the ones the system gives no server that asks for any", async (t) => {
  const ports = await freePorts(3);
  assert.equal(new Set([...ports, await freePort()]).size, 4);
  for (const port of ports) assert.ok(port >= FIRST && port <= LAST, `${port}`);
  // Where Linux starts, and macOS, unless the machine is told otherwise.
  const usual = { linux: 32_768, darwin: 49_152 }[process.platform];
  assert.ok(LAST < usual, `${LAST} is beneath ${usual}`);
  const first = Number(process.platform === "linux"
    ? readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]
    : execFileSync("sysctl", ["-n", "net.inet.ip.portrange.first"], { encoding: "utf8", timeout: 30_000 }));
  if (first <= LAST) t.diagnostic(`this machine is told to give ports from ${first} on, so it may give a server one a test has`);
});
