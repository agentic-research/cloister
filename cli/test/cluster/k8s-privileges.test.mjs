// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a manifest may ask for on Kubernetes (ADR-0078 §12): its containers keep
// what their bundle declares of root's rights and no more, its pods ask for
// nothing of the node they run on, and the Namespace `cluster k8s` writes has the
// cluster refuse such a pod too, whoever makes it.
//
//   node --test cli/test/cluster/k8s-privileges.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "smol-toml";

import { main as clusterMain } from "../../commands/cluster.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { HTTP, bundle, declared, guest, held, lowered, nodePort, to } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, objectIn, objectsIn } from "../fixtures/parsed.mjs";
import { KEPT_OUT, PODS } from "../fixtures/pod-levels.mjs";

/** What `cluster k8s` makes of `bundles`, from the manifests `cluster lower` writes, each changed by its `edit`. */
async function k8s(bundles, edit = {}, connections = []) {
  const { cluster, manifests } = await declared(bundles, connections);
  for (const [name, change] of Object.entries(edit)) manifests[name] = editYaml(manifests[name], change);
  return lowered({ cluster, manifests });
}

/** What it says of their pods, a line each, and nothing where it takes them. */
async function saidOf(...given) {
  try {
    await k8s(...given);
    return [];
  } catch (error) {
    assert.match(error.message, /ADR-0078 §1[25]\)/, "another check refuses it");
    return error.message.split("\n").filter((line) => line.startsWith('  bundle "')).map((line) => line.trimStart());
  }
}

/** The template of a workload, of a Deployment unless told otherwise. */
const template = (docs, name = "app", kind = "Deployment") => objectIn(docs, kind, name).spec.template;
/** Give the one container of bundle `app` this securityContext. */
const saying = (context) => (docs) => { template(docs).spec.containers[0].securityContext = context; };
/** Give its pods these fields. */
const pods = (fields) => (docs) => { Object.assign(template(docs).spec, fields); };
const APP = 'bundle "app" manifest app.yaml: Deployment "app"';
const CONTAINER = `${APP} container "app"`;

const RUNTIME_RIGHTS = [
  "AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT",
];

// ── what a container keeps ────────────────────────────────────────────────

test("a container's manifest says that it keeps none of root's rights, can gain none, and has its system calls filtered", async () => {
  const [KEEPS, GAINS, UNFILTERED] = [
    "drops none of the rights its runtime gives (capabilities.drop)", "may gain rights (allowPrivilegeEscalation)", "has no filter on its system calls (seccompProfile)",
  ];
  const NOTHING_SAID = `${KEEPS}, ${GAINS} and ${UNFILTERED}`;
  const but = (more) => ({ ...held(), ...more });
  const rights = (capabilities) => but({ capabilities });
  const rows = /** @type {const} */ ([
    [undefined, NOTHING_SAID],
    [null, NOTHING_SAID],
    [{ runAsNonRoot: true, readOnlyRootFilesystem: true }, NOTHING_SAID],
    [but({ capabilities: undefined }), KEEPS],
    [rights({ drop: [] }), KEEPS],
    [rights({ drop: ["NET_RAW", "SYS_CHROOT"] }), `does not drop ${RUNTIME_RIGHTS.filter((right) => !["NET_RAW", "SYS_CHROOT"].includes(right)).join(", ")} (capabilities.drop)`],
    // The API writes it ALL. A runtime may take the first of these too, and passes over the second.
    [rights({ drop: ["all"] }), `does not drop ${RUNTIME_RIGHTS.join(", ")} (capabilities.drop)`],
    [rights({ drop: ["CAP_ALL"] }), `does not drop ${RUNTIME_RIGHTS.join(", ")} (capabilities.drop)`],
    // Kubernetes' own level reads the list of what is added alone, and refuses this one.
    [rights({ add: ["NET_ADMIN"], drop: ["ALL", "NET_ADMIN"] }), "adds NET_ADMIN (capabilities.add)"],
    [but({ allowPrivilegeEscalation: undefined }), GAINS],
    [but({ allowPrivilegeEscalation: null }), GAINS],
    [but({ allowPrivilegeEscalation: true }), GAINS],
    [but({ seccompProfile: undefined }), UNFILTERED],
    [but({ seccompProfile: {} }), UNFILTERED],
    // Each of these is taken.
    [held(), null],
    [rights({ drop: RUNTIME_RIGHTS }), null],
    [but({ seccompProfile: { type: "Localhost", localhostProfile: "mine.json" } }), null],
    [but({ runAsUser: 0 }), null],
  ]);
  for (const [context, said] of rows) {
    assert.deepEqual(await saidOf([bundle("app")], { app: saying(context) }), said === null ? [] : [`${CONTAINER} ${said}`], JSON.stringify(context) ?? "nothing");
  }
});

