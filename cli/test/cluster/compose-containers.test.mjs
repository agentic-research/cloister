// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0078 §8: a run starts from its image and its declared state. ADR-0071:
// what cluster.toml no longer declares does not go on running, nor does what
// another compose than Docker Compose made (ADR-0009), nor what keeps another's
// network namespace or address from when it was started, once that is the
// other's no more (ADR-0091 §3, ADR-0075 §23). What `cloister cluster
// up` and `cloister cluster down` find of a compose cluster's last run, and what
// they clear of it, against a stand-in engine. dev/compose-serves.mjs kills the
// containers of a real one, and dev/compose-up-images.mjs takes a bundle out of
// a cluster that runs on it.
//
// Run with: node --test cli/test/cluster/compose-containers.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";

import { clearLastRun, endedRuns, leftBehind, projectContainers, removeNetworks, removeStrays, strayNetworks } from "../../lib/cluster/compose-containers.mjs";
import { ADDED, ANOTHERS, ONE_OFF, container, ended, engine } from "../fixtures/container-engine.mjs";

const asked = (exec) => projectContainers({ exec, engine: "docker", project: "shop" });
const LISTED = "docker ps -a -q --filter label=com.docker.compose.project=shop";
/** What `up` asks compose of a cluster in which one container keeps something of another. */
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
  const joined = (relay, tool) => leftBehind([container("tool", { joins: "c-tool.http", ...tool }), container("tool.http", relay)], [], SAME);
  const left = (why) => [{ id: "c-tool", service: "tool", why: `${why} (ADR-0091 §3)` }];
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
  assert.deepEqual(leftBehind([container("router"), container("tool", { joins: "c-gone" })], [], SAME), left("the container whose network namespace it joined is gone"));
});

test("a container is left behind where compose is about to replace the one whose network namespace it joined, or does not say (ADR-0091 §3)", () => {
  // A bundle that serves two ports on loopback alone: the relay of the second
  // is in the first's namespace too, and only the first is replaced.
  const joining = { joins: "c-tool.http", state: { StartedAt: "2026-12-27T12:00:01Z" } };
  const rows = (labels = {}) => [container("router"), container("tool", joining), container("tool.admin", joining), container("tool.http", { labels })];
  const left = (text) => ["tool", "tool.admin"].map((service) => ({ id: `c-${service}`, service, why: `${text} (ADR-0091 §3)` }));
  const replaced = "tool.http, whose network namespace it joined, is not what this run starts, and is replaced";
  assert.deepEqual(leftBehind(rows(), [], SAME), []);
  assert.deepEqual(leftBehind(rows(), [], new Map([["tool.http", "another"]])), left(replaced));
  // One no hash is recorded on is one compose replaces.
  assert.deepEqual(leftBehind(rows({ "com.docker.compose.config-hash": undefined }), [], SAME), left(replaced));
  assert.deepEqual(leftBehind(rows(), [], null), left("compose does not say whether tool.http, whose network namespace it joined, is what this run starts"));
  // What another service is made of now changes nothing here.
  assert.deepEqual(leftBehind(rows(), [], new Map([...SAME, ["router", "another"], ["tool", "another"]])), []);
});

/** The file's services, where each of `after` is started after the ones it names. */
const inOrder = (after) => Object.entries(after).map(([service, names]) => ({ service, after: names }));
/** Compose's hash of each of `services`, as `container` was made with it. */
const made = (...services) => new Map(services.map((service) => [service, `made-${service}`]));
const at = (second, more = {}) => ({ state: { StartedAt: `2026-12-27T12:00:0${second}Z`, ...more } });

