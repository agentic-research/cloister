// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle is one container (ADR-0074, amendment of 2026-11-26). A workload
// may run several, a sidecar beside the one that serves. What a bundle is
// started with is read from one container: the only one, or the one the
// platform says serves (Cloud Run and Knative let only it have a port).
// Where the inputs do not say, the operator may name one with --container
// (amendment of 2026-12-03); otherwise the workload is not drafted. Two are
// never merged into one.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";

import { main as inspectMain } from "../../commands/inspect.mjs";
import { dnsLabelProblem } from "../../lib/cluster/connections.mjs";
import { GOOGLE_MAPPING, GOOGLE_SPEC, KUBERNETES_MAPPING, KUBERNETES_OBJECT_SPECS, KUBERNETES_SPEC } from "../../lib/facts/cloudflare.mjs";
import { DraftChoiceError, draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const digest = (n) => `registry.example.com/app@sha256:${String(n).repeat(64).slice(0, 64)}`;
const constant = (value) => ({ constant_value: value });

/** A plan of one Cloud Run v2 service running `containers`, env read from its configuration. */
function cloudRun(containers) {
  return withChanges({
    format_version: "1.2",
    planned_values: { root_module: { resources: [{
      address: "google_cloud_run_v2_service.api", mode: "managed", type: "google_cloud_run_v2_service", name: "api",
      provider_name: "registry.opentofu.org/hashicorp/google",
      values: { name: "api", location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", template: [{ containers }] },
      sensitive_values: {},
    }] } },
    configuration: { root_module: { resources: [{
      address: "google_cloud_run_v2_service.api", mode: "managed", type: "google_cloud_run_v2_service", name: "api",
      expressions: { template: [{ containers: containers.map((c) => ({ env: (c.env ?? []).map((e) => ({ name: constant(e.name), value: constant(e.value) })) })) }] },
    }] } },
  });
}

/** A plan of one object a kubernetes_manifest holds whole, running `containers`. */
function manifest(apiVersion, kind, containers) {
  const object = { apiVersion, kind, metadata: { name: "api", namespace: "shop" }, spec: { template: { metadata: { labels: { app: "api" } }, spec: { containers } } } };
  return withChanges({
    format_version: "1.2",
    planned_values: { root_module: { resources: [{
      address: "kubernetes_manifest.api", mode: "managed", type: "kubernetes_manifest", name: "api",
      provider_name: "registry.opentofu.org/hashicorp/kubernetes",
      values: { manifest: object }, sensitive_values: { manifest: {} },
    }] } },
    // The object is one expression that takes from nothing: its values are the source's own text.
    configuration: { root_module: { resources: [{ address: "kubernetes_manifest.api", mode: "managed", type: "kubernetes_manifest", name: "api", expressions: { manifest: {} } }] } },
  });
}

/** A plan of one Cloud Run v2 job running `containers` to completion, env read from its configuration. */
function cloudRunJob(containers, name = "nightly") {
  return withChanges({
    format_version: "1.2",
    planned_values: { root_module: { resources: [{
      address: `google_cloud_run_v2_job.job`, mode: "managed", type: "google_cloud_run_v2_job", name: "job",
      provider_name: "registry.opentofu.org/hashicorp/google",
      values: { name, location: "us-central1", project: "example-project", template: [{ template: [{ containers }] }] },
      sensitive_values: {},
    }] } },
    configuration: { root_module: { resources: [{
      address: `google_cloud_run_v2_job.job`, mode: "managed", type: "google_cloud_run_v2_job", name: "job",
      expressions: { template: [{ template: [{ containers: containers.map((c) => ({ env: (c.env ?? []).map((e) => ({ name: constant(e.name), value: constant(e.value) })) })) }] }] },
    }] } },
  });
}

/** Draft `doc` for env "prod". `containers` is what --container names: { workload: container }. */
const draft = async (doc, containers = {}) => {
  const drafted = draftCluster(importFacts(doc), { env: "prod", containers: new Map(Object.entries(containers)) });
  return { notes: drafted.notes, cluster: await parseTomlToCluster(drafted.toml) };
};

const APP = { name: "app", image: digest(1), args: ["--listen", ":8080"], env: [{ name: "MODE", value: "app" }] };
const SIDECAR = { name: "collector", image: digest(2), args: ["--config", "/etc/otel.yaml"], env: [{ name: "MODE", value: "sidecar" }] };

test("Cloud Run: the bundle is the container with a port, and its sidecar is named, not merged", async () => {
  const { notes, cluster } = await draft(cloudRun([{ ...APP, ports: [{ name: "http1", container_port: 8080 }] }, SIDECAR]));
  const [api] = cluster.bundles;
  assert.equal(api.kind.external.image, APP.image);
  assert.deepEqual(api.kind.external.args, APP.args);
  assert.deepEqual(api.kind.external.env.map((e) => [e.name, e.value]), [["MODE", "app"]]);
  assert.deepEqual(api.ports.map((p) => [p.name, p.port]), [["http1", 8080]]);
  assert.ok(notes.includes(`"api": drafted from its container "app", the one that serves. "collector" runs beside it and is not drafted: a bundle is one container`), notes.join("\n"));
  // It does not matter where in the list the serving container is.
  const reversed = await draft(cloudRun([SIDECAR, { ...APP, ports: [{ name: "http1", container_port: 8080 }] }]));
  assert.equal(reversed.cluster.bundles[0].kind.external.image, APP.image);
});

test("Cloud Run: several containers and no single one with a port is not drafted", async () => {
  for (const containers of [[APP, SIDECAR], [{ ...APP, ports: [{ container_port: 8080 }] }, { ...SIDECAR, ports: [{ container_port: 9090 }] }]]) {
    const { notes, cluster } = await draft(cloudRun(containers));
    assert.deepEqual(cluster.bundles, []);
    assert.ok(notes.includes(`"api" (Cloud Run services) is not drafted: it runs 2 containers ("app", "collector"), and these inputs do not say which is its main one. A bundle is one container: name it with --container api=<container>`), notes.join("\n"));
  }
});

test("a single container is the bundle, as before", async () => {
  const { notes, cluster } = await draft(cloudRun([APP]));
  assert.equal(cluster.bundles[0].kind.external.image, APP.image);
  assert.ok(!notes.some((n) => /container/.test(n) && /a bundle is one container/i.test(n)), notes.join("\n"));
});

test("Kubernetes says no container serves: a pod of two is not drafted, whichever has a port", async () => {
  const containers = [{ name: "app", image: digest(1), ports: [{ name: "http", containerPort: 8080 }] }, { name: "proxy", image: digest(3) }];
  const { notes, cluster } = await draft(manifest("apps/v1", "Deployment", containers));
  assert.deepEqual(cluster.bundles, []);
  assert.ok(notes.some((n) => n.startsWith(`"api" (Kubernetes deployments) is not drafted: it runs 2 containers ("app", "proxy")`)), notes.join("\n"));
});

test("Knative, as Cloud Run: the container with a port serves", async () => {
  const containers = [
    { name: "app", image: digest(1), args: ["--serve"], ports: [{ name: "h2c", containerPort: 8080 }], env: [{ name: "MODE", value: "app" }] },
    { name: "agent", image: digest(4), args: ["--watch"], env: [{ name: "MODE", value: "agent" }] },
  ];
  const { notes, cluster } = await draft(manifest("serving.knative.dev/v1", "Service", containers));
  const [api] = cluster.bundles;
  assert.equal(api.kind.external.image, digest(1));
  assert.deepEqual(api.kind.external.args, ["--serve"]);
  assert.deepEqual(api.kind.external.env.map((e) => [e.name, e.value]), [["MODE", "app"]]);
  assert.ok(notes.some((n) => n.startsWith(`"api": drafted from its container "app", the one that serves. "agent" runs beside it`)), notes.join("\n"));
});

const TASK = { name: "task", image: digest(5), args: ["--batch", "nightly"], env: [{ name: "MODE", value: "task" }] };

test("a Cloud Run job with a sidecar is not drafted, and the note names the --container that would draft it", async () => {
  const { notes, cluster } = await draft(cloudRunJob([TASK, SIDECAR]));
  assert.deepEqual(cluster.bundles, []);
  assert.ok(notes.includes(`"nightly" (Cloud Run jobs) is not drafted: it runs 2 containers ("task", "collector"), and these inputs do not say which is its main one. A bundle is one container: name it with --container nightly=<container>`), notes.join("\n"));
});

test("--container drafts a job from the container it names, and the header says it was named, not read", async () => {
  const { notes, cluster } = await draft(cloudRunJob([TASK, SIDECAR]), { nightly: "task" });
  const [nightly] = cluster.bundles;
  assert.equal(nightly.kind.external.image, TASK.image);
  assert.deepEqual(nightly.kind.external.args, TASK.args);
  assert.deepEqual(nightly.kind.external.env.map((e) => [e.name, e.value]), [["MODE", "task"]]);
  assert.equal(nightly.kind.external.runs, "job");
  assert.ok(notes.includes(`"nightly": drafted from its container "task", named by --container, not read. "collector" runs beside it and is not drafted: a bundle is one container`), notes.join("\n"));
  // Whichever is named is the one drafted: the choice is the operator's.
  const other = await draft(cloudRunJob([TASK, SIDECAR]), { nightly: "collector" });
  assert.equal(other.cluster.bundles[0].kind.external.image, SIDECAR.image);
  assert.deepEqual(other.cluster.bundles[0].kind.external.env.map((e) => [e.name, e.value]), [["MODE", "sidecar"]]);
});

test("a container with no name is named by its place, as the header names it", async () => {
  const unnamed = [TASK, SIDECAR].map(({ name: _name, ...c }) => c);
  const { notes } = await draft(cloudRunJob(unnamed));
  assert.ok(notes.some((n) => n.startsWith(`"nightly" (Cloud Run jobs) is not drafted: it runs 2 containers ("#1", "#2")`)), notes.join("\n"));
  const { cluster } = await draft(cloudRunJob(unnamed), { nightly: "#2" });
  assert.equal(cluster.bundles[0].kind.external.image, SIDECAR.image);
});

test("a --container the inputs agree with is used: the only container, or the one that serves", async () => {
  const only = await draft(cloudRun([APP]), { api: "app" });
  assert.equal(only.cluster.bundles[0].kind.external.image, APP.image);
  const serving = await draft(cloudRun([{ ...APP, ports: [{ name: "http1", container_port: 8080 }] }, SIDECAR]), { api: "app" });
  assert.equal(serving.cluster.bundles[0].kind.external.image, APP.image);
  // Read, not named: the inputs said it first.
  assert.ok(serving.notes.some((n) => n.startsWith(`"api": drafted from its container "app", the one that serves.`)), serving.notes.join("\n"));
});

test("a --container that cannot be used is refused, never ignored, and every one is named at once", () => {
  const refused = (doc, containers) => {
    try {
      draftCluster(importFacts(doc), { env: "prod", containers: new Map(Object.entries(containers)) });
    } catch (error) {
      assert.ok(error instanceof DraftChoiceError, error.stack);
      return error.message;
    }
    assert.fail(`drafted with ${JSON.stringify(containers)}`);
  };
  const job = cloudRunJob([TASK, SIDECAR]);
  assert.equal(refused(job, { nightly: "nope" }), `--container nightly=nope: "nightly" runs no container "nope"; it runs "task", "collector"`);
  assert.equal(refused(job, { ghost: "task" }), `--container ghost=task: these inputs have no workload "ghost"`);
  assert.equal(refused(job, { nightly: "nope", ghost: "task" }), `--container nightly=nope: "nightly" runs no container "nope"; it runs "task", "collector"; --container ghost=task: these inputs have no workload "ghost"`);
  // The inputs say which serves: naming another contradicts them.
  const service = cloudRun([{ ...APP, ports: [{ name: "http1", container_port: 8080 }] }, SIDECAR]);
  assert.equal(refused(service, { api: "collector" }), `--container api=collector: the container of "api" that serves is "app", not "collector"`);
  assert.equal(refused(cloudRun([APP]), { api: "collector" }), `--container api=collector: "api" runs no container "collector"; it runs "app"`);
  // A name that is two containers' is neither.
  assert.equal(refused(cloudRunJob([TASK, { ...SIDECAR, name: "task" }]), { nightly: "task" }), `--container nightly=task: "nightly" runs 2 containers named "task"`);
  // A workload that is not drafted for another reason is not drafted by naming its container.
  assert.equal(
    refused(cloudRunJob([TASK, SIDECAR], "Nightly_Job"), { Nightly_Job: "task" }),
    `--container Nightly_Job=task: "Nightly_Job" (Cloud Run jobs) is not drafted: a bundle name must be a DNS label, and it ${dnsLabelProblem("Nightly_Job")}. Name its bundle with --bundle Nightly_Job=<name>`,
  );
});

test("inspect --container: only with --draft, as <workload>=<container>, once per workload; a refusal exits 2 and prints no draft", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-container-"));
  try {
    const plan = join(dir, "plan.json");
    writeFileSync(plan, JSON.stringify(cloudRunJob([TASK, SIDECAR])));
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await inspectMain(args, { log: (l) => out.push(l), errLog: (l) => err.push(l), isGitTracked: () => false });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const draftArgs = ["--terraform", plan, "--draft", "--env", "prod"];
    const ok = await run([...draftArgs, "--container", "nightly=task"]);
    assert.equal(ok.code, 0, ok.err);
    assert.equal((await parseTomlToCluster(ok.out)).bundles[0].kind.external.image, TASK.image);
    for (const [args, message] of [
      [["--terraform", plan, "--container", "nightly=task"], /--container is only used with --draft/],
      [[...draftArgs, "--container", "nightly"], /--container "nightly" is not <workload>=<container>/],
      [[...draftArgs, "--container", "=task"], /--container "=task" is not <workload>=<container>/],
      [[...draftArgs, "--container", "nightly="], /--container "nightly=" is not <workload>=<container>/],
      [[...draftArgs, "--container", "nightly=task", "--container", "nightly=collector"], /--container names a container for "nightly" twice; a bundle is one container/],
      [[...draftArgs, "--container", "nightly=nope"], /--container nightly=nope: "nightly" runs no container "nope"/],
    ]) {
      const r = await run(args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.err}`);
      assert.match(r.err, message);
      assert.equal(r.out, "", "nothing is printed");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("∀ containers and the one named: the drafted bundle is exactly that container's", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }), fc.nat(), async (named, pick) => {
    const chosen = pick % named.length;
    const label = (i) => (named[i] ? `c${i}` : `#${i + 1}`);
    const containers = named.map((hasName, i) => ({
      ...(hasName ? { name: `c${i}` } : {}), image: digest(i + 1), args: [`--from=c${i}`], env: [{ name: `FROM_C${i}`, value: `c${i}` }],
    }));
    const { cluster, notes } = await draft(cloudRunJob(containers), { nightly: label(chosen) });
    const [{ kind: { external } }] = cluster.bundles;
    const beside = named.map((_, i) => label(i)).filter((_, i) => i !== chosen);
    return external.image === digest(chosen + 1)
      && external.args.every((a) => a === `--from=c${chosen}`)
      && external.env.every((e) => e.name === `FROM_C${chosen}` && e.value === `c${chosen}`)
      // With one container it is read; with several, said to be named, and the rest named beside it.
      && (named.length === 1 || notes.some((n) => n.startsWith(`"nightly": drafted from its container "${label(chosen)}", named by --container, not read. ${beside.map((b) => `"${b}"`).join(", ")} `)));
  }), { numRuns: 200 });
});

