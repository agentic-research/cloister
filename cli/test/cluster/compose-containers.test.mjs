// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0078 §8: a run starts from its image and its declared state. What
// `cloister cluster up` finds of a compose cluster's last run, and what it
// clears of it, against a stand-in engine. dev/compose-serves.mjs kills the
// containers of a real one.
//
// Run with: node --test cli/test/cluster/compose-containers.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { clearLastRun, endedRuns, leftBehind, projectContainers } from "../../lib/cluster/compose-containers.mjs";
import { container, ended, engine } from "../fixtures/container-engine.mjs";

const asked = (exec) => projectContainers({ exec, engine: "docker", project: "shop" });
const LISTED = "docker ps -a -q --filter label=com.docker.compose.project=shop";
/** What `up` asks compose of a cluster in which one container runs in the network namespace of another. */
const HASHES = "docker compose config --hash *";
/** Compose's hash of tool.http's service, as `container` was made with it. */
const SAME = new Map([["tool.http", "made-tool.http"]]);

test("a project's containers are the ones the engine lists under its label, each as the engine describes it", async () => {
  const containers = [container("router"), container("tool", { state: ended(1) })];
  const e = engine({ containers });
  assert.deepEqual(await asked(e.exec), { rows: containers });
  assert.deepEqual(e.calls, [LISTED, "docker container inspect c-router c-tool"]);
  const none = engine();
  assert.deepEqual(await asked(none.exec), { rows: [] });
  assert.deepEqual(none.calls, [LISTED]);
});

test("an engine that does not say which containers a project has is refused, in its own words", async () => {
  const ok = (stdout) => ({ status: 0, stdout, stderr: "" });
  const no = (stderr) => ({ status: 1, stdout: "", stderr });
  for (const [answers, words] of [
    [[no("Cannot connect to the Docker daemon")], " (Cannot connect to the Docker daemon)"],
    // One went as they were asked of: the engine describes the other, and fails.
    [[ok("c1\nc2\n"), { ...no("Error: No such container: c2"), stdout: '[{"Id": "c1"}]' }], " (Error: No such container: c2)"],
    [[ok("c1\n"), ok("not JSON")], ""],
    [[ok("c1\n"), ok("{}")], ""],
  ]) {
    assert.deepEqual(await asked(async () => answers.shift()), { refusal: `the engine does not say which containers shop has${words}` });
  }
});

test("a container is left behind unless the one whose network namespace it joined was started before it, and runs (ADR-0091 §3)", () => {
  const at = (StartedAt, more = {}) => ({ state: { StartedAt, ...more } });
  const joined = (relay, tool) => leftBehind([container("tool", { joins: "c-tool.http", ...tool }), container("tool.http", relay)], SAME);
  const left = (why) => [{ id: "c-tool", service: "tool", why }];
  // Times as the engine writes them, to the nanosecond, with no trailing zero.
  for (const [first, then] of [
    ["2026-12-27T12:00:00Z", "2026-12-27T12:00:01Z"],
    ["2026-12-27T12:00:00.1Z", "2026-12-27T12:00:00.100000001Z"],
    ["2026-12-27T12:00:00.12Z", "2026-12-27T12:00:00.2Z"],
    ["2026-12-27T13:00:00.5+01:00", "2026-12-27T12:00:00.6Z"],
  ]) {
    assert.deepEqual(joined(at(first), at(then)), [], `${first}, then ${then}`);
    assert.deepEqual(joined(at(then), at(first)), left("tool.http, whose network namespace it joined, was started after it"), `${then}, after ${first}`);
  }
  const [first, then] = ["2026-12-27T12:00:00Z", "2026-12-27T12:00:01Z"];
  assert.deepEqual(joined(at(first, ended(0)), at(then)), left("tool.http, whose network namespace it joined, has ended"));
  for (const [relay, tool] of [[undefined, then], [first, undefined], [first, "yesterday"], [first, first]]) {
    assert.deepEqual(joined(at(relay), at(tool)), left("the engine does not say whether tool.http, whose network namespace it joined, was started after it"));
  }
  // One that has ended is started in the namespace the other has then.
  assert.deepEqual(joined(at(then), at(first, ended(0))), []);
  // One on networks of its own joined no container, and one may have joined a
  // container that is gone.
  assert.deepEqual(leftBehind([container("router"), container("tool", { joins: "c-gone" })], SAME), left("the container whose network namespace it joined is gone"));
});