test("a pod says it for its containers where Kubernetes takes it from the pod, and an init container is held as any other", async () => {
  const filter = { seccompProfile: { type: "RuntimeDefault" } };
  const { seccompProfile: _, ...rest } = held();
  const both = (docs) => {
    saying(rest)(docs);
    pods({ securityContext: filter, initContainers: [{ name: "init", image: "example.com/init:1", securityContext: rest }] })(docs);
  };
  assert.deepEqual(await saidOf([bundle("app")], { app: both }), []);
  // Only the filter is a pod's to say: the API has no such field there for the other two.
  assert.deepEqual(await saidOf([bundle("app")], { app: (docs) => { saying(filter)(docs); pods({ securityContext: held() })(docs); } }), [
    `${CONTAINER} drops none of the rights its runtime gives (capabilities.drop) and may gain rights (allowPrivilegeEscalation)`,
  ]);
  assert.deepEqual(await saidOf([bundle("app")], { app: pods({ initContainers: [{ name: "init", image: "example.com/init:1" }] }) }), [
    `${APP} container "init" drops none of the rights its runtime gives (capabilities.drop), may gain rights (allowPrivilegeEscalation) and has no filter on its system calls (seccompProfile)`,
  ]);
});

test("what cluster lower writes of a bundle is what cluster k8s asks of it, whatever the bundle declares", async () => {
  for (const kind of ["kubernetes", "knative"]) {
    for (const needsRoot of [false, true]) {
      for (const port of [80, 8080]) {
        const app = { ...bundle("app", kind, { needsRoot }), ports: [{ ...HTTP, port }] };
        assert.deepEqual(await saidOf([app]), [], JSON.stringify({ kind, needsRoot, port }));
      }
    }
  }
});

test("a bundle's declaration is the most its containers may keep, and one may keep less", async () => {
  const root = bundle("app", "kubernetes", { needsRoot: true });
  const adding = (...add) => saying({ ...held(), capabilities: { add, drop: ["ALL"] } });
  const FILES_AND_USERS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"];
  assert.deepEqual(await saidOf([root], { app: saying(held()) }), []);
  assert.deepEqual(await saidOf([root], { app: adding(...FILES_AND_USERS) }), []);
  assert.deepEqual(await saidOf([root], { app: adding(...FILES_AND_USERS, "SYS_CHROOT", "NET_BIND_SERVICE") }), [`${CONTAINER} adds SYS_CHROOT, NET_BIND_SERVICE (capabilities.add)`]);
  assert.deepEqual(await saidOf([root], { app: saying({ ...held(), capabilities: undefined }) }), [`${CONTAINER} drops none of the rights its runtime gives (capabilities.drop)`]);
  assert.deepEqual(await saidOf([root], { app: saying({ ...held(), capabilities: { drop: ["NET_RAW"] } }) }), [
    `${CONTAINER} does not drop AUDIT_WRITE, MKNOD, NET_BIND_SERVICE, SETFCAP, SETPCAP, SYS_CHROOT (capabilities.drop)`,
  ]);
  assert.deepEqual(await saidOf([bundle("app")], { app: adding("CHOWN") }), [`${CONTAINER} adds CHOWN (capabilities.add)`]);
});