test("∀ containers: a drafted bundle is exactly one container's, and is drafted only when one can be named", async () => {
  // Each container's args and env carry its own number, so a merge cannot hide.
  const containerArb = fc.record({ port: fc.boolean() });
  await fc.assert(fc.asyncProperty(fc.array(containerArb, { minLength: 1, maxLength: 4 }), async (shape) => {
    const containers = shape.map(({ port }, i) => ({
      name: `c${i}`, image: digest(i + 1), args: [`--from=c${i}`], env: [{ name: `FROM_C${i}`, value: `c${i}` }],
      ...(port ? { ports: [{ name: "http1", container_port: 8080 + i }] } : {}),
    }));
    const { cluster } = await draft(cloudRun(containers));
    const withPort = shape.flatMap(({ port }, i) => (port ? [i] : []));
    const expected = shape.length === 1 ? 0 : withPort.length === 1 ? withPort[0] : null;
    if (expected === null) return cluster.bundles.length === 0;
    const [bundle] = cluster.bundles;
    const external = bundle.kind.external;
    return external.image === digest(expected + 1)
      && external.args.every((a) => a === `--from=c${expected}`)
      && external.env.every((e) => e.name === `FROM_C${expected}` && e.value === `c${expected}`);
  }), { numRuns: 300 });
});

