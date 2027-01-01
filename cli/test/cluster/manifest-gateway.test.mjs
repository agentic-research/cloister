// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the gateway serves, where its bundle is placed on Kubernetes (ADR-0090 §4).
// `cluster k8s` writes the two files as a ConfigMap, and says in the copy of the
// gateway's manifest which they are, so that one apply of an edit of a route ends the
// pod and starts one that reads the new files. `cluster lower` writes the mount, and a
// manifest that exists is held to it: what says otherwise is refused, and what the
// refusal says to write is what it takes. dev/lowered-gateway.mjs has a real cluster do
// it.
//
// Run with:
//   node --test cli/test/cluster/manifest-gateway.test.mjs

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify as stringifyToml } from "smol-toml";

import { main } from "../../commands/cluster.mjs";
import { GATEWAY_ARGS } from "../../lib/cluster/gateway-host.mjs";
import { gatewayDrift, generateClusterArtifacts } from "../../lib/cluster/generate.mjs";
import { resolveClusterInputs } from "../../lib/cluster/resolve-inputs.mjs";
import { CLUSTER, ENV, SERVED, bundle, declared, gatewayBundle, lowered, parsed, to } from "../fixtures/kubernetes-cluster.mjs";
import { bundleIn, editToml, editYaml, headerOf, named, objectIn, objectsIn } from "../fixtures/parsed.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";

const DIGEST = "cloister.art/gateway-digest";
/** The file of what the gateway serves, and the copy of its manifest, where that is one file. */
const [CONFIG_MAP, COPY] = ["10-1-cloister-gateway.yaml", "10-2-edge.yaml"];
const workloadIn = (docs) => docs.find((o) => o.spec?.template !== undefined);
const podIn = (docs) => workloadIn(docs).spec.template.spec;
const containerIn = (docs) => named(podIn(docs).containers, "edge", "containers");
const mountIn = (docs) => named(containerIn(docs).volumeMounts, "cloister-gateway", "mounts");
const volumeIn = (docs) => named(podIn(docs).volumes, "cloister-gateway", "volumes");
const take = (rows, row) => rows.splice(rows.indexOf(row), 1);

test("cluster lower gives the gateway what it serves by a ConfigMap at /etc/cloister, beside its state, and another bundle neither", async () => {
  const { manifests } = await declared([gatewayBundle("edge"), bundle("api")], []);
  const docs = objectsIn(manifests.edge);
  assert.deepEqual(podIn(docs).volumes, [
    { name: "state", persistentVolumeClaim: { claimName: "cloister-do" } },
    { name: "cloister-gateway", configMap: { name: "cloister-gateway" } },
  ]);
  assert.deepEqual(containerIn(docs).volumeMounts, [{ name: "state", mountPath: "/data" }, { name: "cloister-gateway", mountPath: "/etc/cloister", readOnly: true }]);
  assert.match(headerOf(manifests.edge).join("\n"), /It reads what it serves at \/etc\/cloister, once, as it starts: ConfigMap "cloister-gateway",\nwhich `cloister cluster k8s` writes/);
  const { volumes, containers: [{ volumeMounts }] } = podIn(objectsIn(manifests.api));
  assert.deepEqual([volumes, volumeMounts], [undefined, undefined]);
  assert.doesNotMatch(manifests.api, /gateway/);
});

/** The gateway of these tests, a bundle beside it, and the routes that it serves. */
const ROUTES = [{ kind: "health", path: "/health" }];
const document = (bundles, routes = ROUTES, connections = []) => stringifyToml({
  metadata: { name: CLUSTER, version: "0.0.1" }, gateway: { metadata: { name: CLUSTER, version: "0.0.1" } }, bundles, routes, connections,
});

/**
 * A cluster directory of `toml` whose manifests `cluster lower` wrote: `run` runs a
 * command of it, and gives its exit code and what it printed, `edit` changes its
 * cluster.toml, and `k8s` writes what is applied and reads the files of a bundle's
 * directory, in the order they are applied in.
 */
