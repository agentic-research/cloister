// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The gateway's image keeps its Durable Object store in the state the gateway
// declares, at /data (ADR-0078 §4).
//
// Three files say so, and each is read here as its own parser reads it:
//
//   - config.capnp: the disk service a Worker keeps its Durable Objects in
//     (its `durableObjectStorage.localDisk`) is writable at exactly /data. Inv 20
//     holds every writable disk at or beneath /data; this holds the store
//     itself to /data, because /data/do is not a directory in the image.
//   - apko.yaml: /data is a directory the user the image runs as owns, so a
//     fresh volume mounted there is copied from it and is writable by that
//     user. /data/do is an empty file. Until ADR-0078 §4, compose mounted the
//     store at /data/do. A compose file written then, run with this image,
//     would mount the volume there and leave /data to the image, so the
//     gateway would start on an empty store and a new signing key (ADR-0018).
//     A runtime refuses to mount a directory onto a file, so that run fails
//     to start instead.
//   - the environment apko gives the image names the same path.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { STATE_PATH } from "../../cli/lib/cluster/state.mjs";
import { evalWorkerdConfig } from "../lib/workerd-config.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const apko = parse(readFileSync(join(REPO, "apko.yaml"), "utf8"));

/** config.capnp, evaluated beside a stub of the module it embeds, so no build is needed. */
function evaluatedConfig() {
  const dir = mkdtempSync(join(tmpdir(), "image-state-"));
  try {
    copyFileSync(join(REPO, "config.capnp"), join(dir, "config.capnp"));
    mkdirSync(join(dir, "dist", "cloister"), { recursive: true });
    writeFileSync(join(dir, "dist", "cloister", "index.js"), "export default {};\n");
    return evalWorkerdConfig(join(dir, "config.capnp"), REPO);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("workerd keeps the gateway's Durable Objects in a writable disk at exactly /data", () => {
  const config = evaluatedConfig();
  const services = config.services ?? [];
  const stores = services
    .filter((s) => typeof s.worker?.durableObjectStorage?.localDisk === "string")
    .map((s) => [s.name, s.worker.durableObjectStorage.localDisk]);
  assert.ok(stores.length > 0, "a Worker of config.capnp keeps its Durable Objects on a disk");
  for (const [worker, store] of stores) {
    const service = services.find((s) => s.name === store);
    assert.ok(service?.disk, `Worker "${worker}" keeps its Durable Objects in "${store}", which config.capnp declares as a disk service`);
    assert.equal(service.disk.path, STATE_PATH, `"${store}" is the declared state's root, where every placement mounts it`);
    assert.equal(service.disk.writable, true, `"${store}" is writable`);
  }
});

test("the image's /data is a directory the user it runs as owns and can write", () => {
  const runAs = apko.accounts["run-as"];
  const user = apko.accounts.users.find((u) => u.uid === runAs);
  assert.ok(user, `apko.yaml declares the user it runs as (uid ${runAs})`);
  const data = apko.paths.filter((p) => p.path === STATE_PATH);
  assert.equal(data.length, 1, `apko.yaml declares ${STATE_PATH} once`);
  assert.equal(data[0].type, "directory");
  assert.equal(data[0].uid, runAs, "a fresh volume takes its owner from the image's directory");
  assert.equal(data[0].gid, user.gid);
  assert.equal(data[0].permissions & 0o700, 0o700, "its owner can read, write and enter it");
});

test("the image's /data/do is an empty file, so a mount written before ADR-0078 §4 fails to start", () => {
  const retired = apko.paths.filter((p) => p.path === `${STATE_PATH}/do`);
  assert.equal(retired.length, 1, `apko.yaml declares ${STATE_PATH}/do once`);
  assert.equal(retired[0].type, "empty-file", "a directory there would take the old mount and leave /data to the image");
  // Nothing else in the image lies beneath /data: what a placement mounts
  // there replaces it.
  const beneath = apko.paths.filter((p) => p.path.startsWith(`${STATE_PATH}/`)).map((p) => p.path);
  assert.deepEqual(beneath, [`${STATE_PATH}/do`]);
});

test("the environment the image is given names the same path", () => {
  assert.equal(apko.environment.CLOISTER_DATA, STATE_PATH);
});