test("a container may listen below 1024 where it answers a declared port there, whatever port its Service is dialled at", async () => {
  const LOW = "NET_BIND_SERVICE";
  const REFUSED = [`${CONTAINER} adds ${LOW} (capabilities.add)`];
  const at = (port, ...more) => [{ ...bundle("app"), ports: [{ ...HTTP, port }, ...more] }];
  const listening = (targetPort) => (docs) => {
    saying({ ...held(), capabilities: { add: [LOW], drop: ["ALL"] } })(docs);
    objectIn(docs, "Service", "app").spec.ports[0].targetPort = targetPort;
  };
  const named = (docs) => { listening("http")(docs); template(docs).spec.containers[0].ports = [{ name: "http", containerPort: 80 }]; };
  assert.deepEqual(await saidOf(at(8080), { app: listening(80) }), []);
  assert.deepEqual(await saidOf(at(8080), { app: named }), []);
  assert.deepEqual(await saidOf(at(8080), { app: listening(1023) }), []);
  assert.deepEqual(await saidOf(at(8080), { app: listening(1024) }), REFUSED);
  assert.deepEqual(await saidOf(at(80), { app: listening(8080) }), REFUSED);
  // One that no peer may dial is declared too. A unix socket has no number.
  assert.deepEqual(await saidOf(at(8080, { name: "metrics", port: 90, appProtocol: "art.http", expose: "none" }), { app: listening(8080) }), []);
  assert.deepEqual(await saidOf(at(8080, { name: "control", socket: "/run/control/control.sock", appProtocol: "art.http", expose: "none" }), { app: listening(8080) }), REFUSED);
  await assert.rejects(k8s(at(8080), { app: listening(8080) }), /\nNET_BIND_SERVICE is for a container that answers a port below 1024, and its bundle declares that port \(\[\[bundles\.ports\]\]\)\.$/);
});

// ── what a pod asks for ───────────────────────────────────────────────────

test("cluster k8s refuses each pod that Kubernetes' level baseline refuses, and says what it asks for", async () => {
  for (const { what, pod, refused, said } of PODS) {
    const asked = (docs) => {
      const given = template(docs);
      Object.assign(given.metadata, structuredClone(pod.metadata));
      // The level says nothing of the token that a pod holds (ADR-0078 §14).
      given.spec = { automountServiceAccountToken: false, ...structuredClone(pod.spec) };
    };
    if (said === null) {
      await assert.rejects(k8s([bundle("app")], { app: asked }), /^Error: bundle "app" manifest app\.yaml: Deployment "app" container "app" sets hostPort 8080, /, what);
      continue;
    }
    assert.ok(said.length > 0 || !refused, `${what}: the level refuses it`);
    assert.deepEqual(await saidOf([bundle("app")], { app: asked }), said.map((line) => `${APP} ${line}`), what);
  }
});

test("a field that is left out, null or at its default asks for nothing", async () => {
  const nothing = (value) => ({
    hostNetwork: value, hostPID: value, hostIPC: value, securityContext: { sysctls: value === null ? null : [], seLinuxOptions: value === null ? null : {} }, volumes: [{ name: "data", emptyDir: {}, hostPath: null }],
  });
  for (const value of [false, null]) {
    const context = { ...held(), privileged: value, procMount: value === null ? null : "Default", seLinuxOptions: { type: "", user: "", role: "" }, appArmorProfile: { type: "RuntimeDefault" } };
    const asked = (docs) => { pods(nothing(value))(docs); saying(context)(docs); template(docs).spec.containers[0].livenessProbe = { httpGet: { port: 8080, host: value === null ? null : "" } }; };
    assert.deepEqual(await saidOf([bundle("app")], { app: asked }), [], String(value));
  }
});