async function directory(t, toml) {
  const dir = testDirectory(t, "gateway-manifest-");
  const path = join(dir, "cluster.toml");
  writeFileSync(path, toml);
  const run = async (...argv) => {
    const [out, err] = [[], []];
    const code = await main([...argv, "--dir", dir], { log: (line) => out.push(line), errLog: (line) => err.push(line), env: {} });
    return { code, out, err };
  };
  const k8s = async (name = "edge") => {
    const { code, err } = await run("k8s", "--env", ENV, "--out", join(dir, "k8s"));
    assert.equal(code, 0, err.join("\n"));
    return Object.fromEntries(readdirSync(join(dir, "k8s", name)).sort().map((file) => [file, readFileSync(join(dir, "k8s", name, file), "utf8")]));
  };
  const lower = await run("lower", "--env", ENV);
  assert.equal(lower.code, 0, lower.err.join("\n"));
  return { dir, run, k8s, edit: (change) => writeFileSync(path, editToml(readFileSync(path, "utf8"), change)) };
}

test("cluster k8s writes what cluster generate writes into gateway/, whole, before the manifest that has it, whatever gateway/ holds", async (t) => {
  const { dir, k8s } = await directory(t, document([gatewayBundle("edge")]));
  const files = await k8s();
  assert.deepEqual(Object.keys(files), ["00-namespace.yaml", CONFIG_MAP, COPY, "20-networkpolicy.yaml", "20-resourcequota.yaml"]);
  assert.ok(!existsSync(join(dir, "gateway")), "the files of gateway/ are neither read nor written");

  await generateClusterArtifacts({ root: dir, env: {}, warn: () => {} });
  const generated = Object.fromEntries(["config.capnp", "gateway.json"].map((file) => [file, readFileSync(join(dir, "gateway", file), "utf8")]));
  assert.deepEqual(objectsIn(files[CONFIG_MAP]), [{
    apiVersion: "v1", kind: "ConfigMap",
    metadata: {
      name: "cloister-gateway", namespace: "edge",
      labels: { "app.kubernetes.io/managed-by": "cloister", "cloister.art/cluster": CLUSTER, "cloister.art/env": ENV, "cloister.art/bundle": "edge" },
    },
    data: generated,
  }]);
  // Each line of a file is a line there, so an edit of a route is read in a diff.
  // lint-allow-rawparse: what is asked is how the text is laid out, which a parser drops
  const lines = files[CONFIG_MAP].split("\n");
  for (const text of Object.values(generated)) for (const line of text.split("\n")) assert.ok(lines.includes(line === "" ? "" : `    ${line}`), line);

  writeFileSync(join(dir, "gateway", "gateway.json"), "{}\n");
  assert.deepEqual(await k8s(), files, "nor is a file there that cluster.toml does not render now");
});

test("the tools that the lock gives the gateway are in what it writes", async (t) => {
  const edge = gatewayBundle("edge", { args: [...GATEWAY_ARGS], env: [{ name: "TOOLS", connection: "tools" }] });
  const serving = [...ROUTES, { kind: "mcp", path: "/mcp", mcp: { backends: [] } }];
  const { dir, k8s, edit } = await directory(t, document([edge, bundle("tools")], serving, [to("edge", "tools")]));
  edit((doc) => { doc.inputs = { tools: { ref: `github://acme/tools/server.json@${"1".repeat(40)}`, version: "1.0.0", serviceBinding: "TOOLS", tenancy: { host: "tools" } } }; });
  const serverJson = {
    name: "io.github.acme/tools", version: "1.0.0", remotes: [{ type: "streamable-http" }],
    _meta: { "art.cloister/v1": { groups: [{ name: "tools", advertisedPrefix: "tools_", upstreamNames: ["tools_run"] }] } },
  };
  /** What the resolver asks: the input's server.json, and a registry for each bundle's image. */
  const web = async (asked) => new URL(asked).hostname === "raw.githubusercontent.com"
    ? Response.json(serverJson)
    : new Response(null, { headers: { "docker-content-digest": `sha256:${"e".repeat(64)}` } });
  await resolveClusterInputs({ root: dir, fetchImpl: web, log: () => {}, errLog: () => {} });
  const { data } = objectIn(objectsIn((await k8s())[CONFIG_MAP]), "ConfigMap", "cloister-gateway");
  const { backends } = JSON.parse(data["gateway.json"]).routes.find(({ kind }) => kind.mcp).kind.mcp;
  assert.deepEqual(backends.map(({ name }) => name), ["tools"]);
});

