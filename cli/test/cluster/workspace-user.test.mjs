// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who a bundle given the operator's workspace runs as under compose (ADR-0078
// §3), by what compose says of its file and the engine of itself. What
// `cluster up` does with it is in compose-up.test.mjs, and CI's compose-serves
// job starts mache and rosary so, on a real engine.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { chosenUser, containerUsers, workspaceServices, workspaceUser } from "../../lib/cluster/workspace-user.mjs";

const KERNEL = "6.18.0-1011-azure";
// The parts read of what each engine answered on GitHub's Ubuntu runner, 2026-12-27.
const DOCKER = { KernelVersion: KERNEL, SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"] };
const REMAPPED = { KernelVersion: KERNEL, SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=userns", "name=cgroupns"] };
const PODMAN = { host: { kernel: KERNEL, security: { rootless: true } } };
// The same podman's answer to docker's command.
const PODMAN_AS_DOCKER = { KernelVersion: KERNEL, SecurityOptions: ["name=apparmor", "name=seccomp,profile=default", "name=rootless"] };

test("an engine says what its containers' users are to this machine", () => {
  for (const [info, users] of [
    [DOCKER, "same"],
    [{ ...DOCKER, SecurityOptions: null }, "same"],
    [{ host: { kernel: KERNEL, security: { rootless: false } } }, "same"],
    [PODMAN, "rootless"],
    [PODMAN_AS_DOCKER, "rootless"],
    [REMAPPED, "remapped"],
    // A rootless engine is one whatever else it says.
    [{ ...REMAPPED, SecurityOptions: [...REMAPPED.SecurityOptions, "name=rootless"] }, "rootless"],
    // An option is read by its name, not by what its text holds.
    [{ ...DOCKER, SecurityOptions: ["name=seccomp,profile=userns", "name=not-rootless"] }, "same"],
    [{ ...DOCKER, KernelVersion: "6.12.54-linuxkit" }, "elsewhere"],
    [{ host: { kernel: "6.12.54", security: { rootless: true } } }, "elsewhere"],
    [{ KernelVersion: KERNEL }, null],
    [{ SecurityOptions: DOCKER.SecurityOptions }, null],
    [{ KernelVersion: "", SecurityOptions: [] }, null],
    [null, null],
  ]) assert.equal(containerUsers(info, KERNEL), users, JSON.stringify(info));
});

const mount = (type, source, target) => ({ type, source, target });

test("the services given the workspace are read with their user, and with whether each keeps state in a volume", () => {
  const services = {
    router: { volumes: [mount("volume", "store", "/data"), mount("bind", "/c/gateway", "/etc/cloister")] },
    mache: { user: "7:8", volumes: [mount("bind", "/w", "/work")] },
    keeper: { volumes: [mount("volume", "kept", "/data"), mount("bind", "/w", "/work")] },
    bound: { volumes: [mount("bind", "/state", "/data"), mount("bind", "/w", "/work")] },
    bare: {},
  };
  assert.deepEqual(workspaceServices(services), [
    { name: "mache", user: "7:8", source: "/w", keepsVolume: false },
    { name: "keeper", user: "", source: "/w", keepsVolume: true },
    { name: "bound", user: "", source: "/w", keepsVolume: false },
  ]);
  // As a compose file has a volume, a mount in short syntax is a text.
  assert.deepEqual(workspaceServices({ router: { volumes: ["store:/data", "./gateway:/etc/cloister:ro"] } }), []);
  assert.deepEqual(workspaceServices(undefined), []);
});

const TWO = [{ name: "mache", user: "", source: "/w", keepsVolume: false }, { name: "rosary", user: "", source: "/w", keepsVolume: false }];
const owned = (uid, gid) => () => ({ uid, gid, isDirectory: () => true });
const WAY = "Set CLOISTER_WORKSPACE_USER to the user to run as";

test("a bundle given the workspace runs as its owner, by the number the engine gives that user", () => {
  const user = (info, stat) => workspaceUser({ services: TWO, info, kernel: KERNEL, uid: 1001, stat });
  assert.deepEqual(user(DOCKER, owned(1001, 118)), { user: "1001:118", says: "workspace /w, given to mache, rosary as 1001:118, its owner" });
  assert.deepEqual(user(PODMAN, owned(1001, 118)), { user: "0:0", says: "workspace /w, given to mache, rosary as 0:0, who is you to a rootless engine" });
  // Its image's own, where the engine is another machine: no user is named.
  assert.deepEqual(user({ ...DOCKER, KernelVersion: "6.12.54-linuxkit" }, () => assert.fail("a directory of another machine is not looked for here")), {
    says: "workspace /w, given to mache, rosary as its image's own user: the engine runs on another kernel than this machine's, and its file sharing says who may write",
  });
  assert.equal(chosenUser(TWO.map((given) => ({ ...given, user: "5:6" }))), "workspace /w, given to mache, rosary as 5:6, as CLOISTER_WORKSPACE_USER says");
});

test("where no user can be chosen it is refused, with the way to choose one", () => {
  const refusal = (info, stat, services = TWO) => workspaceUser({ services, info, kernel: KERNEL, uid: 1001, stat });
  const given = "workspace /w, given to mache, rosary: ";
  assert.deepEqual(refusal(REMAPPED, owned(1001, 118)), {
    refusal: `${given}the engine remaps its containers' users (userns-remap), and none of them is its owner, 1001:118. ${WAY} (ADR-0078 §3)`,
  });
  assert.deepEqual(refusal(DOCKER, owned(0, 0)), { refusal: `${given}its owner is root. ${WAY}, "0:0" for root (ADR-0078 §3)` });
  assert.deepEqual(refusal(null, owned(1001, 118)), { refusal: `${given}the engine does not say what its containers' users are to this machine. ${WAY} (ADR-0078 §3)` });
  // What it keeps in a volume its owner may not write, one of the two.
  const keeper = [TWO[0], { ...TWO[1], keepsVolume: true }];
  assert.deepEqual(refusal(DOCKER, owned(1001, 118), keeper), {
    refusal: `${given}its owner, 1001:118, may not write the volume rosary keeps state in, which is the image's user's. ${WAY} (ADR-0078 §3)`,
  });
  // To a rootless engine its container's root may, who is whoever asks and no one else.
  assert.equal(refusal(PODMAN, owned(1001, 118), keeper).user, "0:0");
  for (const [uid, gid] of [[0, 0], [1002, 118]]) {
    assert.deepEqual(refusal(PODMAN, owned(uid, gid)), {
      refusal: `${given}the engine is rootless, so no user of a container is one of this machine's but you, and its owner is ${uid}:${gid}. ${WAY}, "0:0" for you (ADR-0078 §3)`,
    });
  }
  for (const info of [DOCKER, PODMAN]) {
    assert.deepEqual(refusal(info, () => { throw new Error("ENOENT: no such file or directory, stat '/w'"); }), { refusal: `${given}ENOENT: no such file or directory, stat '/w'` });
    assert.deepEqual(refusal(info, () => ({ uid: 1001, gid: 118, isDirectory: () => false })), { refusal: `${given}it is not a directory` });
  }
});