test("a pod's volume is its namespace's, a claim or an image, and none that its node gets for it", async () => {
  // Each kind of volume that an API server has, by its own document (release 1.37.0). On 2026-12-31 its level
  // `restricted` took a pod with one of the first list, and refused a pod with one of the second.
  const [TAKEN, REFUSED] = [
    ["configMap", "csi", "downwardAPI", "emptyDir", "ephemeral", "image", "persistentVolumeClaim", "projected", "secret"],
    ["awsElasticBlockStore", "azureDisk", "azureFile", "cephfs", "cinder", "fc", "flexVolume", "flocker", "gcePersistentDisk", "gitRepo", "glusterfs", "iscsi", "nfs",
      "photonPersistentDisk", "portworxVolume", "quobyte", "rbd", "scaleIO", "storageos", "vsphereVolume"],
  ];
  const having = (...volumes) => pods({ volumes: volumes.map((source, i) => ({ name: `v${i}`, ...source })) });
  const asksFor = (kind, i = 0) => `${APP} asks for a volume that Kubernetes' level "restricted" admits for no pod (volume "v${i}", ${kind})`;
  for (const kind of TAKEN) assert.deepEqual(await saidOf([bundle("app")], { app: having({ [kind]: {} }) }), [], kind);
  for (const kind of REFUSED) assert.deepEqual(await saidOf([bundle("app")], { app: having({ [kind]: {} }) }), [asksFor(kind)], kind);
  // One that names no kind is a directory of the pod's own. A kind that no list has is not known to be its namespace's.
  assert.deepEqual(await saidOf([bundle("app")], { app: having({}, { nfs: null }, { emptyDir: null }) }), []);
  assert.deepEqual(await saidOf([bundle("app")], { app: having({ secret: { secretName: "s" } }, { share: {} }, { iscsi: {} }) }), [asksFor("share", 1), asksFor("iscsi", 2)]);
  const share = (name, kind) => (docs) => { template(docs, name, kind).spec.volumes = [{ name: "v0", nfs: { server: "192.0.2.1", path: "/srv" } }]; };
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: share("app", "Service") }), [asksFor("nfs").replace("Deployment", () => "Service")]);
  // A claim takes its place, which Knative takes where its cluster is told to.
  const A_CLAIM = "A directory of a node's, a share or a disk reaches a pod by a claim (persistentVolumeClaim), from a PersistentVolume that whoever runs the cluster applies.";
  const KNATIVE = "Knative takes a claim where whoever runs the cluster enables it (kubernetes.podspec-persistent-volume-claim, in ConfigMap config-features).";
  const nextOf = async (...given) => (await k8s(...given).then(() => assert.fail("it is refused"), (error) => error.message)).split("ADR-0069 §1).\n")[1].split("\n");
  const [app, fn] = [bundle("app"), bundle("fn", "knative")];
  assert.deepEqual(await nextOf([app, fn], { app: share("app") }), [A_CLAIM]);
  assert.deepEqual(await nextOf([app, fn], { fn: share("fn", "Service") }), [A_CLAIM, KNATIVE]);
  assert.deepEqual(await nextOf([app, fn], { app: share("app"), fn: share("fn", "Service") }), [A_CLAIM, KNATIVE]);
});

