// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle keeps across runs is given it on Kubernetes by a claim of the
// state's name, at /data, which one pod at a time has (ADR-0078 §4).
// `cluster lower` writes that, and `cluster k8s` holds a manifest that exists to
// it: what does not give a bundle the state it declares is refused, and what it
// says to write is what it takes. dev/lowered-kind.sh has a real cluster hold it.
//
// Run with:
//   node --test cli/test/cluster/manifest-state.test.mjs

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify as stringifyToml } from "smol-toml";

import { main } from "../../commands/cluster.mjs";
import { CLUSTER, ENV, bundle, declared, held, lowered, parsed } from "../fixtures/kubernetes-cluster.mjs";
import { editYaml, headerOf, named, objectsIn } from "../fixtures/parsed.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";

const STATE = "orders";
const db = (external = {}) => {
  const one = bundle("db", "kubernetes", { state: STATE, ...external });
  // A bundle that runs to completion has no port.
  return external.runs === "job" ? { ...one, ports: [] } : one;
};

const workloadIn = (docs) => docs.find((o) => o.spec?.template !== undefined);
const podIn = (docs) => workloadIn(docs).spec.template.spec;
const containerIn = (docs) => named(podIn(docs).containers, "db", "containers");
const claimIn = (docs) => docs.find((o) => o.kind === "PersistentVolumeClaim");
const take = (docs, object) => docs.splice(docs.indexOf(object), 1);
/** The edits, one after the other. */
const all = (...edits) => (docs) => { for (const edit of edits) edit(docs); };

const RULE = "a bundle is given its state at /data, by a claim of that state's name, and one pod at a time has the claim (ADR-0078 §4). These say otherwise:";
const ANEW = "A manifest that `cloister cluster lower` wrote is written anew once it is removed.";

/**
 * What `cluster k8s` says of bundle "db", as cluster.toml declares it `now`, where
 * `cluster lower` wrote its manifest for what was declared `before` and `edit` changed
 * that: each thing it refuses, what it says to write, and each note.
 */
async function said({ before = {}, now = {}, edit, file } = {}) {
  const { manifests } = await declared([db(before)], []);
  const cluster = await parsed([db(now)]);
  manifests.db = file ?? (edit ? editYaml(manifests.db, edit) : manifests.db);
  const told = { text: manifests.db, refused: [], write: [], notes: [] };
  try {
    return { ...told, notes: lowered({ cluster, manifests }).startNotes.map(({ kind, text, more }) => [kind, text, more]) };
  } catch (error) {
    const [rule, ...lines] = error.message.split("\n");
    assert.equal(rule, RULE);
    assert.equal(lines.pop(), ANEW);
    const first = lines.findIndex((line) => !line.startsWith("  "));
    const where = '  bundle "db" manifest db.yaml: ';
    for (const line of lines.slice(0, first)) assert.ok(line.startsWith(where), line);
    return { ...told, refused: lines.slice(0, first).map((line) => line.slice(where.length)), write: lines.slice(first) };
  }
}
const NOTHING = { refused: [], write: [], notes: [] };
const takes = async (what, options) => {
  const { refused, write, notes } = await said(options);
  assert.deepEqual({ refused, write, notes }, NOTHING, what);
};

test("cluster lower gives a bundle its state by a claim of its name, which its container has at /data and one pod at a time has", async () => {
  const { manifests: { db: text } } = await declared([db()], []);
  const docs = objectsIn(text);
  assert.deepEqual(docs.map(({ kind }) => kind), ["PersistentVolumeClaim", "Deployment", "Service"]);
  const labels = { "app.kubernetes.io/name": "db" };
  assert.deepEqual(docs[0], {
    apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: STATE, namespace: "db", labels },
    spec: { accessModes: ["ReadWriteOncePod"], resources: { requests: { storage: "1Gi" } } },
  });
  assert.deepEqual(docs[1].spec.strategy, { type: "Recreate" });
  const { securityContext, volumes } = podIn(docs);
  assert.deepEqual({ securityContext, volumes }, {
    securityContext: { fsGroup: 65532, fsGroupChangePolicy: "OnRootMismatch" },
    volumes: [{ name: "state", persistentVolumeClaim: { claimName: STATE } }],
  });
  assert.deepEqual(containerIn(docs).volumeMounts, [{ name: "state", mountPath: "/data" }]);
  // What its operator is told of it.
  const header = headerOf(text).join("\n");
  assert.match(header, /"db" as a PersistentVolumeClaim, a Deployment and a Service\./);
  assert.match(header, /Its state is claim "orders", which its container has at \/data\./);
  assert.match(header, /The claim asks for 1Gi: write how much this environment needs before you apply it\./);
});

