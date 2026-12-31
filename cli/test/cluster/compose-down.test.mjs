// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0071: `cloister cluster down` takes down what its compose file no longer
// names as well, and what another compose made (ADR-0009), each of which compose
// leaves, and says what it left of the rest. Against a stand-in engine and
// compose;
// dev/compose-up-images.mjs takes a cluster down on a real one. What else
// `down` does is in cli-cluster.test.mjs.
//
// Run with: node --test cli/test/cluster/compose-down.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { NOT_READ_BY_DOWN, composeDown } from "../../lib/cluster/compose-down.mjs";
import { composeNames, composeProblem } from "../../lib/cluster/compose-up.mjs";
import { ADDED, ANOTHERS, container, engine } from "../fixtures/container-engine.mjs";

/** How the engine is asked for the project's networks, and for those Docker Compose made. */
const NETWORKS = ["com.docker.compose.project=shop", "com.docker.compose.network"].map((label) => `docker network ls --filter label=${label} --format {{.Name}}`);
const LISTED = "docker ps -a -q --filter label=com.docker.compose.project=shop";
const NAMES_ROUTER = "name: shop\nservices:\n  router:\n    image: router:1\nnetworks:\n  inside.router: {}\n";

/**
 * `down` of a cluster whose compose file is `text`, against an engine that has
 * `containers` and `networks` and a compose that exits `status`: what it was
 * asked and ran, in order, with what it said. A compose that ends 0 has taken
 * down what the file names, unless `finds` is false: it finds none of that.
 * `compose` is what it says it is, and another made the networks in `others`.
 * `version` is where it was asked that, and in what environment.
 */