test("what a driver of the cluster's makes of what a manifest says to it is said, and --fail-on unknown refuses it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-k8s-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let runs = 0;
  const run = async (placed, volume, ...flags) => {
    const app = bundle("app", placed);
    const { manifests } = await declared([app]);
    writeFileSync(join(dir, "cluster.toml"), stringify({ metadata: { name: "pod-calls", version: "0.0.1" }, bundles: [app] }));
    writeFileSync(join(dir, "app.yaml"), editYaml(manifests.app, (docs) => { template(docs, "app", placed === "knative" ? "Service" : "Deployment").spec.volumes = [{ name: "data", ...volume }]; }));
    const said = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", "prod", "--out", join(dir, `out-${++runs}`), ...flags], { log: (line) => said.push(line), errLog: (line) => said.push(line) });
    const at = said.findIndex((line) => line.includes("driver"));
    return { code, said: at < 0 ? [] : said.slice(at, at + 2) };
  };
  const served = (more) => ({ csi: { driver: "disk.example.com", ...more } });
  const noted = (workload) => [
    `cloister cluster k8s: unknown: "app" ${workload} volume "data" is what the cluster's driver "disk.example.com" makes of its volumeAttributes, which may name a server that no connection declares; not read (ADR-0078 §12)`,
    "  where that driver serves a claim, claim it (persistentVolumeClaim), from a PersistentVolume that whoever runs the cluster applies",
  ];
  const attributes = { volumeAttributes: { server: "192.0.2.1", share: "/srv" } };
  for (const [placed, volume, strict, said] of /** @type {const} */ ([
    ["kubernetes", served(attributes), EXIT_FINDINGS, noted('Deployment "app"')],
    ["knative", served(attributes), EXIT_FINDINGS, noted('Service "app"')],
    // A driver that is told nothing gives what whoever runs the cluster has it give any pod.
    ["kubernetes", served({}), 0, []],
    ["kubernetes", served({ volumeAttributes: {} }), 0, []],
    ["kubernetes", served({ volumeAttributes: null }), 0, []],
    ["kubernetes", { persistentVolumeClaim: { claimName: "data" } }, 0, []],
    ["kubernetes", { csi: null }, 0, []],
  ])) {
    assert.deepEqual(await run(placed, volume), { code: 0, said }, JSON.stringify(volume));
    assert.deepEqual(await run(placed, volume, "--fail-on", "unknown"), { code: strict, said }, JSON.stringify(volume));
  }
});

test("a node's own directory comes to a pod by a claim, and the volume that gives it is not the bundle's", async () => {
  const volume = (source) => (docs) => {
    pods({ volumes: [{ name: "data", persistentVolumeClaim: { claimName: "data" } }] })(docs);
    docs.push(
      { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: "data" }, spec: { volumeName: "data" } },
      { apiVersion: "v1", kind: "PersistentVolume", metadata: { name: "data" }, spec: { capacity: { storage: "1Gi" }, ...source } },
    );
  };
  // A PersistentVolume is the whole cluster's, whatever it names (§15).
  for (const source of [{ hostPath: { path: "/srv" } }, { local: { path: "/srv" } }, { nfs: { server: "192.0.2.1", path: "/srv" } }, { csi: { driver: "disk.example.com", volumeHandle: "data" } }]) {
    assert.deepEqual(await saidOf([bundle("app")], { app: volume(source) }), ['bundle "app" manifest app.yaml: PersistentVolume "data"'], JSON.stringify(source));
  }
  const claimed = (docs) => { volume({})(docs); docs.pop(); };
  assert.deepEqual(await saidOf([bundle("app")], { app: claimed }), []);
});

test("a pod takes no place that its cluster keeps for its own pods, in a bundle of either kind", async () => {
  for (const [kind, workload] of [["kubernetes", "Deployment"], ["knative", "Service"]]) {
    const named = (priorityClassName) => [[bundle("app", kind)], { app: (docs) => { template(docs, "app", workload).spec.priorityClassName = priorityClassName; } }];
    for (const { what, pod, said } of KEPT_OUT) {
      const asked = named(pod.spec.priorityClassName);
      assert.deepEqual(await saidOf(...asked), said.map((line) => `bundle "app" manifest app.yaml: ${workload} "app" ${line}`), `${kind}: ${what}`);
      await assert.rejects(k8s(...asked), /\nWhere a bundle's pods are to go before others', priorityClassName names a PriorityClass that whoever runs the cluster applies\.$/);
    }
    // Kubernetes reads a class's name as it is written, and takes an empty one for none.
    for (const name of ["orders-first", "SYSTEM-NODE-CRITICAL", "", null]) assert.deepEqual(await saidOf(...named(name)), [], `${kind}: ${name}`);
  }
});