test("a bundle that runs to completion is given its state the same way, and one that declares none is given nothing", async () => {
  const job = objectsIn((await declared([db({ runs: "job" })], [])).manifests.db);
  assert.deepEqual(job.map(({ kind }) => kind), ["PersistentVolumeClaim", "Job"]);
  assert.equal(workloadIn(job).spec.strategy, undefined, "a Job has no such field");
  assert.deepEqual([podIn(job).volumes[0].persistentVolumeClaim, containerIn(job).volumeMounts], [{ claimName: STATE }, [{ name: "state", mountPath: "/data" }]]);
  const { manifests: { db: text } } = await declared([db({ state: "" })], []);
  const none = objectsIn(text);
  assert.deepEqual(none.map(({ kind }) => kind), ["Deployment", "Service"]);
  assert.deepEqual([podIn(none).volumes, podIn(none).securityContext, containerIn(none).volumeMounts, workloadIn(none).spec.strategy], [undefined, undefined, undefined, undefined]);
  assert.doesNotMatch(headerOf(text).join("\n"), /state|claim/);
});

const NO_STATE = { before: { state: "" } };
const AT = 'Deployment "db" container "db" has';
const STARTS_FIRST = 'Deployment "db" starts its next pod before it ends the last, which has the claim';
/** Each way in which a manifest gives its bundle another state than it declares, or none, and what is said of it. */
const OTHERWISE = {
  "written before the state was declared": [NO_STATE, [`${AT} nothing at /data, and "db" declares state "orders"`, STARTS_FIRST]],
  "its container mounts nothing": [{ edit: (docs) => { delete containerIn(docs).volumeMounts; } }, [`${AT} nothing at /data, and "db" declares state "orders"`]],
  "the claim is mounted elsewhere": [{ edit: (docs) => { containerIn(docs).volumeMounts[0].mountPath = "/data/db"; } }, [`${AT} nothing at /data, and "db" declares state "orders"`]],
  "a volume that ends with the pod": [
    { edit: (docs) => { podIn(docs).volumes = [{ name: "state", emptyDir: {} }]; } },
    [`${AT} volume "state", which is no claim, at /data, and "db" declares state "orders"`],
  ],
  "another claim": [
    { edit: (docs) => { podIn(docs).volumes[0].persistentVolumeClaim.claimName = "db-data"; } }, [`${AT} claim "db-data" at /data, and "db" declares state "orders"`],
  ],
  "a mount that may not be written": [{ edit: (docs) => { containerIn(docs).volumeMounts[0].readOnly = true; } }, [`${AT} its state at /data read-only`]],
  "a volume that may not be written": [{ edit: (docs) => { podIn(docs).volumes[0].persistentVolumeClaim.readOnly = true; } }, [`${AT} its state at /data read-only`]],
  "a Deployment's own way to change its pod": [{ edit: (docs) => { delete workloadIn(docs).spec.strategy; } }, [STARTS_FIRST]],
};

test("a manifest that does not give its bundle the state it declares is refused, with what to write", async () => {
  for (const [what, [options, expected]] of Object.entries(OTHERWISE)) {
    const { refused, notes } = await said(options);
    assert.deepEqual([refused, notes], [expected, []], what);
  }
});

/** The manifest `text` with what a refusal says to write written in it, each part where it says. */
const following = (text, write) => editYaml(text, (docs) => {
  const places = {
    'In the pod of Deployment "db" write:': podIn(docs),
    'In its container "db":': containerIn(docs),
    'In the spec of Deployment "db" write:': workloadIn(docs).spec,
  };
  for (const part of write.join("\n").split(/\n(?! )/)) {
    const [where, ...lines] = part.split("\n");
    const [yaml] = lines.length > 0 ? objectsIn(lines.join("\n").replace(/^ {2}/gm, "")) : [];
    if (Object.hasOwn(places, where)) Object.assign(places[where], yaml);
    else if (where === "And the claim beside it, with how much this environment needs:") docs.unshift(yaml);
    else {
      assert.equal(where, 'Take readOnly: true out of that volume and its mount, in Deployment "db".');
      delete containerIn(docs).volumeMounts[0].readOnly;
      delete podIn(docs).volumes[0].persistentVolumeClaim.readOnly;
    }
  }
});

test("what a refusal of a state says to write is what cluster lower writes, and is taken", async () => {
  // But for the claim's label, which is its operator's to give it.
  const unlabelled = (text) => { const docs = objectsIn(text); delete claimIn(docs).metadata.labels; return docs; };
  const anew = unlabelled((await declared([db()], [])).manifests.db);
  for (const [what, [options]] of Object.entries(OTHERWISE)) {
    const { text, write } = await said(options);
    const file = following(text, write);
    await takes(what, { file });
    assert.deepEqual(unlabelled(file), anew, what);
  }
});