async function down(t, { text = NAMES_ROUTER, containers = [], networks = [], others = [], status = 0, finds = true, compose, answer = (e) => e.exec }) {
  const root = mkdtempSync(join(tmpdir(), "cloister-compose-down-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  writeFileSync(file, text);
  const e = engine({ containers, networks, others, compose });
  const [happened, logs, errors] = [[], [], []];
  let version;
  const exec = (bin, args, { cwd, env } = {}) => {
    happened.push([bin, ...args].join(" "));
    if (args.at(-1) === "version") version = { there: cwd === root, env };
    return answer(e)(bin, args);
  };
  const spawn = (bin, args) => {
    happened.push([bin, ...args].join(" ").replace(file, "FILE"));
    if (status === 0 && finds) e.takeDown(composeNames(text).services);
    return { on: (event, done) => { if (event === "close") queueMicrotask(() => done(status, null)); } };
  };
  const code = await composeDown({ root, file, compose: ["docker", "compose"], destroy: false }, { log: (line) => logs.push(line), errLog: (line) => errors.push(line), env: {}, spawn, exec });
  return { code, happened, logs, errors, version, left: e.left() };
}
const COMPOSE = "docker compose -p shop -f FILE down";

test("down removes what the file no longer names: each container before compose takes down the rest, and each network after (ADR-0071)", async (t) => {
  const { code, happened, logs, errors, left } = await down(t, {
    containers: [container("router", { networks: ["shop_inside.router"] }), container("idle", { networks: ["shop_inside.idle"] }), container("debug", { labels: ADDED, networks: ["shop_debug"] })],
    networks: ["shop_inside.router", "shop_inside.idle", "shop_debug"],
  });
  assert.deepEqual([code, errors], [0, []]);
  const asked = [LISTED, "docker container inspect c-router c-idle c-debug"];
  assert.deepEqual(happened, [
    ...asked, "docker stop c-idle", ...asked, "docker rm --volumes c-idle", COMPOSE, ...NETWORKS, "docker network rm shop_inside.idle",
    LISTED, "docker container inspect c-debug",
  ]);
  assert.deepEqual(left, ["c-debug"]);
  assert.deepEqual([logs[0], logs[1], logs.at(-1)], [
    "cloister cluster down: removing each container of a service cluster.compose.yaml no longer names, and what it wrote outside a declared state (ADR-0071):",
    "  idle: running",
    "cloister cluster down: removed network shop_inside.idle, which cluster.compose.yaml no longer names",
  ]);
});

test("a cluster whose file runs nothing any more is taken down whole (ADR-0070 §2)", async (t) => {
  const { code, happened, errors, left } = await down(t, {
    text: "name: shop\n\nservices: {}\n",
    containers: [container("vm", { networks: ["shop_inside.vm"] })],
    networks: ["shop_inside.vm"],
  });
  assert.deepEqual([code, errors, left], [0, [], []]);
  for (const line of ["docker rm --volumes c-vm", COMPOSE, "docker network rm shop_inside.vm"]) assert.ok(happened.includes(line), happened.join("\n"));
});

test("a container down cannot remove keeps compose from nothing, and down ends with 1, or with compose's own status when that failed too (ADR-0071)", async (t) => {
  for (const [status, code] of [[0, 1], [3, 3]]) {
    const r = await down(t, { containers: [container("idle", { unstoppable: true })], networks: ["shop_inside.old"], status });
    assert.deepEqual([r.code, r.errors, r.left], [code, ["cloister cluster down: idle could not be stopped (Error response from daemon: cannot stop container: c-idle)"], ["c-idle"]]);
    const after = r.happened.slice(r.happened.indexOf(COMPOSE));
    assert.deepEqual(after.slice(0, 4), [COMPOSE, ...NETWORKS, "docker network rm shop_inside.old"]);
  }
});

test("what another compose made of the cluster goes, whichever down is given, its containers before compose is run and its networks after (ADR-0009)", async (t) => {
  const containers = [container("router", { labels: ANOTHERS, networks: ["shop_inside.router"] }), container("debug", { labels: { ...ADDED, ...ANOTHERS }, networks: ["shop_debug"] })];
  const networks = ["shop_inside.router", "shop_debug"];
  const asked = [LISTED, "docker container inspect c-router c-debug"];
  for (const compose of [undefined, "podman-compose version 1.6.0"]) {
    const { code, happened, errors, left } = await down(t, { containers, networks, others: networks, finds: false, compose });
    assert.deepEqual([code, errors, left], [0, [], ["c-debug"]]);
    assert.deepEqual(happened, [
      ...asked, "docker stop c-router", ...asked, "docker rm --volumes c-router", COMPOSE, ...NETWORKS, "docker network rm shop_inside.router",
      LISTED, "docker container inspect c-debug",
    ]);
  }
});

test("a compose that ends 0 and leaves what Docker Compose made of the cluster is not believed: down says what is left, and which compose it was given, and ends with 1 (ADR-0009)", async (t) => {
  const containers = [container("router"), container("db", { labels: ADDED }), container("web", { state: { Status: "exited", Running: false } })];
  const text = "name: shop\nservices:\n  web:\n    image: web:1\n  router:\n    image: router:1\n    environment:\n      KEY: ${SHOP_KEY:?the gateway's}\n  db:\n    image: db:1\n";
  const left = "cloister cluster down: compose ended 0, and left the containers Docker Compose made of web, router";
  const another = "podman version 5.7.0\npodman-compose version 1.6.0";
  const problem = composeProblem("docker compose", { status: 0, stdout: another, stderr: "" });
  assert.match(problem, /^`docker compose` says it is "podman version 5\.7\.0, podman-compose version 1\.6\.0"/);
  for (const [compose, errors] of [[undefined, [left]], [another, [left, `cloister cluster down: ${problem}`]]]) {
    const r = await down(t, { text, containers, finds: false, compose });
    assert.deepEqual([r.code, r.errors, r.left], [1, errors, ["c-router", "c-db", "c-web"]]);
    assert.equal(r.happened.at(-1), "docker compose version");
    assert.deepEqual(r.version, { there: true, env: { SHOP_KEY: NOT_READ_BY_DOWN } });
  }
  // One that could not be removed, and that Docker Compose did not make, is said once.
  const kept = await down(t, { text, containers: [container("web", { labels: ANOTHERS, unstoppable: true })], finds: false });
  assert.deepEqual([kept.code, kept.errors], [1, ["cloister cluster down: web could not be stopped (Error response from daemon: cannot stop container: c-web)"]]);
  // Nor is one believed where the engine does not say what is left.
  let listed = 0;
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };
  const unsaid = await down(t, { text, containers, answer: (e) => (bin, args) => (args[0] === "ps" && (listed += 1) === 2 ? no : e.exec(bin, args)) });
  assert.deepEqual([unsaid.code, unsaid.errors], [1, ["cloister cluster down: the engine does not say which containers shop has (Error: no)"]]);
});

test("where the engine does not say what the project has, down says so, has compose take down what the file names, and ends with 1 (ADR-0071)", async (t) => {
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };
  const { code, happened, errors } = await down(t, { networks: ["shop_inside.idle"], answer: (e) => (bin, args) => (args[0] === "ps" ? no : e.exec(bin, args)) });
  assert.deepEqual([code, happened, errors], [1, [LISTED, COMPOSE], ["cloister cluster down: the engine does not say which containers shop has (Error: no)"]]);
});

test("down asks the engine nothing of a file whose project compose chooses, since it names none, or one compose changes", async (t) => {
  for (const text of ["services: {}\n", NAMES_ROUTER.replace("name: shop", () => "name: Shop")]) {
    const { code, happened } = await down(t, { text });
    assert.deepEqual([code, happened], [0, ["docker compose -f FILE down"]]);
  }
});