test("a pod is held so in each kind of bundle: one a microVM dials, one that serves nothing, and a Knative one", async () => {
  const ON_NODE = "asks for its node's network (hostNetwork true)";
  const onNode = pods({ hostNetwork: true });
  const dialled = (docs) => { onNode(docs); nodePort("app")(docs); };
  assert.deepEqual(await saidOf([guest("vm"), bundle("app")], { app: dialled }, [to("vm", "app")]), [`${APP} ${ON_NODE}`]);
  assert.deepEqual(await saidOf([{ ...bundle("app"), ports: [] }], { app: onNode }), [`${APP} ${ON_NODE}`]);
  const [service, bare] = [
    (docs) => { template(docs, "app", "Service").spec.hostNetwork = true; },
    (docs) => { delete template(docs, "app", "Service").spec.containers[0].securityContext; },
  ];
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: service }), [`bundle "app" manifest app.yaml: Service "app" ${ON_NODE}`]);
  assert.deepEqual(await saidOf([bundle("app", "knative")], { app: bare }), [
    'bundle "app" manifest app.yaml: Service "app" container "app" drops none of the rights its runtime gives (capabilities.drop), may gain rights (allowPrivilegeEscalation) and has no filter on its system calls (seccompProfile)',
  ]);
});

// ── the refusal, whole ────────────────────────────────────────────────────

test("one refusal names each pod and container of every bundle, with what to write in each", async () => {
  const bare = (name) => (docs) => { delete template(docs, name).spec.containers[0].securityContext; };
  const bundles = [bundle("app"), bundle("db", "kubernetes", { needsRoot: true }), bundle("web"), bundle("fine")];
  const NOTHING_SAID = "drops none of the rights its runtime gives (capabilities.drop), may gain rights (allowPrivilegeEscalation) and has no filter on its system calls (seccompProfile)";
  await assert.rejects(k8s(bundles, { app: (docs) => { bare("app")(docs); pods({ hostPID: true, volumes: [{ name: "data", hostPath: { path: "/srv" } }] })(docs); }, db: bare("db"), web: bare("web") }), new Error(`\
a bundle is a guest of the node its pods run on (ADR-0078 §12), and these ask for what is the node's, or for less to hold them there:
  bundle "app" manifest app.yaml: Deployment "app" asks for its node's processes (hostPID true)
  bundle "app" manifest app.yaml: Deployment "app" asks for its node's files (volume "data", hostPath "/srv")
Take each out of its manifest: cluster.toml has no field for such a need. What runs a node, such as a network plugin or a storage driver, is the platform's: \
apply that apart from these manifests, and name its Service where a bundle calls it (kubernetesService, ADR-0069 §1).
A directory of a node's, a share or a disk reaches a pod by a claim (persistentVolumeClaim), from a PersistentVolume that whoever runs the cluster applies.
each container's manifest says that it keeps none of root's rights but what its bundle declares, can gain none, and has its system calls filtered (ADR-0078 §12). These do not:
  bundle "app" manifest app.yaml: Deployment "app" container "app" ${NOTHING_SAID}
  bundle "db" manifest db.yaml: Deployment "db" container "db" ${NOTHING_SAID}
  bundle "web" manifest web.yaml: Deployment "web" container "web" ${NOTHING_SAID}
Write this in each of those containers of "app" and "web":
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop:
        - ALL
    seccompProfile:
      type: RuntimeDefault
Write this in each of those containers of "db":
  securityContext:
    runAsUser: 0
    allowPrivilegeEscalation: false
    capabilities:
      add:
        - CHOWN
        - DAC_OVERRIDE
        - FOWNER
        - FSETID
        - KILL
        - SETGID
        - SETUID
      drop:
        - ALL
    seccompProfile:
      type: RuntimeDefault
Where a program needs root in its own container, declare that: needsRoot = true, in its bundle's [bundles.external] (ADR-0078 §11).`));
  // Only what has a way out of its own names one, and a bundle that needs root has said so.
  await assert.rejects(k8s(bundles, { db: bare("db") }), (error) => !error.message.includes("Where a program needs root") && !error.message.includes("a guest of the node"));
  await assert.rejects(k8s(bundles, { app: pods({ hostPID: true }) }), (error) => !error.message.includes("persistentVolumeClaim") && !error.message.includes("each container's manifest"));
  const probed = (docs) => { template(docs).spec.containers[0].livenessProbe = { httpGet: { port: 8080, host: "192.0.2.1" } }; };
  await assert.rejects(k8s(bundles, { app: probed }), /\nA probe or hook with no host asks the pod itself, and its httpHeaders may name a Host\.$/);
});

