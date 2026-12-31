// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the kind smoke asks the cluster it makes which kinds are in no namespace
// (dev/cluster-kinds.mjs), with a stand-in for kubectl.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { OF_THE_CLUSTER } from "../../cli/lib/cluster/manifest-scope.mjs";
import { nodeProgram } from "../../cli/test/fixtures/stand-ins.mjs";
import { kindsOf, listedOtherwise } from "../cluster-kinds.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const SCRIPT = at("../cluster-kinds.mjs");
const SMOKE = at("../lowered-kind.sh");

/** A stand-in for kubectl that answers each path of `answers`, and says of any other that there is none. */
function kubectl(t, answers) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-kinds-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "kubectl.mjs"), `
    const [flag, context, ...asked] = process.argv.slice(2);
    const answer = ${JSON.stringify(answers)}[asked.at(-1)];
    if (flag !== "--context" || context !== "kind-x" || asked.slice(0, -1).join(" ") !== "get --raw" || answer === undefined) {
      console.error("Error from server (NotFound): " + process.argv.slice(2).join(" "));
      process.exit(1);
    }
    console.log(JSON.stringify(answer));
  `);
  return nodeProgram(join(dir, "kubectl"), join(dir, "kubectl.mjs"));
}

const resource = (kind, namespaced, name = `${kind.toLowerCase()}s`) => ({ name, singularName: "", namespaced, kind, verbs: ["get"] });
/** An API server's answers, with these kinds in each group's versions. */
const serving = (core, groups = {}) => ({
  "/api/v1": { kind: "APIResourceList", resources: core },
  "/apis": { kind: "APIGroupList", groups: Object.entries(groups).map(([name, versions]) => ({ name, versions: Object.keys(versions).map((version) => ({ groupVersion: `${name}/${version}`, version })) })) },
  ...Object.fromEntries(Object.entries(groups).flatMap(([name, versions]) => Object.entries(versions).map(([version, resources]) => [`/apis/${name}/${version}`, { resources }]))),
});

test("the kind smoke asks the cluster it has made", () => {
  assert.match(readFileSync(SMOKE, "utf8"), /^ {4}node "\$ROOT\/dev\/cluster-kinds\.mjs" "\$CONTEXT"$/m);
});

test("each kind is asked for in every version that the server has of its group, and a part of an object is no kind", (t) => {
  const answers = serving([resource("Node", false), resource("Pod", true), resource("Node", false, "nodes/status")], {
    apps: { v1: [resource("Deployment", true), { ...resource("Scale", true, "deployments/scale"), group: "autoscaling", version: "v1" }] },
    "storage.k8s.io": { v1: [resource("StorageClass", false)], v1beta1: [resource("CSIStorageCapacity", true)] },
  });
  assert.deepEqual(kindsOf("kind-x", kubectl(t, answers)), [
    { group: "", kind: "Node", namespaced: false }, { group: "", kind: "Pod", namespaced: true }, { group: "apps", kind: "Deployment", namespaced: true },
    { group: "storage.k8s.io", kind: "StorageClass", namespaced: false }, { group: "storage.k8s.io", kind: "CSIStorageCapacity", namespaced: true },
  ]);
  const { "/apis/apps/v1": _, ...lacking } = answers;
  assert.throws(() => kindsOf("kind-x", kubectl(t, lacking)), new Error("the API server of kind-x does not answer /apis/apps/v1: Error from server (NotFound): --context kind-x get --raw /apis/apps/v1"));
  assert.throws(() => kindsOf("kind-x", join(tmpdir(), "no-kubectl")), { code: "ENOENT" });
});

test("a kind that is listed and in a namespace is named, and one that is in none and not listed", () => {
  const listed = [{ group: "", kind: "Node" }, { group: "rbac.authorization.k8s.io", kind: "ClusterRole" }, { group: "gone.k8s.io", kind: "Gone" }];
  const kind = (group, name, namespaced) => ({ group, kind: name, namespaced });
  assert.deepEqual(listedOtherwise(listed, [kind("", "Node", false), kind("", "Pod", true), kind("rbac.authorization.k8s.io", "ClusterRole", false)]), []);
  assert.deepEqual(listedOtherwise(listed, [
    kind("", "Node", true), kind("", "Namespace", false), kind("rbac.authorization.k8s.io", "ClusterRole", true), kind("rbac.authorization.k8s.io", "ClusterRole", true),
    // A kind is one group's: another's of the same name is another kind.
    kind("example.com", "ClusterRole", false), kind("example.com", "Node", true),
  ]), [
    "Node is listed, and in a namespace", "Namespace is in no namespace, and not listed",
    "ClusterRole (rbac.authorization.k8s.io) is listed, and in a namespace", "ClusterRole (example.com) is in no namespace, and not listed",
  ]);
});

test("the script fails where a kind is listed otherwise than the server has it, and says how it is called", (t) => {
  const run = (answers, ...args) => {
    const path = kubectl(t, answers).replace(/\/kubectl$/, "");
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${path}:${process.env.PATH}` } });
    return { status, said: stdout.trimEnd(), lines: stderr.trimEnd() };
  };
  const [core, others] = [OF_THE_CLUSTER.filter(({ group }) => group === ""), OF_THE_CLUSTER.filter(({ group }) => group !== "")];
  const groups = Object.fromEntries([...Map.groupBy(others, ({ group }) => group)].map(([group, kinds]) => [group, { v1: kinds.map(({ kind }) => resource(kind, false)), v1beta1: [resource(kinds[0].kind, false)] }]));
  const wide = core.map(({ kind }) => resource(kind, false));
  const said = (count) => `${count} kinds here are in no namespace, and cli/lib/cluster/manifest-scope.mjs lists ${OF_THE_CLUSTER.length}`;
  assert.deepEqual(run(serving([...wide, resource("Pod", true)], groups), "kind-x"), { status: 0, said: said(OF_THE_CLUSTER.length), lines: "" });
  assert.deepEqual(run(serving(wide), "kind-x"), { status: 0, said: said(core.length), lines: "" });
  assert.deepEqual(run(serving([...wide, resource("Planet", false)], groups), "kind-x"), {
    status: 1, said: said(OF_THE_CLUSTER.length + 1), lines: "Planet is in no namespace, and not listed",
  });
  assert.deepEqual(run(serving(wide)), { status: 2, said: "", lines: "usage: node dev/cluster-kinds.mjs <context>" });
});