test("a container is left behind where compose is about to replace the one whose network namespace it joined, or does not say (ADR-0091 §3)", () => {
  // A bundle that serves two ports on loopback alone: the relay of the second
  // is in the first's namespace too, and only the first is replaced.
  const joining = { joins: "c-tool.http", state: { StartedAt: "2026-12-27T12:00:01Z" } };
  const rows = (labels = {}) => [container("router"), container("tool", joining), container("tool.admin", joining), container("tool.http", { labels })];
  const left = (why) => [{ id: "c-tool", service: "tool", why }, { id: "c-tool.admin", service: "tool.admin", why }];
  const replaced = "tool.http, whose network namespace it joined, is not what this run starts, and is replaced";
  assert.deepEqual(leftBehind(rows(), SAME), []);
  assert.deepEqual(leftBehind(rows(), new Map([["tool.http", "another"]])), left(replaced));
  // One no hash is recorded on is one compose replaces.
  assert.deepEqual(leftBehind(rows({ "com.docker.compose.config-hash": undefined }), SAME), left(replaced));
  assert.deepEqual(leftBehind(rows(), null), left("compose does not say whether tool.http, whose network namespace it joined, is what this run starts"));
  // What another service is made of now changes nothing here, and compose
  // leaves the container of a service its files no longer name.
  assert.deepEqual(leftBehind(rows(), new Map([...SAME, ["router", "another"], ["tool", "another"]])), []);
  assert.deepEqual(leftBehind(rows(), new Map([["tool", "another"]])), []);
});

test("a container an operator made with `compose run` is theirs to stop, whatever becomes of the network namespace it joined", () => {
  const run = { Id: "c-tool-run-1", labels: { "com.docker.compose.oneoff": "True" } };
  assert.deepEqual(leftBehind([container("tool", { ...run, joins: "c-gone" }), container("tool", { ...run, joins: "c-tool.http" }), container("tool.http")], null), []);
});

test("the containers of the file's services that do not run have ended, each named with how, and first one that joined another's network namespace", () => {
  const rows = [
    container("router"),
    container("tool.http", { state: ended(0) }),
    container("tool", { joins: "c-tool.http", state: ended(137, { OOMKilled: true }) }),
    container("web", { state: ended(143) }),
    container("never", { state: { Status: "created", Running: false, ExitCode: 128, Error: "Ports are not available:\n\u001b[31mexposing port" } }),
    // An operator's own `compose run`, and a service the file does not name.
    container("tool", { Id: "c-tool-run-1", labels: { "com.docker.compose.oneoff": "True" }, state: ended(1) }),
    container("before", { state: ended(1) }),
  ];
  const services = ["router", "tool", "tool.http", "web", "never"].map((service) => ({ service }));
  assert.deepEqual(endedRuns(rows, services), [
    { id: "c-tool", service: "tool", how: "exit 137, out of memory", failed: true },
    { id: "c-tool.http", service: "tool.http", how: "exit 0", failed: false },
    // Ended by the signal it was stopped with.
    { id: "c-web", service: "web", how: "exit 143", failed: false },
    { id: "c-never", service: "never", how: "it never started, Ports are not available:\\u000a\\u001b[31mexposing port", failed: true },
  ]);
});

/**
 * What `clearLastRun` asks an engine with `containers` and its compose, which
 * says `hashes`, and what it says and leaves, for services by the names of the
 * containers.
 */
async function cleared(containers, exec = (e) => e.exec, hashes = undefined) {
  const e = engine({ containers, hashes });
  const said = [];
  const services = containers.map((row) => ({ service: row.Config.Labels["com.docker.compose.service"] }));
  const compose = (args) => e.exec("docker", ["compose", ...args]);
  const kept = await clearLastRun(containers, services, { exec: exec(e), compose, engine: "docker", project: "shop", log: (line) => said.push(line) });
  return { kept, asked: e.calls, said, left: e.left() };
}
const REMOVING = "cloister cluster up: removing each container that does not run, and what it wrote outside a declared state, for compose to make a new one (ADR-0078 §8):";

test("each container that has ended is removed with its anonymous volumes, and the end of a failed one's log is printed first; one that runs is left alone (ADR-0078 §8)", async () => {
  assert.deepEqual(await cleared([
    container("router"),
    container("tool.http", { state: ended(0), said: ["nobody asks for this\n", ""] }),
    container("tool", { joins: "c-tool.http", state: ended(1), said: ["listening\n", "panic: \u001b[31mno such file\nexit\n"] }),
  ]), {
    kept: [],
    asked: ["docker logs --tail 10 c-tool", "docker rm --volumes c-tool", "docker rm --volumes c-tool.http"],
    said: [REMOVING, "  tool: exit 1", "    | listening", "    | panic: \\u001b[31mno such file", "    | exit", "  tool.http: exit 0"],
    left: ["c-router"],
  });
  assert.deepEqual(await cleared([container("router")]), { kept: [], asked: [], said: [], left: ["c-router"] });
});