test("what is written there is taken once it is in the manifest", async () => {
  for (const kind of ["kubernetes", "knative"]) {
    for (const needsRoot of [false, true]) {
      const app = { ...bundle("app", kind, { needsRoot }), ports: [{ ...HTTP, port: 80 }] };
      const container = (docs) => template(docs, "app", kind === "knative" ? "Service" : "Deployment").spec.containers[0];
      const { message } = await k8s([app], { app: (docs) => { delete container(docs).securityContext; } }).then(() => assert.fail("it is refused"), (error) => error);
      const [block] = /^ {2}securityContext:(?:\n {4}.*)+/m.exec(message);
      const [{ securityContext }] = objectsIn(block);
      assert.deepEqual(await saidOf([app], { app: (docs) => { container(docs).securityContext = securityContext; } }), [], JSON.stringify({ kind, needsRoot }));
    }
  }
});

// ── the pods that no manifest shows ───────────────────────────────────────

const LEVEL = "pod-security.kubernetes.io/enforce";
const HELD_BY_THE_CLUSTER = { "app.kubernetes.io/managed-by": "cloister", [LEVEL]: "baseline", [`${LEVEL}-version`]: "v1.37" };
/** The labels of the Namespace that is written for bundle `app`, or null where none is. */
const labelsOf = ({ files }) => {
  const file = files.find(({ path }) => path === "app/00-namespace.yaml");
  return file === undefined ? null : objectIn(objectsIn(file.content), "Namespace", "app").metadata.labels;
};
const declaring = (labels) => (docs) => { docs.unshift({ apiVersion: "v1", kind: "Namespace", metadata: { name: "app", ...(labels === undefined ? {} : { labels }) } }); };

test("the Namespace that cluster k8s writes has the cluster refuse a pod that asks for what is its node's, by the rules of a named release", async () => {
  const plain = await k8s([bundle("app")]);
  assert.deepEqual([labelsOf(plain), plain.levels], [HELD_BY_THE_CLUSTER, [{ bundle: "app", level: "baseline", declared: false }]]);
  // The level refuses every port on the node, one that cluster.toml declares too, so that bundle's Namespace names none.
  const port = { ...HTTP, expose: "edge" };
  const opened = await k8s([{ ...bundle("app"), ports: [port] }], { app: (docs) => { template(docs).spec.containers[0].ports[0].hostPort = 8080; } });
  assert.deepEqual([labelsOf(opened), opened.levels], [{ "app.kubernetes.io/managed-by": "cloister" }, [{ bundle: "app", level: null, declared: false }]]);
  // One that the manifest declares is its operator's to write, and nothing is written beside it.
  for (const [labels, level] of [[undefined, null], [{ team: "shop" }, null], [{ [LEVEL]: "baseline" }, "baseline"], [{ [LEVEL]: "restricted" }, "restricted"], [{ [LEVEL]: "privileged" }, "privileged"]]) {
    const theirs = await k8s([bundle("app")], { app: declaring(labels) });
    assert.deepEqual([labelsOf(theirs), theirs.levels], [null, [{ bundle: "app", level, declared: true }]], JSON.stringify(labels));
  }
  // Of two in one manifest, the later is what kubectl leaves.
  const two = await k8s([bundle("app")], { app: (docs) => { declaring({ [LEVEL]: "privileged" })(docs); declaring({ [LEVEL]: "baseline" })(docs); } });
  assert.deepEqual(two.levels.map(({ level }) => level), ["privileged"]);
  // A Knative bundle's namespace may hold what is no bundle's, so it is written without the level, and nothing is said of it.
  const knative = await k8s([bundle("app", "knative")]);
  assert.deepEqual([labelsOf(knative), knative.levels], [{ "app.kubernetes.io/managed-by": "cloister" }, []]);
});