test("a container is left behind unless each its service is started after runs, was started before it, and is what this run starts (ADR-0075 §23)", () => {
  const services = inOrder({ router: ["rosary", "tool.http"], rosary: [], "tool.http": [] });
  const same = made("rosary", "tool.http");
  const looked = ({ router = {}, rosary = [container("rosary", at(0))], tool = {}, hashes = same } = {}) =>
    leftBehind([container("router", { ...at(1), ...router }), ...rosary, container("tool.http", { ...at(0), ...tool })], services, hashes);
  const left = (why) => [{ id: "c-router", service: "router", why: `${why} (ADR-0075 §23)` }];
  const rosary = "rosary, whose address it looks up once, as it starts,";
  assert.deepEqual(looked(), []);
  assert.deepEqual(looked({ rosary: [container("rosary", at(2))] }), left(`${rosary} was started after it`));
  assert.deepEqual(looked({ rosary: [container("rosary", at(0, ended(0)))] }), left(`${rosary} has ended`));
  assert.deepEqual(looked({ rosary: [] }), left(`${rosary} has no container`));
  assert.deepEqual(looked({ hashes: new Map([...same, ["rosary", "another"]]) }), left(`${rosary} is not what this run starts, and is replaced`));
  assert.deepEqual(looked({ hashes: null }), left(`compose does not say whether ${rosary} is what this run starts`));
  assert.deepEqual(looked({ rosary: [container("rosary", { state: { StartedAt: undefined } })] }), left(`the engine does not say whether ${rosary} was started after it`));
  // Each of them is looked at, and one reason is enough.
  assert.deepEqual(looked({ tool: at(2) }), left("tool.http, whose address it looks up once, as it starts, was started after it"));
  assert.deepEqual(looked({ rosary: [], tool: at(2) }), left(`${rosary} has no container`));
  // Of two containers of one service, either may answer to its name.
  assert.deepEqual(looked({ rosary: [container("rosary", at(0)), container("rosary", { Id: "c-rosary-2", ...at(2) })] }), left(`${rosary} was started after it`));
  // One that has ended is made anew all the same, and what it is made of itself is compose's to see.
  assert.deepEqual(looked({ router: at(1, ended(0)), rosary: [] }), []);
  assert.deepEqual(looked({ hashes: new Map([...same, ["router", "another"]]) }), []);
});

test("a container an operator made with `compose run`, or added to the cluster's project, is no container of a service another is started after, nor is one left behind (ADR-0075 §23)", () => {
  const services = inOrder({ router: ["rosary"], rosary: [] });
  const rosary = container("rosary", at(0));
  for (const labels of [ONE_OFF, ADDED]) {
    const theirs = container("rosary", { Id: "c-theirs", labels, ...at(2) });
    const router = container("router", at(1));
    assert.deepEqual(leftBehind([router, theirs, rosary], services, made("rosary")), []);
    assert.deepEqual(leftBehind([router, theirs], services, made("rosary")).map(({ why }) => why), ["rosary, whose address it looks up once, as it starts, has no container (ADR-0075 §23)"]);
    assert.deepEqual(leftBehind([container("router", { labels, ...at(1) })], services, made("rosary")), []);
  }
});

test("what is started after a container that is made anew is made anew after it, however many are between, each named after its reason (ADR-0075 §23)", () => {
  const services = inOrder({ router: ["api"], api: ["db"], db: [], web: [] });
  const rows = [container("router", at(3)), container("api", at(2)), container("db", at(1)), container("web", at(1))];
  const router = { id: "c-router", service: "router", why: "api, whose address it looks up once, as it starts, is stopped, and made anew (ADR-0075 §23)" };
  const same = made("router", "api", "db", "web");
  assert.deepEqual(leftBehind(rows, services, same), []);
  assert.deepEqual(leftBehind(rows, services, new Map([...same, ["db", "another"]])), [
    { id: "c-api", service: "api", why: "db, whose address it looks up once, as it starts, is not what this run starts, and is replaced (ADR-0075 §23)" }, router,
  ]);
  // One that is stopped for another reason is a reason too, and is not named itself.
  assert.deepEqual(leftBehind(rows, services, same, ["c-api"]), [router]);
  assert.deepEqual(leftBehind(rows, services, same, ["c-api", "c-router"]), []);
});

test("a container an operator made with `compose run`, or added to the cluster's project, is theirs to stop, whatever becomes of the network namespace it joined", () => {
  for (const labels of [ONE_OFF, ADDED]) {
    const theirs = { Id: "c-theirs", labels };
    assert.deepEqual(leftBehind([container("tool", { ...theirs, joins: "c-gone" }), container("tool", { ...theirs, joins: "c-tool.http" }), container("tool.http")], [], null), []);
  }
});