test("a container left behind is stopped, and then removed as one that has ended; what it said as it was stopped is not printed (ADR-0091 §3)", async () => {
  const stopping = "cloister cluster up: stopping tool: tool.http, whose network namespace it joined,";
  const tool = container("tool", { joins: "c-tool.http", said: ["killed\n", ""] });
  assert.deepEqual(await cleared([tool, container("tool.http", { state: { StartedAt: "2026-12-27T12:00:01Z" } })]), {
    kept: [],
    asked: [HASHES, "docker stop c-tool", LISTED, "docker container inspect c-tool c-tool.http", "docker rm --volumes c-tool"],
    said: [`${stopping} was started after it (ADR-0091 §3)`, REMOVING, "  tool: exit 137"],
    left: ["c-tool.http"],
  });
  assert.deepEqual(await cleared([container("tool.http", { state: ended(1) }), tool]), {
    kept: [],
    asked: [HASHES, "docker stop c-tool", LISTED, "docker container inspect c-tool.http c-tool", "docker rm --volumes c-tool", "docker logs --tail 10 c-tool.http", "docker rm --volumes c-tool.http"],
    said: [`${stopping} has ended (ADR-0091 §3)`, REMOVING, "  tool: exit 137", "  tool.http: exit 1"],
    left: [],
  });
  // Each of them is.
  const { kept, left } = await cleared([container("tool", { joins: "c-gone" }), container("web", { joins: "c-gone" })]);
  assert.deepEqual([kept, left], [[], []]);
});

test("before compose replaces a container, each that runs in its network namespace is removed, which podman asks for; the one replaced is left to compose (ADR-0091 §3)", async () => {
  const relay = container("tool.http");
  const tool = container("tool", { joins: "c-tool.http", state: { StartedAt: "2026-12-27T12:00:01Z" } });
  const replaced = { "tool.http": "another", tool: "made-tool" };
  assert.deepEqual(await cleared([relay, tool], undefined, replaced), {
    kept: [],
    asked: [HASHES, "docker stop c-tool", LISTED, "docker container inspect c-tool.http c-tool", "docker rm --volumes c-tool"],
    said: [
      "cloister cluster up: stopping tool: tool.http, whose network namespace it joined, is not what this run starts, and is replaced (ADR-0091 §3)",
      REMOVING, "  tool: exit 137",
    ],
    left: ["c-tool.http"],
  });
  // One that is what the run's files say is left, with those that joined it.
  assert.deepEqual(await cleared([relay, tool]), { kept: [], asked: [HASHES], said: [], left: ["c-tool.http", "c-tool"] });
  // A compose that has no such command, or answers it otherwise, costs the bundle a restart.
  for (const hashes of [null, { "tool.http": "a hash no more" }]) {
    const unsaid = await cleared([relay, tool], undefined, hashes);
    assert.deepEqual([unsaid.kept, unsaid.said[0], unsaid.left], [
      [], "cloister cluster up: stopping tool: compose does not say whether tool.http, whose network namespace it joined, is what this run starts (ADR-0091 §3)", ["c-tool.http"],
    ]);
  }
});

test("what cannot be stopped, described again or removed is why nothing may start, and nothing after it is touched", async () => {
  const behind = container("tool", { joins: "c-gone" });
  const over = container("web", { state: ended(0) });
  const failing = (verb, answer) => (e) => (bin, args) => (args[0] === verb ? answer : e.exec(bin, args));
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };

  const unstopped = await cleared([behind, over], failing("stop", no));
  assert.deepEqual([unstopped.kept, unstopped.asked, unstopped.left], [["tool could not be stopped (Error: no)"], [HASHES], ["c-tool", "c-web"]]);

  const unlisted = await cleared([behind, over], failing("ps", no));
  assert.deepEqual([unlisted.kept, unlisted.asked, unlisted.left], [["the engine does not say which containers shop has (Error: no)"], [HASHES, "docker stop c-tool"], ["c-tool", "c-web"]]);

  const unremoved = await cleared([container("api", { state: ended(0) }), over], failing("rm", no));
  assert.deepEqual([unremoved.kept, unremoved.said, unremoved.left], [["api's container could not be removed (Error: no)"], [REMOVING, "  api: exit 0"], ["c-api", "c-web"]]);
});