test("the copy of the gateway's manifest says by one digest what it serves, which an edit of a route changes, and no other bundle's does", async (t) => {
  const { dir, k8s, edit } = await directory(t, document([gatewayBundle("edge"), bundle("api")]));
  const own = readFileSync(join(dir, "edge.yaml"), "utf8");
  const digestIn = (files) => workloadIn(objectsIn(files[COPY])).spec.template.metadata.annotations[DIGEST];
  const first = await k8s();
  const digest = digestIn(first);
  const lines = [
    "      annotations:", "        # What the gateway serves, by `cloister cluster k8s` (ADR-0090 §4).", `        ${DIGEST}: "${digest}"`,
  ];
  // lint-allow-rawparse: that the rest of the text is its operator's, byte for byte, is no question of what it holds
  const at = own.split("\n").findIndex((line, i, all) => line === "    metadata:" && all[i - 1] === "  template:");
  assert.deepEqual(first[COPY].split("\n"), own.split("\n").toSpliced(at + 1, 0, ...lines), "its text is its operator's but for these lines");
  assert.equal(digest, (await gatewayDrift(dir)).served.digest, "compose records the same of the same files (ADR-0083 §4)");

  edit((doc) => { doc.routes.push({ kind: "wellKnownMcpRegistry", path: "/.well-known/mcp-registry" }); });
  const second = await k8s();
  assert.notEqual(digestIn(second), digest);
  assert.notEqual(second[CONFIG_MAP], first[CONFIG_MAP]);
  assert.equal(second[COPY], first[COPY].replace(digest, () => digestIn(second)));

  edit((doc) => { bundleIn(doc, "api").description = "Edited."; });
  assert.deepEqual(await k8s(), second);
  edit((doc) => { doc.routes.pop(); });
  assert.deepEqual(await k8s(), first, "and the first edit undone is what there was");
});

const RULE = "the gateway has what it serves at /etc/cloister, which this command writes from cluster.toml, and its pod is made anew once that has changed " +
  "(ADR-0090 §4). These say otherwise:";
const ANEW = "A manifest that `cloister cluster lower` wrote is written anew once it is removed.";

/**
 * What `cluster k8s` says of the gateway's manifest: the one `cluster lower` writes,
 * changed by `edit`, or `file`. It is each thing that it refuses, with what it says to
 * write, or the copy that is applied. `placement` is more of the bundle's placement row.
 */
async function said({ edit, file, placement = {} } = {}) {
  const { manifests } = await declared([gatewayBundle("edge")], []);
  const edge = gatewayBundle("edge");
  const cluster = await parsed([{ ...edge, placements: [{ ...edge.placements[0], ...placement }] }]);
  manifests.edge = file ?? (edit ? editYaml(manifests.edge, edit) : manifests.edge);
  try {
    const { files } = lowered({ cluster, manifests });
    return { text: manifests.edge, refused: [], write: [], copy: files.find(({ path }) => path === `edge/${COPY}`).content };
  } catch (error) {
    const [rule, ...lines] = error.message.split("\n");
    assert.equal(rule, RULE);
    assert.equal(lines.pop(), ANEW);
    const first = lines.findIndex((line) => !line.startsWith("  "));
    const where = '  bundle "edge" manifest edge.yaml: ';
    for (const line of lines.slice(0, first)) assert.ok(line.startsWith(where), line);
    return { text: manifests.edge, refused: lines.slice(0, first).map((line) => line.slice(where.length)), write: lines.slice(first) };
  }
}

