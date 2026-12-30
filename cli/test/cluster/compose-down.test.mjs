// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0071: `cloister cluster down` takes down what its compose file no longer
// names as well, which compose leaves. Against a stand-in engine and compose;
// dev/compose-up-images.mjs takes a cluster down on a real one. What else
// `down` does is in cli-cluster.test.mjs.
//
// Run with: node --test cli/test/cluster/compose-down.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { composeDown } from "../../lib/cluster/compose-down.mjs";
import { ADDED, container, engine } from "../fixtures/container-engine.mjs";

const NETWORKS = "docker network ls --filter label=com.docker.compose.project=shop --format {{.Name}}";
const LISTED = "docker ps -a -q --filter label=com.docker.compose.project=shop";
const NAMES_ROUTER = "name: shop\nservices:\n  router:\n    image: router:1\nnetworks:\n  alone.router: {}\n";

/**
 * `down` of a cluster whose compose file is `text`, against an engine that has
 * `containers` and `networks` and a compose that exits `status`: what it was
 * asked and ran, in order, with what it said.
 */
async function down(t, { text = NAMES_ROUTER, containers = [], networks = [], status = 0, answer = (e) => e.exec }) {
  const root = mkdtempSync(join(tmpdir(), "cloister-compose-down-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "cluster.compose.yaml");
  writeFileSync(file, text);
  const e = engine({ containers, networks });
  const [happened, logs, errors] = [[], [], []];
  const exec = (bin, args) => {
    happened.push([bin, ...args].join(" "));
    return answer(e)(bin, args);
  };
  const spawn = (bin, args) => {
    happened.push([bin, ...args].join(" ").replace(file, "FILE"));
    return { on: (event, done) => { if (event === "close") queueMicrotask(() => done(status, null)); } };
  };
  const code = await composeDown({ root, file, compose: ["docker", "compose"], destroy: false }, { log: (line) => logs.push(line), errLog: (line) => errors.push(line), env: {}, spawn, exec });
  return { code, happened, logs, errors, left: e.left() };
}
const COMPOSE = "docker compose -p shop -f FILE down";

test("down removes what the file no longer names: each container before compose takes down the rest, and each network after (ADR-0071)", async (t) => {
  const { code, happened, logs, errors, left } = await down(t, {
    containers: [container("router", { networks: ["shop_alone.router"] }), container("idle", { networks: ["shop_alone.idle"] }), container("debug", { labels: ADDED, networks: ["shop_debug"] })],
    networks: ["shop_alone.router", "shop_alone.idle", "shop_debug"],
  });
  assert.deepEqual([code, errors], [0, []]);
  const asked = [LISTED, "docker container inspect c-router c-idle c-debug"];
  assert.deepEqual(happened, [...asked, "docker stop c-idle", ...asked, "docker rm --volumes c-idle", COMPOSE, NETWORKS, "docker network rm shop_alone.idle"]);
  // The stand-in's compose takes nothing down: what the file names is compose's.
  assert.deepEqual(left, ["c-router", "c-debug"]);
  assert.deepEqual([logs[0], logs[1], logs.at(-1)], [
    "cloister cluster down: removing each container of a service cluster.compose.yaml no longer names, and what it wrote outside a declared state (ADR-0071):",
    "  idle: running",
    "cloister cluster down: removed network shop_alone.idle, which cluster.compose.yaml no longer names",
  ]);
});

test("a container down cannot remove keeps compose from nothing, and down ends with 1, or with compose's own status when that failed too (ADR-0071)", async (t) => {
  for (const [status, code] of [[0, 1], [3, 3]]) {
    const r = await down(t, { containers: [container("idle", { unstoppable: true })], networks: ["shop_alone.old"], status });
    assert.deepEqual([r.code, r.errors, r.left], [code, ["cloister cluster down: idle could not be stopped (Error response from daemon: cannot stop container: c-idle)"], ["c-idle"]]);
    assert.deepEqual(r.happened.slice(-3), [COMPOSE, NETWORKS, "docker network rm shop_alone.old"]);
  }
});

test("where the engine does not say what the project has, down says so, has compose take down what the file names, and ends with 1 (ADR-0071)", async (t) => {
  const no = { status: 1, stdout: "", stderr: "Error: no\n" };
  const { code, happened, errors } = await down(t, { networks: ["shop_alone.idle"], answer: (e) => (bin, args) => (args[0] === "ps" ? no : e.exec(bin, args)) });
  assert.deepEqual([code, happened, errors], [1, [LISTED, COMPOSE], ["cloister cluster down: the engine does not say which containers shop has (Error: no)"]]);
});

test("down asks the engine nothing of a file whose project compose chooses, since it names none, or one compose changes", async (t) => {
  for (const text of ["services: {}\n", NAMES_ROUTER.replace("name: shop", () => "name: Shop")]) {
    const { code, happened } = await down(t, { text });
    assert.deepEqual([code, happened], [0, ["docker compose -f FILE down"]]);
  }
});