test("a mount is read as a cluster reads it: with a slash at its end, or of a directory in the volume", async () => {
  await takes("a slash", { edit: (docs) => { containerIn(docs).volumeMounts[0].mountPath = "/data/"; } });
  await takes("a directory", { edit: (docs) => { containerIn(docs).volumeMounts[0].subPath = "db"; } });
  await takes("beside another mount", { edit: (docs) => {
    podIn(docs).volumes.unshift({ name: "cache", emptyDir: {} });
    containerIn(docs).volumeMounts.unshift({ name: "cache", mountPath: "/data/cache" });
  } });
});

test("a Deployment ends its pod before it starts the next by Recreate, or by a rolling update that makes no pod first or lets one be away", async () => {
  const rolling = (rollingUpdate) => ({ edit: (docs) => { workloadIn(docs).spec.strategy = { type: "RollingUpdate", rollingUpdate }; } });
  for (const update of [{ maxSurge: 0 }, { maxSurge: "0%" }, { maxUnavailable: 1 }, { maxUnavailable: "100%" }, { maxSurge: 1, maxUnavailable: 1 }]) {
    await takes(JSON.stringify(update), rolling(update));
  }
  for (const update of [{}, undefined, { maxSurge: 1 }, { maxSurge: "25%", maxUnavailable: "25%" }, { maxUnavailable: 0 }, { maxUnavailable: "50%" }]) {
    assert.deepEqual((await said(rolling(update))).refused, [STARTS_FIRST], JSON.stringify(update));
  }
});

/** The workload as one of another kind, which has no strategy of a Deployment's. */
const as = (kind, fields = {}) => (docs) => {
  const workload = workloadIn(docs);
  Object.assign(workload, { kind }, { spec: { ...workload.spec, ...fields } });
  delete workload.spec.strategy;
};
const modes = (...given) => (docs) => { claimIn(docs).spec.accessModes = given; };
const admitsTwo = (workload, given = "ReadWriteOnce") => `claim "orders" has accessModes [${given}], by which two pods may have it at once, and ${workload} may run two`;

test("one pod at a time has a state: by its claim's mode, or by what makes the pod where the mode lets two", async () => {
  // By the mode, whatever makes the pods.
  for (const edit of [as("StatefulSet"), as("StatefulSet", { replicas: 2 }), as("DaemonSet"), as("ReplicaSet")]) await takes(edit, { edit });
  // By a set of one, whatever the mode.
  for (const mode of ["ReadWriteOnce", "ReadWriteMany"]) await takes(mode, { edit: all(modes(mode), as("StatefulSet")) });
  await takes("a set that runs none", { edit: all(modes("ReadWriteOnce"), as("StatefulSet", { replicas: 0 })) });
  // By a Job that waits for its last pod to end, and runs one.
  const job = (fields) => ({ before: { runs: "job" }, now: { runs: "job" }, edit: all(modes("ReadWriteOnce"), (docs) => { Object.assign(workloadIn(docs).spec, fields); }) });
  await takes("a Job that waits", job({ podReplacementPolicy: "Failed" }));
  // And by neither.
  const scheduled = (docs) => {
    const { spec, ...workload } = workloadIn(docs);
    docs[docs.indexOf(workloadIn(docs))] = { ...workload, kind: "CronJob", spec: { schedule: "0 3 * * *", jobTemplate: { spec } } };
  };
  for (const [workload, options] of Object.entries({
    'Deployment "db"': { edit: modes("ReadWriteOnce") },
    'StatefulSet "db"': { edit: all(modes("ReadWriteOnce"), as("StatefulSet", { replicas: 2 })) },
    'DaemonSet "db"': { edit: all(modes("ReadWriteOnce"), as("DaemonSet")) },
    'Job "db"': job({}),
    'CronJob "db"': { ...job({ podReplacementPolicy: "Failed" }), edit: all(modes("ReadWriteOnce"), scheduled) },
  })) {
    const { refused, write } = await said(options);
    assert.deepEqual([refused, write], [[admitsTwo(workload)], [
      'Write accessModes: [ReadWriteOncePod] in claim "orders". One that is on the cluster keeps the mode it was made with. For that one, have a StatefulSet of ' +
        "one replica run the pod, or a Job with podReplacementPolicy: Failed: each makes its next pod once the last is gone. " +
        `Delete ${workload} before you apply what replaces it, since both would run.`,
    ]], workload);
  }
  assert.deepEqual((await said(job({ podReplacementPolicy: "Failed", parallelism: 2 }))).refused, [admitsTwo('Job "db"')]);
  assert.deepEqual((await said(job({ podReplacementPolicy: "TerminatingOrFailed" }))).refused, [admitsTwo('Job "db"')]);
  assert.deepEqual((await said({ edit: modes("ReadWriteOnce", "ReadOnlyMany") })).refused, [admitsTwo('Deployment "db"', "ReadWriteOnce, ReadOnlyMany")]);
});

