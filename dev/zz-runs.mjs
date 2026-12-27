// A measurement, never merged: what an engine says of a run's containers, and
// what `cluster up`'s clearing does with them (cli/lib/cluster/compose-containers.mjs).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { clearLastRun, endedRuns, leftBehind, projectContainers } from "../cli/lib/cluster/compose-containers.mjs";
import { engineExec } from "../cli/lib/cluster/compose-up.mjs";

const engine = process.argv[2];
const IMAGE = "mcr.microsoft.com/cbl-mariner/base/python@sha256:d1dd9c1296ec1a311efc2dd35d74a9c8f2be3c5e264d9a26c847b1123807312c";
const PROJECT = "zzruns";
const failures = [];
const say = (line) => console.log(`zz: ${line}`);
const check = (ok, line) => { say(`${ok ? "ok  " : "FAIL"} ${line}`); if (!ok) failures.push(line); };
const run = (...args) => spawnSync(engine, args, { encoding: "utf8", timeout: 240_000 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dir = mkdtempSync("/tmp/zz-runs-");
const file = join(dir, "compose.yaml");
// `tool` will not start over a file its last run left, as ley-line-open's daemon
// will not, and it keeps a named volume and an anonymous one.
const TOOL = "import os, time; kept = sorted(os.listdir('/data')); open('/data/' + str(len(kept)), 'x'); print('kept', kept, flush=True); open('/tmp/mine', 'x').write('x'); open('/scratch/mine', 'x').write('x'); time.sleep(3600)";
const SLEEP = "import time; time.sleep(3600)";
const PORT = 18977;
writeFileSync(file, `name: ${PROJECT}
services:
  relay:
    image: ${IMAGE}
    command: ["python3", "-c", ${JSON.stringify(SLEEP)}]
  tool:
    image: ${IMAGE}
    network_mode: "service:relay"
    command: ["python3", "-c", ${JSON.stringify(TOOL)}]
    volumes: ["kept:/data", "/scratch"]
  other:
    image: ${IMAGE}
    command: ["python3", "-c", ${JSON.stringify(SLEEP)}]
volumes:
  kept: {}
`);
const compose = (...args) => {
  const r = run("compose", "-f", file, ...args);
  if (r.status !== 0) say(`compose ${args.join(" ")} exited ${r.status}: ${r.stderr.trim().split("\n").slice(-4).join(" | ")}`);
  return r;
};
const services = ["relay", "tool", "other"].map((service) => ({ service }));
const rowsNow = async () => {
  const last = await projectContainers({ exec: engineExec, engine, project: PROJECT });
  if ("refusal" in last) throw new Error(last.refusal);
  return last.rows;
};
const byService = (rows) => Object.fromEntries(rows.map((row) => [row.Config.Labels["com.docker.compose.service"], row]));
const show = (what, row) => say(`${what}: ${JSON.stringify({ Id: row.Id.slice(0, 12), State: row.State, NetworkMode: row.HostConfig?.NetworkMode, oneoff: row.Config.Labels["com.docker.compose.oneoff"], Mounts: row.Mounts?.map(({ Type, Name, Destination }) => [Type, Name?.slice(0, 14), Destination]) })}`);
const clear = async () => {
  const lines = [];
  const rows = await rowsNow();
  const kept = await clearLastRun(rows, services, { exec: engineExec, engine, project: PROJECT, log: (line) => lines.push(line) });
  for (const line of lines) say(`  up says: ${line}`);
  check(kept.length === 0, `the last run is cleared (${kept.join("; ")})`);
  return lines;
};
const runs = (row) => row?.State.Running === true;

try {
  say(run("--version").stdout.trim());
  check(compose("up", "-d").status === 0, "it starts");
  await sleep(1500);
  let rows = byService(await rowsNow());
  for (const [service, row] of Object.entries(rows)) show(service, row);
  check(Object.values(rows).every(runs), "each runs");
  check(leftBehind(await rowsNow()).length === 0, "none is left behind");
  check((await clear()).length === 0, "nothing is cleared while each runs");
  const first = rows;

  // 1. The tool is killed, and compose alone starts it again.
  run("kill", rows.tool.Id);
  rows = byService(await rowsNow());
  show("tool, killed", rows.tool);
  compose("up", "-d");
  await sleep(1500);
  rows = byService(await rowsNow());
  show("tool, started again by compose alone", rows.tool);
  check(rows.tool.Id === first.tool.Id && !runs(rows.tool), "compose alone starts the same container, whose program ends over its last run's file");
  say(`its log: ${JSON.stringify(run("logs", "--tail", "3", rows.tool.Id))}`.slice(0, 600));

  // 2. Cleared first, it is a new one.
  await clear();
  check(byService(await rowsNow()).tool === undefined, "the tool's container is gone");
  const anonymous = first.tool.Mounts.find(({ Destination }) => Destination === "/scratch");
  check(run("volume", "inspect", anonymous.Name).status !== 0, "and its anonymous volume with it");
  compose("up", "-d");
  await sleep(1500);
  rows = byService(await rowsNow());
  check(runs(rows.tool) && rows.tool.Id !== first.tool.Id, "compose makes a new one, which runs");
  check(rows.relay.Id === first.relay.Id && rows.other.Id === first.other.Id, "and leaves the others as they were");
  say(`the new one's log: ${run("logs", "--tail", "3", rows.tool.Id).stdout.trim()}`);
  check(run("logs", rows.tool.Id).stdout.includes("kept ['0'"), "and it has what the last run kept in its declared state");

  // 3. The relay is killed: the tool runs on in a namespace no one reaches.
  const before = rows;
  run("kill", rows.relay.Id);
  rows = byService(await rowsNow());
  show("relay, killed", rows.relay);
  show("tool, whose relay was killed", rows.tool);
  say(`left behind: ${JSON.stringify(leftBehind(Object.values(rows)))}`);
  const refused = run("rm", "--volumes", rows.relay.Id);
  say(`rm of the relay while the tool has joined it: exit ${refused.status} ${refused.stderr.trim()}`);
  await clear();
  compose("up", "-d");
  await sleep(1500);
  rows = byService(await rowsNow());
  for (const service of ["relay", "tool"]) check(runs(rows[service]) && rows[service].Id !== before[service].Id, `${service} runs in a new container`);
  check(leftBehind(Object.values(rows)).length === 0, "and none is left behind");
  check(rows.other.Id === first.other.Id, "the other is as it was");

  // 4. All stopped, as Ctrl-C leaves them, and an operator's own `compose run` beside them.
  const once = compose("run", "-d", "--no-deps", "other", "python3", "-c", "print('mine')");
  await sleep(1000);
  compose("stop", "-t", "1");
  const all = await rowsNow();
  for (const row of all) show("stopped", row);
  say(`ended: ${JSON.stringify(endedRuns(all, services))}`);
  await clear();
  const left = await rowsNow();
  for (const row of left) show("left", row);
  check(left.length === (once.status === 0 ? 1 : 0), "all but the operator's own one-off container are gone");
  compose("up", "-d");
  await sleep(1500);
  rows = byService((await rowsNow()).filter((row) => row.Config.Labels["com.docker.compose.oneoff"] !== "True"));
  check(services.every(({ service }) => runs(rows[service])), "each runs again");
  compose("down", "--volumes");
  // `down` leaves the operator's one-off container: it goes here.
  for (const row of await rowsNow()) run("rm", "--force", row.Id);
  check((await rowsNow()).length === 0, "the project has no container");

  // 5. A container that could not be started: its port is taken.
  const holder = createServer().listen(PORT, "127.0.0.1");
  await new Promise((resolve) => holder.once("listening", resolve));
  writeFileSync(file, `name: ${PROJECT}\nservices:\n  other:\n    image: ${IMAGE}\n    command: ["python3", "-c", ${JSON.stringify(SLEEP)}]\n    ports: ["127.0.0.1:${PORT}:80"]\n`);
  compose("up", "-d");
  for (const row of await rowsNow()) show("never started", row);
  await clear();
  check((await rowsNow()).length === 0, "it is gone too");
  holder.close();
  compose("up", "-d");
  check(runs(byService(await rowsNow()).other), "and starts once its port is free");
} catch (error) {
  check(false, error.stack);
} finally {
  compose("down", "--volumes", "--remove-orphans");
}
console.log(failures.length === 0 ? "zz: PASS" : `zz: ${failures.length} FAILED\n${failures.join("\n")}`);
process.exitCode = failures.length === 0 ? 0 : 1;