/** The workload of a manifest as one of another `kind`, as its operator would write it. */
const as = (kind, fields = {}) => (docs) => {
  const own = workloadIn(docs);
  delete own.spec.strategy;
  Object.assign(own, { kind });
  Object.assign(own.spec, fields);
};
const pod = (docs) => {
  const own = workloadIn(docs);
  const { metadata, spec } = own.spec.template;
  Object.assign(own, { apiVersion: "v1", kind: "Pod", metadata: { ...own.metadata, ...metadata }, spec });
};
const sidecar = (docs) => podIn(docs).containers.push({ ...structuredClone(containerIn(docs)), name: "side", volumeMounts: [] });

const AT = 'Deployment "edge" container "edge" has';
const NOT_WHOLE = [`${AT} volume "cloister-gateway" at /etc/cloister, which is not the whole of ConfigMap "cloister-gateway"`];
const MOUNT = [
  'In the pod of Deployment "edge" write:', "  volumes:", "    - name: cloister-gateway", "      configMap:", "        name: cloister-gateway",
  'In its container "edge":', "  volumeMounts:", "    - name: cloister-gateway", "      mountPath: /etc/cloister", "      readOnly: true",
];
const RENEWED = ["Have a Deployment run the gateway, or a StatefulSet."];
const ofSet = (lines) => lines.map((line) => line.replace("Deployment", "StatefulSet"));
const KEEPS = (workload) => [`${workload} "edge" goes on with the pod that it has once its template has changed`];
/** Each way in which a manifest gives the gateway something else to serve, or keeps its pod, what is said of it, and what it says to write. */
const OTHERWISE = {
  "nothing is there": [{ edit: (docs) => { take(containerIn(docs).volumeMounts, mountIn(docs)); } }, [`${AT} nothing at /etc/cloister`], MOUNT],
  "a volume that holds nothing": [{ edit: (docs) => { const volume = volumeIn(docs); delete volume.configMap; volume.emptyDir = {}; } }, NOT_WHOLE, MOUNT],
  "a volume that the pod does not have": [{ edit: (docs) => { take(podIn(docs).volumes, volumeIn(docs)); } }, NOT_WHOLE, MOUNT],
  "another ConfigMap": [{ edit: (docs) => { volumeIn(docs).configMap.name = "mine"; } }, NOT_WHOLE, MOUNT],
  // A set's pod is given the set's own claim before a volume of the same name.
  "a claim by the volume's name": [{ edit: as("StatefulSet", { serviceName: "edge", volumeClaimTemplates: [{ metadata: { name: "cloister-gateway" } }] }) }, ofSet(NOT_WHOLE), ofSet(MOUNT)],
  "one of the two files": [{ edit: (docs) => { volumeIn(docs).configMap.items = [{ key: "config.capnp", path: "config.capnp" }]; } }, NOT_WHOLE, MOUNT],
  "a directory of the volume": [{ edit: (docs) => { mountIn(docs).subPath = "gateway"; } }, NOT_WHOLE, MOUNT],
  "a directory that a variable names": [{ edit: (docs) => { mountIn(docs).subPathExpr = "$(WHICH)"; } }, NOT_WHOLE, MOUNT],
  "another file over one of them": [
    { edit: (docs) => { containerIn(docs).volumeMounts.push({ name: "state", mountPath: "/etc/cloister//gateway.json", subPath: "gateway.json" }); } },
    [`${AT} volume "state" at /etc/cloister/gateway.json, over what it is given there`], ['Take the mount at /etc/cloister/gateway.json out of Deployment "edge".'],
  ],
  "the ConfigMap itself": [
    { edit: (docs) => { docs.push({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "cloister-gateway", namespace: "edge" }, data: {} }); } },
    ['it holds ConfigMap "cloister-gateway" itself'], ['Take ConfigMap "cloister-gateway" out of the manifest: this command writes it.'],
  ],
  "the digest itself": [
    { edit: (docs) => { workloadIn(docs).spec.template.metadata.annotations = { [DIGEST]: SERVED.digest }; } },
    [`Deployment "edge" says annotation ${DIGEST} of its pods itself`], [`Take annotation ${DIGEST} out of the manifest: this command writes it.`],
  ],
  "a ReplicaSet": [{ edit: as("ReplicaSet") }, KEEPS("ReplicaSet"), RENEWED],
  "a pod by itself": [{ edit: pod }, KEEPS("Pod"), RENEWED],
  "a container beside it": [
    { edit: sidecar }, ['Deployment "edge" runs containers "edge", "side", and nothing says which is the bundle, so which is the gateway is not known'],
    [`For the gateway, say which in its placement for env "${ENV}": container = "<its name>".`],
  ],
  "no workload": [{ edit: (docs) => { take(docs, workloadIn(docs)); } }, ["its manifest has no workload that cloister reads, so which is the gateway is not known"], RENEWED],
};