test("the containers of the file's services that do not run have ended, each named with how, and first one that joined another's network namespace", () => {
  const rows = [
    container("router"),
    container("tool.http", { state: ended(0) }),
    container("tool", { joins: "c-tool.http", state: ended(137, { OOMKilled: true }) }),
    container("web", { state: ended(143) }),
    container("never", { state: { Status: "created", Running: false, ExitCode: 128, Error: "Ports are not available:\n\u001b[31mexposing port" } }),
    // An operator's own `compose run`, and a service the file does not name.
    container("tool", { Id: "c-tool-run-1", labels: ONE_OFF, state: ended(1) }),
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
 * containers, each started after the ones `after` names, where `networks` go.
 */
async function cleared(containers, { exec = (e) => e.exec, hashes, after = {}, networks = [] } = {}) {
  const e = engine({ containers, hashes });
  const said = [];
  const services = containers.map((row) => row.Config.Labels["com.docker.compose.service"]).map((service) => ({ service, after: after[service] ?? [] }));
  const compose = (args) => e.exec("docker", ["compose", ...args]);
  const kept = await clearLastRun(containers, services, networks, { exec: exec(e), compose, engine: "docker", project: "shop", log: (line) => said.push(line) });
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
  // Each of them is, and the engine is asked once.
  const { kept, asked, left } = await cleared([container("tool", { joins: "c-gone" }), container("web", { joins: "c-gone" })]);
  assert.deepEqual([kept, asked[1], left], [[], "docker stop c-tool c-web", []]);
});

test("before compose replaces a container, each that runs in its network namespace is removed, which podman asks for; the one replaced is left to compose (ADR-0091 §3)", async () => {
  const relay = container("tool.http");
  const tool = container("tool", { joins: "c-tool.http", state: { StartedAt: "2026-12-27T12:00:01Z" } });
  const replaced = { "tool.http": "another", tool: "made-tool" };
  assert.deepEqual(await cleared([relay, tool], { hashes: replaced }), {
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
    const unsaid = await cleared([relay, tool], { hashes });
    assert.deepEqual([unsaid.kept, unsaid.said[0], unsaid.left], [
      [], "cloister cluster up: stopping tool: compose does not say whether tool.http, whose network namespace it joined, is what this run starts (ADR-0091 §3)", ["c-tool.http"],
    ]);
  }
});

test("a gateway is stopped and removed before compose makes one it dials anew, or finds none to keep; where each is as it was, all are left (ADR-0075 §23)", async () => {
  const [gateway, rosary] = [container("router", at(1)), container("rosary", at(0))];
  const after = { router: ["rosary"] };
  assert.deepEqual(await cleared([gateway, rosary], { after }), { kept: [], asked: [HASHES], said: [], left: ["c-router", "c-rosary"] });
  assert.deepEqual(await cleared([gateway, rosary], { after, hashes: { router: "made-router", rosary: "another" } }), {
    kept: [],
    asked: [HASHES, "docker stop c-router", LISTED, "docker container inspect c-router c-rosary", "docker rm --volumes c-router"],
    said: [
      "cloister cluster up: stopping router: rosary, whose address it looks up once, as it starts, is not what this run starts, and is replaced (ADR-0075 §23)",
      REMOVING, "  router: exit 137",
    ],
    left: ["c-rosary"],
  });
  assert.deepEqual(await cleared([gateway, container("rosary", at(0, ended(0)))], { after }), {
    kept: [],
    asked: [HASHES, "docker stop c-router", LISTED, "docker container inspect c-router c-rosary", "docker rm --volumes c-router", "docker rm --volumes c-rosary"],
    said: ["cloister cluster up: stopping router: rosary, whose address it looks up once, as it starts, has ended (ADR-0075 §23)", REMOVING, "  router: exit 137", "  rosary: exit 0"],
    left: [],
  });
});

test("what is started after one on a network that goes is stopped with it, though it is on none that does (ADR-0071, ADR-0075 §23)", async () => {
  const [gone, stays] = ["shop_between.web.rosary", "shop_between.router.rosary"];
  const rows = [container("router", { networks: [stays], ...at(1) }), container("rosary", { networks: [stays, gone], ...at(0) }), container("idle", { networks: ["shop_alone.idle"] })];
  const { kept, asked, said, left } = await cleared(rows, { after: { router: ["rosary"] }, networks: [gone] });
  assert.deepEqual([kept, asked[1], left], [[], "docker stop c-rosary c-router", ["c-idle"]]);
  assert.deepEqual(said.slice(0, 2), [
    "cloister cluster up: stopping what runs on a network cluster.compose.yaml no longer names (ADR-0071): rosary",
    "cloister cluster up: stopping router: rosary, whose address it looks up once, as it starts, is stopped, and made anew (ADR-0075 §23)",
  ]);
});

test("what runs on a network that goes is stopped and removed, for compose to make it anew on the networks the file names; what an operator added is not (ADR-0071)", async () => {
  const [gone, stays] = ["shop_between.router.tool", "shop_between.router.web"];
  // docker gives no network for one that joined another's network namespace,
  // and podman the other's.
  for (const NetworkSettings of [{ Networks: {} }, { Networks: { [gone]: {} } }]) {
    const rows = [
      container("router", { networks: [stays, gone] }),
      container("tool.http", { networks: [gone] }),
      container("tool", { joins: "c-tool.http", state: { StartedAt: "2026-12-27T12:00:01Z" }, NetworkSettings }),
      container("batch", { networks: [gone], state: ended(0) }),
      // On a network of its operator's too, which compose did not make.
      container("web", { networks: [stays, "proxy"] }),
      container("debug", { labels: ADDED, joins: "c-tool.http", NetworkSettings }),
    ];
    // The relay's networks are others now, so compose is about to replace it.
    const hashes = { "tool.http": "another" };
    assert.deepEqual(await cleared(rows, { hashes, networks: [gone] }), {
      kept: ["tool.http's container could not be removed (Error response from daemon: cannot remove container c-tool.http)"],
      asked: [
        HASHES, "docker stop c-router c-tool.http c-tool", LISTED, `docker container inspect ${rows.map((row) => row.Id).join(" ")}`,
        "docker rm --volumes c-tool", "docker rm --volumes c-router", "docker rm --volumes c-tool.http",
      ],
      said: ["cloister cluster up: stopping what runs on a network cluster.compose.yaml no longer names (ADR-0071): router, tool.http, tool", REMOVING, "  tool: exit 137", "  router: exit 137", "  tool.http: exit 137"],
      left: ["c-tool.http", "c-batch", "c-web", "c-debug"],
    });
    const cloisters = await cleared(rows.slice(0, -1), { hashes, networks: [gone] });
    assert.deepEqual([cloisters.kept, cloisters.left], [[], ["c-web"]]);
  }
  // Nothing of the cluster's is on it.
  assert.deepEqual(await cleared([container("web", { networks: [stays] })], { networks: [gone] }), { kept: [], asked: [], said: [], left: ["c-web"] });
});

/** What `removeStrays` asks an engine with `containers`, says and leaves, for a file that names `services`. */
async function withoutStrays(containers, services, { exec = (e) => e.exec, command = "up" } = {}) {
  const e = engine({ containers });
  const said = [];
  const { rows, failures } = await removeStrays(containers, services, { exec: exec(e), engine: "docker", project: "shop", command, log: (line) => said.push(line) });
  assert.deepEqual(rows.map((row) => row.Id), e.left(), "what it says is left is");
  return { failures, asked: e.calls, said, left: e.left() };
}
/** How the engine is asked for `containers` again, once some of them have been stopped. */
const again = (containers) => [LISTED, `docker container inspect ${containers.map((row) => row.Id).join(" ")}`];
const noLongerNamed = (command) => `cloister cluster ${command}: removing each container of a service cluster.compose.yaml no longer names, and what it wrote outside a declared state (ADR-0071):`;
const madeByAnother = (command) => `cloister cluster ${command}: removing each container another compose than Docker Compose made, and what it wrote outside a declared state (ADR-0009):`;

test("each container of a service the file no longer names is removed, those that run once one command has stopped them all; what the file names, and what an operator added, is left (ADR-0071)", async () => {
  const containers = [
    container("router"),
    container("tool.http", { state: ended(0), said: ["nobody asks for this\n", ""] }),
    container("idle", { said: ["nobody asks for this\n", ""] }),
    container("batch", { state: ended(1), said: ["", "panic: \u001b[31mno such file\n"] }),
    container("web"),
    container("debug", { labels: ADDED }),
    container("batch", { Id: "c-batch-run-1", labels: ONE_OFF }),
  ];
  assert.deepEqual(await withoutStrays(containers, ["router"]), {
    failures: [],
    asked: [
      "docker logs --tail 10 c-batch", "docker stop c-idle c-web", ...again(containers),
      "docker rm --volumes c-tool.http", "docker rm --volumes c-idle", "docker rm --volumes c-batch", "docker rm --volumes c-web",
    ],
    said: [noLongerNamed("up"), "  tool.http: exit 0", "  idle: running", "  batch: exit 1", "    | panic: \\u001b[31mno such file", "  web: running"],
    left: ["c-router", "c-debug", "c-batch-run-1"],
  });
  assert.equal((await withoutStrays(containers, ["router"], { command: "down" })).said[0], noLongerNamed("down"));
  assert.deepEqual(await withoutStrays(containers, ["router", "tool.http", "idle", "batch", "web"]), { failures: [], asked: [], said: [], left: containers.map((row) => row.Id) });
});

test("one that joined the network namespace of a container the file no longer names is removed before it, though the file still names it, and compose makes it anew (ADR-0071)", async () => {
  // tool's port needs no relay now: tool.http held its namespace, and
  // tool.admin was the relay of a second port.
  const rows = [container("tool.http"), container("router"), container("tool", { joins: "c-tool.http", state: ended(143) }), container("tool.admin", { joins: "c-tool.http" })];
  assert.deepEqual(await withoutStrays(rows, ["router", "tool"]), {
    failures: [],
    asked: ["docker stop c-tool.admin c-tool.http", ...again(rows), "docker rm --volumes c-tool", "docker rm --volumes c-tool.admin", "docker rm --volumes c-tool.http"],
    said: [noLongerNamed("up"), "  tool: exit 143, in the network namespace of tool.http", "  tool.admin: running", "  tool.http: running"],
    left: ["c-router"],
  });
});

test("what the engine does not stop or remove of them is said, and the rest goes all the same (ADR-0071)", async () => {
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };
  const [idle, batch] = [container("idle", { unstoppable: true }), container("batch")];
  assert.deepEqual(await withoutStrays([idle, batch], []), {
    failures: ["idle could not be stopped (Error response from daemon: cannot stop container: c-idle)"],
    asked: ["docker stop c-idle c-batch", ...again([idle, batch]), "docker rm --volumes c-batch"],
    said: [noLongerNamed("up"), "  idle: running", "  batch: running"],
    left: ["c-idle"],
  });
  // One the engine does not say has ended is not removed.
  const unsaid = await withoutStrays([container("idle"), container("batch", { state: ended(0) })], [], { exec: (e) => (bin, args) => (args[0] === "ps" ? no : e.exec(bin, args)) });
  assert.deepEqual([unsaid.failures, unsaid.left], [["the engine does not say which containers shop has (Error: no)"], ["c-idle"]]);
  const kept = await withoutStrays([container("idle", { state: ended(0) }), container("batch", { state: ended(0) })], [], { exec: (e) => (bin, args) => (args.at(-1) === "c-idle" ? no : e.exec(bin, args)) });
  assert.deepEqual([kept.failures, kept.left], [["idle's container could not be removed (Error: no)"], ["c-idle"]]);
  // podman removes no container whose network namespace another has joined, and that one is the operator's.
  const held = await withoutStrays([container("tool.http"), container("debug", { labels: ADDED, joins: "c-tool.http" }), container("batch")], []);
  assert.deepEqual([held.failures, held.left], [["tool.http's container could not be removed (Error response from daemon: cannot remove container c-tool.http)"], ["c-tool.http", "c-debug"]]);
});

test("the state a removed bundle declared stays, and is said to be where it is, since no file names it now (ADR-0071)", async () => {
  const mounted = async (Mounts, services = [], more = {}) => (await withoutStrays([container("idle", { state: ended(0), Mounts, ...more }), container("tool.http", { state: ended(0) })], services)).said[1];
  const volume = { Type: "volume", Name: "shop_idle-data", Source: "/var/lib/docker/volumes/shop_idle-data/_data", Destination: "/data" };
  assert.equal(await mounted([{ Type: "bind", Source: "/work", Destination: "/work" }, volume]), "  idle: exit 0; its state stays, in the volume shop_idle-data");
  // CLOISTER_DO_BIND puts it in a directory of the host's.
  assert.equal(await mounted([{ Type: "bind", Source: "/srv/state/idle-data", Destination: "/data" }]), "  idle: exit 0; its state stays, in /srv/state/idle-data");
  // An image's own volume there is anonymous, and goes with the container.
  assert.equal(await mounted([{ ...volume, Name: "f".repeat(64) }]), "  idle: exit 0");
  assert.equal(await mounted([{ ...volume, Destination: "/cache" }]), "  idle: exit 0");
  // The file still names the state of one compose makes anew.
  assert.equal(await mounted([volume], ["idle"], { joins: "c-tool.http" }), "  idle: exit 0, in the network namespace of tool.http");
});

test("each container another compose made of the file goes, though the file names its service, since Docker Compose does not take it for its own; its state stays (ADR-0009)", async () => {
  const state = { Type: "volume", Name: "shop_web-data", Source: "/var/lib/containers/storage/volumes/shop_web-data/_data", Destination: "/data" };
  const containers = [
    container("router"),
    container("web", { labels: ANOTHERS, Mounts: [state] }),
    container("tool.http", { labels: ANOTHERS }),
    container("tool", { labels: ANOTHERS, joins: "c-tool.http", state: ended(1), said: ["", "no such file\n"] }),
    container("idle"),
    container("debug", { labels: { ...ADDED, ...ANOTHERS } }),
  ];
  assert.deepEqual(await withoutStrays(containers, ["router", "web", "tool", "tool.http"]), {
    failures: [],
    asked: [
      "docker logs --tail 10 c-tool", "docker stop c-web c-tool.http c-idle", ...again(containers),
      "docker rm --volumes c-tool", "docker rm --volumes c-web", "docker rm --volumes c-tool.http", "docker rm --volumes c-idle",
    ],
    said: [
      noLongerNamed("up"), "  idle: running",
      madeByAnother("up"), "  tool: exit 1", "    | no such file", "  web: running; its state stays, in the volume shop_web-data", "  tool.http: running",
    ],
    left: ["c-router", "c-debug"],
  });
});

/** What `strayNetworks` finds of `networks`, of which another compose made `others`, for a file that names `named` and a project of `containers`, what it says, and what `removeNetworks` then asks and says. */
async function networksOf({ networks, others = [], named = [], containers = [], exec = (e) => e.exec, command = "up" }) {
  const e = engine({ networks, others, containers });
  const said = [];
  const asked = { exec: exec(e), engine: "docker", project: "shop", command, log: (line) => said.push(line) };
  const going = await strayNetworks(containers, named, asked);
  await removeNetworks(going, asked);
  return { going: going.map(({ network }) => network), asked: e.calls, said };
}
/** How the engine is asked for the project's networks, and for those Docker Compose made. */
const NETWORKS = ["com.docker.compose.project=shop", "com.docker.compose.network"].map((label) => `docker network ls --filter label=${label} --format {{.Name}}`);

test("each network compose made for the project that the file no longer names goes, but one an operator's container is on; one the engine keeps is said (ADR-0071)", async () => {
  const networks = ["shop_alone.idle", "shop_between.router.tool", "shop_between.router.idle", "shop_debug"];
  // One that has ended is on its networks still: docker would remove them, and not start it again.
  const theirs = [container("debug", { labels: ADDED, networks: ["shop_debug"], state: ended(0) }), container("tool", { Id: "c-tool-run-1", labels: ONE_OFF, networks: ["shop_alone.idle"] })];
  assert.deepEqual(await networksOf({ networks, named: ["shop_between.router.tool"], containers: theirs }), {
    going: ["shop_between.router.idle"],
    asked: [...NETWORKS, "docker network rm shop_between.router.idle"],
    said: ["cloister cluster up: removed network shop_between.router.idle, which cluster.compose.yaml no longer names"],
  });
  assert.deepEqual(await networksOf({ networks: networks.slice(0, 3), named: ["shop_between.router.tool"], containers: [container("idle", { networks: ["shop_between.router.idle"] })], command: "down" }), {
    going: ["shop_alone.idle", "shop_between.router.idle"],
    asked: [...NETWORKS, "docker network rm shop_alone.idle", "docker network rm shop_between.router.idle"],
    said: [
      "cloister cluster down: removed network shop_alone.idle, which cluster.compose.yaml no longer names",
      "cloister cluster down: kept network shop_between.router.idle, which cluster.compose.yaml no longer names (Error response from daemon: network shop_between.router.idle has active endpoints)",
    ],
  });
  assert.deepEqual(await networksOf({ networks: ["shop_between.router.tool"], named: ["shop_between.router.tool"] }), { going: [], asked: NETWORKS, said: [] });
});

test("each network another compose made goes, though the file names it, since Docker Compose starts nothing on it; but one an operator's container is on (ADR-0009)", async () => {
  const others = ["shop_alone.web", "shop_alone.idle", "shop_debug"];
  assert.deepEqual(await networksOf({ networks: ["shop_between.router.tool", ...others], others, named: ["shop_between.router.tool", "shop_alone.web", "shop_debug"], containers: [container("debug", { labels: ADDED, networks: ["shop_debug"] })] }), {
    going: ["shop_alone.idle", "shop_alone.web"],
    asked: [...NETWORKS, "docker network rm shop_alone.idle", "docker network rm shop_alone.web"],
    said: [
      "cloister cluster up: removed network shop_alone.idle, which cluster.compose.yaml no longer names",
      "cloister cluster up: removed network shop_alone.web, which another compose than Docker Compose made",
    ],
  });
});

test("an engine that does not say which networks a project has, or which Docker Compose made, is said, in its own words, and none goes", async () => {
  const no = { status: 125, stdout: "shop_alone.idle\n", stderr: "Error: unknown flag: --filter\n" };
  for (const [refused, asked] of [["label=com.docker.compose.project=shop", []], ["label=com.docker.compose.network", NETWORKS.slice(0, 1)]]) {
    assert.deepEqual(await networksOf({ networks: ["shop_alone.idle"], exec: (e) => (bin, args) => (args.includes(refused) ? no : e.exec(bin, args)) }), {
      going: [],
      asked,
      said: ["cloister cluster up: the engine does not say which networks shop has (Error: unknown flag: --filter)"],
    });
  }
});

test("what cannot be stopped, described again or removed is why nothing may start, and nothing after it is touched", async () => {
  const behind = container("tool", { joins: "c-gone" });
  const over = container("web", { state: ended(0) });
  const failing = (verb, answer) => (e) => (bin, args) => (args[0] === verb ? answer : e.exec(bin, args));
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };

  const unstopped = await cleared([behind, over], { exec: failing("stop", no) });
  assert.deepEqual([unstopped.kept, unstopped.asked, unstopped.left], [["tool could not be stopped (Error: no)"], [HASHES, LISTED, "docker container inspect c-tool c-web"], ["c-tool", "c-web"]]);

  // Each that still runs is named, and one that does not has been stopped,
  // whatever became of the others.
  const network = "shop_between.router.tool";
  const running = await cleared([container("api", { networks: [network], unstoppable: true }), container("tool", { networks: [network] }), container("web", { networks: [network], unstoppable: true })], { networks: [network] });
  assert.deepEqual([running.kept, running.left], [
    ["api, web could not be stopped (Error response from daemon: cannot stop container: c-api Error response from daemon: cannot stop container: c-web)"],
    ["c-api", "c-tool", "c-web"],
  ]);

  const unlisted = await cleared([behind, over], { exec: failing("ps", no) });
  assert.deepEqual([unlisted.kept, unlisted.asked, unlisted.left], [["the engine does not say which containers shop has (Error: no)"], [HASHES, "docker stop c-tool"], ["c-tool", "c-web"]]);

  const unremoved = await cleared([container("api", { state: ended(0) }), over], { exec: failing("rm", no) });
  assert.deepEqual([unremoved.kept, unremoved.said, unremoved.left], [["api's container could not be removed (Error: no)"], [REMOVING, "  api: exit 0"], ["c-api", "c-web"]]);
});