test("the cluster keeps out of a bundle's namespace each pod of a priority that it has for its own, by a quota that counts no other", async () => {
  const { files } = await k8s([bundle("app"), bundle("fn", "knative")]);
  const quotas = files.flatMap(({ path, content }) => objectsIn(content).filter(({ kind }) => kind === "ResourceQuota").map((quota) => ({ path, quota })));
  // None for the Knative bundle: what is in its namespace may be another's.
  assert.deepEqual(quotas, [{
    path: "app/20-resourcequota.yaml",
    quota: {
      apiVersion: "v1",
      kind: "ResourceQuota",
      metadata: {
        name: "cloister-cluster-priorities",
        namespace: "app",
        labels: { "app.kubernetes.io/managed-by": "cloister", "cloister.art/cluster": "pod-calls", "cloister.art/env": "prod", "cloister.art/bundle": "app" },
      },
      spec: {
        hard: { pods: "0" },
        scopeSelector: { matchExpressions: [{ scopeName: "PriorityClass", operator: "In", values: KEPT_OUT.map(({ pod }) => pod.spec.priorityClassName) }] },
      },
    },
  }]);
});

test("a Namespace that does not have its pods held so is said, and --fail-on unknown refuses one whose operator does not say it is meant", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-k8s-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let runs = 0;
  const run = async (app, edit, ...flags) => {
    const { manifests } = await declared([app]);
    writeFileSync(join(dir, "cluster.toml"), stringify({ metadata: { name: "pod-calls", version: "0.0.1" }, bundles: [app] }));
    writeFileSync(join(dir, "app.yaml"), editYaml(manifests.app, edit));
    const said = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", "prod", "--out", join(dir, `out-${++runs}`), ...flags], { log: (line) => said.push(line), errLog: (line) => said.push(line) });
    const at = said.findIndex((line) => line.includes(" Namespace asks for "));
    return { code, said: at < 0 ? [] : said.slice(at, at + (said[at + 1]?.startsWith("  ") ? 2 : 1)) };
  };
  const HELD = "a pod there that no manifest shows may ask for what is its node's (ADR-0078 §12)";
  const label = 'label it "baseline", as the Namespace of a bundle whose manifest declares none is, or "privileged" to say that this is meant';
  const unknown = (what, next) => [`cloister cluster k8s: unknown: "app" Namespace asks for ${what}: ${HELD}`, `  ${next}`];
  const app = bundle("app");
  const edge = { ...app, ports: [{ ...HTTP, expose: "edge" }] };
  const onNode = (docs) => { template(docs).spec.containers[0].ports[0].hostPort = 8080; };
  const rows = /** @type {const} */ ([
    [app, () => {}, 0, []],
    [app, declaring({ [LEVEL]: "baseline" }), 0, []],
    [app, declaring({ [LEVEL]: "restricted" }), 0, []],
    [app, declaring({ [LEVEL]: "privileged" }), 0, [`cloister cluster k8s: evidenced: "app" Namespace asks for the level "privileged" (${LEVEL}): ${HELD}`]],
    [app, declaring(undefined), EXIT_FINDINGS, unknown(`no level (${LEVEL})`, label)],
    // The API server takes no such level.
    [app, declaring({ [LEVEL]: "strict" }), EXIT_FINDINGS, unknown(`the level "strict" (${LEVEL})`, label)],
    [edge, onNode, EXIT_FINDINGS, unknown(`no level (${LEVEL}), since "baseline" refuses a pod with a hostPort`, 'declare the Namespace in its manifest, labelled "privileged", to say that this is meant')],
    [edge, (docs) => { onNode(docs); declaring({ [LEVEL]: "privileged" })(docs); }, 0, [`cloister cluster k8s: evidenced: "app" Namespace asks for the level "privileged" (${LEVEL}): ${HELD}`]],
  ]);
  for (const [given, edit, strict, said] of rows) {
    assert.deepEqual(await run(given, edit), { code: 0, said });
    assert.deepEqual(await run(given, edit, "--fail-on", "unknown"), { code: strict, said });
  }
});