test("a manifest that gives the gateway something else to serve, or would keep its pod, is refused, with what to write", async () => {
  for (const [what, [options, refused, write]] of Object.entries(OTHERWISE)) {
    const { text: _, ...told } = await said(options);
    assert.deepEqual(told, { refused, write }, what);
  }
  // Each thing is said at once.
  const both = await said({ edit: (docs) => { OTHERWISE["nothing is there"][0].edit(docs); OTHERWISE["the ConfigMap itself"][0].edit(docs); as("ReplicaSet")(docs); } });
  assert.deepEqual(both.refused, [...OTHERWISE["the ConfigMap itself"][1], 'ReplicaSet "edge" container "edge" has nothing at /etc/cloister', ...KEEPS("ReplicaSet")]);
});

test("what a refusal says to write gives the gateway what it serves, and is taken", async () => {
  /** What one does by what a refusal says: the volume and the mount in their places, what is to go gone, and a Deployment that runs the pod. */
  const following = (write) => (docs) => {
    if (write === RENEWED) {
      const own = workloadIn(docs);
      if (own === undefined) return docs.push({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "edge", namespace: "edge" }, ...DEPLOYED });
      Object.assign(own, { kind: "Deployment" });
      return Object.assign(own.spec, { strategy: { type: "Recreate" } });
    }
    if (write === MOUNT) {
      const [volumes, volumeMounts] = [write.slice(1, 5), write.slice(6)].map((lines) => objectsIn(lines.map((line) => line.slice(2)).join("\n"))[0]);
      const { containers } = podIn(docs);
      podIn(docs).volumes = [...podIn(docs).volumes.filter(({ name }) => name !== "cloister-gateway"), ...volumes.volumes];
      containers[0].volumeMounts = [...containers[0].volumeMounts.filter(({ name }) => name !== "cloister-gateway"), ...volumeMounts.volumeMounts];
      return undefined;
    }
    for (const object of docs.filter(({ kind }) => kind === "ConfigMap")) take(docs, object);
    delete workloadIn(docs).spec.template.metadata.annotations;
    containerIn(docs).volumeMounts = containerIn(docs).volumeMounts.filter(({ mountPath }) => !mountPath.startsWith("/etc/cloister/"));
    return undefined;
  };
  const { text: anew } = await said();
  const DEPLOYED = { spec: workloadIn(objectsIn(anew)).spec };
  for (const [what, [options, , write]] of Object.entries(OTHERWISE)) {
    if (["a pod by itself", "a container beside it", "a claim by the volume's name"].includes(what)) continue;
    const { refused, copy } = await said({ file: editYaml((await said(options)).text, following(write)) });
    assert.deepEqual(refused, [], what);
    const docs = objectsIn(copy);
    assert.equal(workloadIn(docs).spec.template.metadata.annotations[DIGEST], SERVED.digest, what);
    assert.deepEqual([volumeIn(docs).configMap, mountIn(docs).mountPath], [{ name: "cloister-gateway" }, "/etc/cloister"], what);
  }
  const beside = await said({ edit: sidecar, placement: { container: "edge" } });
  assert.deepEqual([beside.refused, workloadIn(objectsIn(beside.copy)).spec.template.metadata.annotations[DIGEST]], [[], SERVED.digest]);
});