test("every workload entry names its containers, and reads a process from one", () => {
  const edited = (mapping, type, edit) => {
    const copy = structuredClone(mapping);
    edit(copy.types[type].report.bundle, copy.types[type]);
    return copy;
  };
  const RUN = "google_cloud_run_v2_service";
  const google = (edit) => () => validateMapping(edited(GOOGLE_MAPPING, RUN, edit), GOOGLE_SPEC);
  assert.doesNotThrow(google(() => {}));
  assert.throws(google((b) => { delete b.container; }), /bundle needs a "container": the list of the workload's containers, so that one container is drafted and several are never merged/);
  assert.throws(google((b) => { b.container.list = "env"; delete b.container.serving; }), /image must be read from the container list "env"/);
  assert.throws(google((b) => { b.container.serving = "containers"; }), /container serving "containers" must be a list the entry reads within each container/);
  assert.throws(google((b) => { b.container.list = "nope"; }), /container needs a "list" the entry reads/);
  assert.throws(google((b) => { b.container.extra = true; }), /unknown key "extra"/);
  const DEPLOYMENT = "kubernetes_manifest apps/v1 Deployment";
  const held = (edit) => () => validateMapping(edited(KUBERNETES_MAPPING, DEPLOYMENT, edit), KUBERNETES_SPEC, KUBERNETES_OBJECT_SPECS);
  assert.doesNotThrow(held(() => {}));
  assert.throws(held((b) => { b.env.list = "containers"; b.env.name = "name"; b.env.value = "image"; }), /env must be a list within each container/);
});

test("an exposure value is sorted, or left unsorted with a reason, never both", () => {
  const edited = (edit) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types.google_cloud_run_v2_service.report.bundle.exposure);
    return () => validateMapping(mapping, GOOGLE_SPEC);
  };
  assert.doesNotThrow(edited(() => {}));
  assert.throws(edited((e) => { e.unsorted.INGRESS_TRAFFIC_ALL = "why"; }), /exposure lists "INGRESS_TRAFFIC_ALL" as sorted and unsorted/);
  assert.throws(edited((e) => { e.unsorted.INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER = ""; }), /exposure unsorted "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" needs a reason/);
});