test("a state may be the claim that a StatefulSet makes for its pod, by the name that it gives that", async () => {
  const making = (name) => ({ volumeClaimTemplates: [{ metadata: { name }, spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } } }] });
  const own = (fields = {}) => (docs) => {
    take(docs, claimIn(docs));
    as("StatefulSet", { ...making("state"), ...fields })(docs);
  };
  await takes("its first pod's", { now: { state: "state-db-0" }, edit: own() });
  // Each of its pods has a claim of its own.
  await takes("of three", { now: { state: "state-db-0" }, edit: own({ replicas: 3 }) });
  await takes("numbered from another", { now: { state: "state-db-5" }, edit: own({ ordinals: { start: 5 } }) });
  await takes("a claim that the set does not make, beside one that it does", { edit: as("StatefulSet", making("cache")) });
  assert.deepEqual((await said({ edit: own() })).refused, ['StatefulSet "db" container "db" has claim "state-db-0" at /data, and "db" declares state "orders"']);
});

test("a claim that none of the bundle's files has is said, unless what makes the pod holds it to one", async () => {
  const gone = (docs) => take(docs, claimIn(docs));
  const { refused, notes } = await said({ edit: gone });
  assert.deepEqual([refused, notes], [[], [[
    "unknown", '"db": claim "orders", its state, is in none of its files, so whether one pod at a time has it is not read',
    "write the claim in its manifest, or list the file that has it in its placement row (extraManifests)",
  ]]]);
  await takes("a set of one", { edit: all(gone, as("StatefulSet")) });
});

test("where a manifest does not say which container is the bundle, its state is not held either, and that is said once", async () => {
  const { refused, notes } = await said({ edit: (docs) => { podIn(docs).containers.push({ name: "beside", image: "example.com/beside:1", securityContext: held() }); } });
  assert.deepEqual([refused, notes.length, notes[0][1]], [[], 1,
    '"db": Deployment "db" runs containers "db", "beside", and nothing says which is the bundle, so what it starts, and where it keeps its state, is not held to cluster.toml']);
});

test("a claim that a bundle does not declare is its operator's", async () => {
  await takes("where it declares no state", { now: { state: "" }, edit: (docs) => { delete workloadIn(docs).spec.strategy; claimIn(docs).spec.accessModes = ["ReadWriteMany"]; } });
  await takes("beside its state", { edit: (docs) => {
    docs.push({ ...structuredClone(claimIn(docs)), metadata: { name: "cache", namespace: "db" }, spec: { accessModes: ["ReadWriteMany"], resources: { requests: { storage: "1Gi" } } } });
    podIn(docs).volumes.push({ name: "cache", persistentVolumeClaim: { claimName: "cache" } });
    containerIn(docs).volumeMounts.push({ name: "cache", mountPath: "/cache" });
  } });
});

test("cluster lower and cluster k8s, on files: a state that is declared later is refused until the manifest gives it, in a file of its own too", async (t) => {
  const dir = testDirectory(t, "manifest-state-");
  const write = (external, placement = {}) => {
    const one = db(external);
    Object.assign(one.placements[0], placement);
    writeFileSync(join(dir, "cluster.toml"), stringifyToml({ metadata: { name: CLUSTER, version: "0.0.1" }, bundles: [one] }));
  };
  const run = async (...args) => {
    const lines = [];
    const code = await main([...args, "--dir", dir, "--env", ENV], { log: (line) => lines.push(line), errLog: (line) => lines.push(line) });
    return { code, text: lines.join("\n") };
  };
  let runs = 0;
  const k8s = () => run("k8s", "--out", join(dir, `out-${runs++}`), "--fail-on", "unknown");
  write({ state: "" });
  assert.equal((await run("lower")).code, 0);
  assert.equal((await k8s()).code, 0);
  write({});
  const refused = await k8s();
  assert.equal(refused.code, 1);
  assert.match(refused.text, /has nothing at \/data, and "db" declares state "orders"/);
  // The claim in a file of its own, which the placement row lists.
  const { manifests: { db: text } } = await declared([db()], []);
  let claim;
  writeFileSync(join(dir, "db.yaml"), editYaml(text, (docs) => { [claim] = take(docs, claimIn(docs)); }));
  const unread = await k8s();
  assert.equal(unread.code, 3, unread.text);
  assert.match(unread.text, /claim "orders", its state, is in none of its files/);
  writeFileSync(join(dir, "claim.yaml"), JSON.stringify(claim));
  write({}, { extraManifests: ["claim.yaml"] });
  const listed = await k8s();
  assert.equal(listed.code, 0, listed.text);
});