test("the gateway is taken as its operator runs it: by another workload that renews its pods, by other names, with annotations of its own", async () => {
  const other = (docs) => { volumeIn(docs).name = "files"; mountIn(docs).name = "files"; };
  const ways = {
    "a StatefulSet": as("StatefulSet", { serviceName: "edge" }),
    "a DaemonSet": (docs) => { as("DaemonSet")(docs); delete workloadIn(docs).spec.replicas; },
    "another name for the volume": (docs) => { other(docs); },
    "a path that ends in a slash": (docs) => { mountIn(docs).mountPath = "/etc/cloister/"; },
    "a mount that says nothing of writing": (docs) => { delete mountIn(docs).readOnly; },
    "a mount beside it": (docs) => { containerIn(docs).volumeMounts.push({ name: "state", mountPath: "/etc/cloister-more", subPath: "more" }); },
    "a ConfigMap of its own": (docs) => { docs.push({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "mine", namespace: "edge" }, data: { a: "b" } }); },
    "a template with annotations": (docs) => { workloadIn(docs).spec.template.metadata.annotations = { "example.com/a": "b" }; },
  };
  for (const [what, edit] of Object.entries(ways)) {
    const { text, refused, copy } = await said({ edit });
    assert.deepEqual(refused, [], what);
    const [docs, own] = [objectsIn(copy), objectsIn(text)];
    const annotations = { ...workloadIn(own).spec.template.metadata.annotations, [DIGEST]: SERVED.digest };
    workloadIn(own).spec.template.metadata.annotations = annotations;
    assert.deepEqual(docs, own, what);
  }
});

test("the metadata of the gateway's pods is written out, or the manifest is refused: the digest is put in there, and nowhere else", async () => {
  const { text } = await said();
  const template = "  template:\n    metadata:\n      labels:\n        app.kubernetes.io/name: edge\n";
  assert.equal(text.split(template).length, 2);
  const merged = text.replace(template, () => template.replace("      labels:", () => "      <<: {annotations: {example.com/a: b}}\n      labels:"));
  const { refused, write } = await said({ file: merged });
  assert.deepEqual(refused, [`Deployment "edge" does not write the metadata of its pods out, where annotation ${DIGEST} goes`]);
  assert.deepEqual(write, ['Write spec.template.metadata of Deployment "edge" out as a mapping, and its annotations too where it has any, with no alias and no merge.']);
  const written = await said({ file: text.replace(template, () => template.replace("      labels:", () => "      annotations: {example.com/a: b}\n      labels:")) });
  assert.deepEqual(workloadIn(objectsIn(written.copy)).spec.template.metadata.annotations, { [DIGEST]: SERVED.digest, "example.com/a": "b" });
});

test("the gateway's files may be in several, and the copy of the one that has its workload alone says what it serves", async (t) => {
  const edge = gatewayBundle("edge");
  const { dir, k8s, edit } = await directory(t, document([edge]));
  const docs = objectsIn(readFileSync(join(dir, "edge.yaml"), "utf8"));
  const claim = editYaml("{}", (all) => { all.splice(0, 1, objectIn(docs, "PersistentVolumeClaim", "cloister-do")); });
  writeFileSync(join(dir, "claim.yaml"), claim);
  writeFileSync(join(dir, "edge.yaml"), editYaml(readFileSync(join(dir, "edge.yaml"), "utf8"), (all) => { take(all, all.find(({ kind }) => kind === "PersistentVolumeClaim")); }));
  edit((doc) => { bundleIn(doc, "edge").placements[0].extraManifests = ["claim.yaml"]; });
  const files = await k8s();
  assert.deepEqual(Object.keys(files), ["00-namespace.yaml", "10-1-claim.yaml", "10-2-cloister-gateway.yaml", "10-3-edge.yaml", "20-networkpolicy.yaml", "20-resourcequota.yaml"]);
  assert.equal(files["10-1-claim.yaml"], claim);
  assert.match(workloadIn(objectsIn(files["10-3-edge.yaml"])).spec.template.metadata.annotations[DIGEST], /^sha256:[0-9a-f]{64}$/);
});

test("what the gateway serves is applied right before its workload, and after a Namespace of its operator's, each object once", async () => {
  const own = { apiVersion: "v1", kind: "Namespace", metadata: { name: "edge", labels: { team: "a" } } };
  const namespace = editYaml("{}", (docs) => { docs.splice(0, 1, own); });
  const edge = gatewayBundle("edge");
  const { manifests: { edge: workload } } = await declared([edge], []);
  const given = {
    "none of its own": { account: editYaml("{}", (docs) => { docs.splice(0, 1, { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "mine" } }); }), edge: workload },
    "one in a file before": { first: namespace, edge: workload },
    "one in the last file": { runs: workload, edge: namespace },
  };
  for (const [what, manifests] of Object.entries(given)) {
    const extraManifests = Object.keys(manifests).filter((name) => name !== "edge").map((name) => `${name}.yaml`);
    const { files } = lowered({ cluster: await parsed([{ ...edge, placements: [{ ...edge.placements[0], extraManifests }] }]), manifests });
    // kubectl applies the files of a directory in the order of their names, each from its start.
    const applied = files.toSorted((a, b) => (a.path < b.path ? -1 : 1)).map(({ path, content }) => [path, objectsIn(content).map(({ kind }) => kind)]);
    const kinds = applied.flatMap(([, held]) => held);
    assert.deepEqual([kinds[0], kinds.filter((kind) => ["Namespace", "ConfigMap"].includes(kind))], ["Namespace", ["Namespace", "ConfigMap"]], what);
    const at = applied.findIndex(([path]) => path.endsWith("-cloister-gateway.yaml"));
    assert.deepEqual([applied[at][1], applied[at + 1][1].includes("Deployment")], [["ConfigMap"], true], what);
  }
  // In the workload's own file there is no place between the two.
  const { refused, write } = await said({ edit: (docs) => { docs.unshift(own); } });
  assert.deepEqual(refused, ['it holds Namespace "edge" in the file of Deployment "edge", and what the gateway serves is applied between the two']);
  assert.deepEqual(write, [`Keep Namespace "edge" in a file of its own, and name that in its placement for env "${ENV}": extraManifests = ["<its file>"].`]);
});

test("cluster k8s says what the cluster lacks where it writes the gateway, and renders none that is placed elsewhere", async (t) => {
  // A gateway with an MCP route and nothing to check a lease with (ADR-0053).
  const serving = [...ROUTES, { kind: "mcp", path: "/mcp", mcp: { backends: [] } }];
  const { dir, run, edit } = await directory(t, document([gatewayBundle("edge"), bundle("api")], serving));
  const noted = async (...argv) => {
    const { code, err } = await run(...argv);
    return [code, err.map((line) => line.replace(/^cloister cluster (generate|k8s): /, ""))];
  };
  const out = join(dir, "k8s");
  const [code, lacks] = await noted("k8s", "--env", ENV, "--out", out);
  assert.equal(code, 0);
  assert.equal(lacks.length, 1);
  assert.deepEqual(await noted("generate"), [0, lacks], "and it says what generate says");

  // A variable that no binding of the gateway's Worker reads, which the render refuses.
  rmSync(out, { recursive: true });
  edit((doc) => { bundleIn(doc, "edge").external.env = [{ name: "SPARE", value: "a" }]; });
  const refused = await run("k8s", "--env", ENV, "--out", out);
  assert.equal(refused.code, 1);
  assert.match(refused.err.join("\n"), /cluster\.toml: .*env row "SPARE" is bound to no connection/);
  assert.ok(!existsSync(out), "and nothing was written");
  edit((doc) => { bundleIn(doc, "edge").placements = [{ env: "compose", kind: "compose" }]; });
  assert.deepEqual(await noted("k8s", "--env", ENV, "--out", out), [0, []]);
  assert.deepEqual(readdirSync(out).sort(), ["api", "apply.sh", "kind.conf", "leftovers.sh"]);
});
