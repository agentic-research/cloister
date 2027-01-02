// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Kubernetes resources declared in Terraform are read like any other mapped
// provider: by a mapping file, with no code that knows the provider.
//
// What the mapping needed, and the reader gained for any mapping to use:
//   - a scalar inside a single nested block (`metadata.name`)
//   - an address BUILT from what a resource reads (a cluster DNS name)
//   - a resource that stands for another (a Service, for the workload whose
//     pods its selector matches)

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

import { emitK8sDir, graphDir, lowerDir } from "../../commands/cluster.mjs";
import { main as inspectMain } from "../../commands/inspect.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { KUBERNETES_MAPPING, KUBERNETES_OBJECT_SPECS, KUBERNETES_SPEC, readsHeldObject } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, sectionsOf } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { admittedFrom } from "../fixtures/parsed.mjs";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const plan = () => JSON.parse(readFileSync(here("../../../test/fixtures/terraform/kubernetes-plan.show.json"), "utf8"));
const resourcesOf = (doc) => doc.planned_values.root_module.resources;
const find = (doc, address) => resourcesOf(doc).find((r) => r.address === address);
const workloads = (doc) => {
  const imported = importFacts(doc);
  return sectionsOf(imported.facts, imported.kind, { withRun: true }).flatMap((s) => s.resources.map((r) => ({ ...r, section: s.title })));
};
const named = (doc, name, section) => workloads(doc).find((r) => r.name === name && r.section === section);

test("a Deployment, a Job, a Service and a Namespace in a plan are each read", () => {
  const sections = Object.fromEntries(sectionsOf(importFacts(plan()).facts, "plan").map((s) => [s.title, s.resources.map((r) => r.name).sort()]));
  assert.deepEqual(sections, {
    "Kubernetes deployments": ["caller", "server"],
    "Kubernetes jobs": ["probe"],
    "Kubernetes services": ["server"],
    "Kubernetes namespaces": ["shop"],
  });
  assert.deepEqual(importFacts(plan()).skipped, {});
});

test("a name is read from inside the metadata block, not from the Terraform label", () => {
  const doc = plan();
  find(doc, "kubernetes_deployment_v1.server").values.metadata[0].name = "renamed";
  // The selector still matches its pods, so the Service still stands for it.
  assert.ok(named(doc, "renamed", "Kubernetes deployments"));
  assert.equal(named(doc, "server", "Kubernetes deployments"), undefined);
});

test("a workload that dials a Service's cluster name dials the workload behind it", () => {
  const doc = plan();
  // probe names the address as a literal; caller takes it from the Service resource.
  assert.deepEqual(named(doc, "probe", "Kubernetes jobs").dials, [{ to: "server", section: "Kubernetes deployments", by: "address", where: "env SERVER_URL" }]);
  assert.deepEqual(named(doc, "caller", "Kubernetes deployments").dials.map((d) => [d.to, d.section]), [["server", "Kubernetes deployments"]]);
});

test("each cluster form of the name is the same address", () => {
  for (const host of ["server.shop.svc.cluster.local", "server.shop.svc.cluster.local.", "server.shop.svc"]) {
    const doc = plan();
    find(doc, "kubernetes_job_v1.probe").values.spec[0].template[0].spec[0].container[0].env[0].value = `http://${host}:8080`;
    assert.equal(named(doc, "probe", "Kubernetes jobs").dials[0]?.to, "server", host);
  }
});

// `server.shop` is how a pod may dial a Service, and it is also a public
// hostname: `.shop` is a real top-level domain. Reading it as the Service
// would draw an edge to whatever shares the name. A missed edge is reported
// as unknown; a wrong one would be believed.
test("a two-label host is not taken for a Service: it could be anyone's domain", () => {
  const doc = plan();
  find(doc, "kubernetes_job_v1.probe").values.spec[0].template[0].spec[0].container[0].env[0].value = "https://server.shop/hostname";
  assert.deepEqual(named(doc, "probe", "Kubernetes jobs").dials, []);
});

test("a protocol read from a port's name is said to be a convention, in the draft", () => {
  const { notes } = draftCluster(importFacts(plan()), { env: "prod" });
  assert.ok(notes.some((n) => /"server": port 8080 is named "http", and its protocol \(art\.http\) is taken from that name\. A port name is free text here, so check it/.test(n)), notes.join("\n"));
  // A name the mapping has no protocol for is not drafted at all, as before.
  const doc = plan();
  find(doc, "kubernetes_deployment_v1.server").values.spec[0].template[0].spec[0].container[0].port[0].name = "metrics";
  assert.ok(draftCluster(importFacts(doc), { env: "prod" }).notes.some((n) => /port 8080 is served as "metrics", which has no appProtocol here; it is not drafted/.test(n)));
});

test("a Service that matches no workload, or two, stands for neither: an edge is never guessed", () => {
  const none = plan();
  find(none, "kubernetes_service_v1.server").values.spec[0].selector = { app: "nobody" };
  assert.deepEqual(named(none, "probe", "Kubernetes jobs").dials, []);

  const two = plan();
  // caller's pods now carry the label the Service selects on, as server's do.
  find(two, "kubernetes_deployment_v1.caller").values.spec[0].template[0].metadata[0].labels = { app: "server" };
  assert.deepEqual(named(two, "probe", "Kubernetes jobs").dials, []);

  const empty = plan();
  find(empty, "kubernetes_service_v1.server").values.spec[0].selector = {};
  assert.deepEqual(named(empty, "probe", "Kubernetes jobs").dials, []);
});

// Planned of "http://${kubernetes_service_v1.server.metadata[0].name}.${kubernetes_namespace_v1.shop.metadata[0].name}.svc.cluster.local:8080",
// and of one with "?by=${kubernetes_job_v1.probe.metadata[0].name}" after it.
for (const [what, address] of [["its namespace's", "kubernetes_namespace_v1.shop"], ["a job's", "kubernetes_job_v1.probe"]]) {
  test(`a program whose address has ${what} name by a reference dials the Service, and nothing else`, async () => {
    const doc = plan();
    const [url] = doc.configuration.root_module.resources.find((r) => r.address === "kubernetes_deployment_v1.caller")
      .expressions.spec[0].template[0].spec[0].container[0].env;
    url.value.references = [...url.value.references.filter((r) => !r.endsWith(".namespace")), `${address}.metadata[0].name`, `${address}.metadata[0]`, `${address}.metadata`, address];
    const said = async (of) => {
      const draft = draftCluster(importFacts(of), { env: "prod" });
      const report = buildReport(importFacts(of), await parseTomlToCluster(draft.toml), { env: "prod" });
      return { notes: draft.notes, toml: draft.toml, findings: report.findings, dials: named(of, "caller", "Kubernetes deployments").dials };
    };
    const before = await said(plan());
    assert.deepEqual(before.dials.map((d) => d.to), ["server"]);
    assert.deepEqual(await said(doc), before);
  });
}

test("a Service in another namespace does not stand for a workload in this one", () => {
  const doc = plan();
  find(doc, "kubernetes_service_v1.server").values.metadata[0].namespace = "elsewhere";
  // Its cluster name is now server.elsewhere..., which nothing dials, and the
  // old name is nobody's.
  assert.deepEqual(named(doc, "probe", "Kubernetes jobs").dials, []);
});

test("an env value is sorted into what it is: an address, a constant, a secret reference", () => {
  const env = Object.fromEntries(named(plan(), "caller", "Kubernetes deployments").bundle.run.env.map((e) => [e.name, e]));
  assert.equal(env.SERVER_URL.kind, "workload");
  assert.equal(env.SERVER_URL.to, "server");
  assert.deepEqual(env.LOG_LEVEL, { name: "LOG_LEVEL", kind: "constant", value: "info" });
  assert.deepEqual(env.DB_PASSWORD, { name: "DB_PASSWORD", kind: "secret", secret: "db-password", version: "latest", written: true });
});

test("a literal address shows the path after it, and the draft carries it", () => {
  for (const host of ["server.shop.svc.cluster.local", "server.shop.svc.cluster.local."]) {
    const doc = plan();
    const expressions = doc.configuration.root_module.resources.find((r) => r.address === "kubernetes_job_v1.probe").expressions;
    expressions.spec[0].template[0].spec[0].container[0].env[0].value = { constant_value: `http://${host}:8080/v1/items?all=1` };
    const row = named(doc, "probe", "Kubernetes jobs").bundle.run.env[0];
    assert.deepEqual([row.kind, row.to, row.path], ["workload", "server", "/v1/items?all=1"], host);
    const { toml, notes } = draftCluster(importFacts(doc), { env: "prod" });
    assert.match(toml, /name = "SERVER_URL"\nconnection = "server"\npath = "\/v1\/items\?all=1"/, host);
    // The path is known, so nobody is asked to add one for this row.
    assert.ok(!notes.some((n) => n.includes('"probe"') && n.includes("append a path")), host);
  }
});

test("a literal that is not one whole URL, carries credentials, or has a name no Service answers to, stays a literal", () => {
  for (const value of ["see http://server.shop.svc.cluster.local:8080 for details", "http://user:pw@server.shop.svc.cluster.local:8080", "http://server.shop.svc.:8080"]) {
    const doc = plan();
    doc.configuration.root_module.resources.find((r) => r.address === "kubernetes_job_v1.probe").expressions.spec[0].template[0].spec[0].container[0].env[0].value = { constant_value: value };
    assert.equal(named(doc, "probe", "Kubernetes jobs").bundle.run.env[0].kind, "constant", value);
  }
});

test("the plan drafts, and the draft lowers to a second placement and passes cluster k8s", async () => {
  const draft = draftCluster(importFacts(plan()), { env: "prod", name: "shop", local: "local" });
  assert.equal(draft.bundles, 3);
  assert.equal(draft.connections, 2);
  const dir = mkdtempSync(join(tmpdir(), "k8s-plan-"));
  try {
    writeFileSync(join(dir, "cluster.toml"), draft.toml);
    assert.deepEqual([...(await lowerDir({ root: dir, env: "local" })).written].sort(), ["caller.yaml", "probe.yaml", "server.yaml"]);
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(checked.references.filter((r) => r.to).map((r) => [r.bundle, r.to]).sort(), [["caller", "server"], ["probe", "server"]]);
    const policy = readFileSync(join(dir, "k8s/server/20-networkpolicy.yaml"), "utf8");
    assert.deepEqual(admittedFrom(policy).sort(), ["caller", "probe"]);

    // The environment the plan describes names no manifest: it is described
    // by the plan. The commands that work from a manifest say so by name, and
    // the graph does not credit a policy nobody wrote.
    await assert.rejects(lowerDir({ root: dir, env: "prod" }), /is placed "kubernetes" for env "prod" and names no manifest\. `cloister cluster lower` works from a manifest/);
    await assert.rejects(emitK8sDir({ root: dir, env: "prod", out: join(dir, "prod") }), /names no manifest\. `cloister cluster k8s` works from a manifest/);
    const prod = await graphDir({ root: dir, env: "prod" });
    for (const edge of prod.edges) {
      assert.equal(edge.strength, "none");
      assert.match(edge.why, /no manifest here, so cloister writes no policy/);
    }
    assert.deepEqual((await graphDir({ root: dir, env: "local" })).edges.map((e) => e.strength), ["policy", "policy"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a container's limits are read from its resources block, and what the provider computes is known only after apply", () => {
  // The server's configuration writes its limits, and the provider computes
  // its requests. caller and probe write no resources block, so the provider
  // computes all of it (ADR-0088 §5).
  assert.deepEqual(named(plan(), "server", "Kubernetes deployments").bundle.limits, { stated: { cpu: "1", memory: "512Mi" }, withheld: {} });
  for (const [name, section] of [["caller", "Kubernetes deployments"], ["probe", "Kubernetes jobs"]]) {
    assert.deepEqual(named(plan(), name, section).bundle.limits, { stated: {}, withheld: { "": "known only after apply" } }, name);
  }
  const { toml, notes } = draftCluster(importFacts(plan()), { env: "prod" });
  assert.match(toml, /name = "server"\nkind = "external"[\s\S]*?\[bundles\.external\.limits\]\ncpu = "1"\nmemory = "512Mi"\n/);
  for (const name of ["caller", "probe"]) {
    assert.ok(notes.includes(`"${name}": its cpu limit and memory limit are known only after apply and were not read, so neither is drafted`), notes.join("\n"));
  }
});

test("the declared connections are evidenced by the plan they were drafted from", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const cluster = await parseTomlToCluster(draftCluster(importFacts(plan()), { env: "prod" }).toml);
  const imported = importFacts(plan());
  const { findings } = buildReport(imported, cluster, { env: "prod" });
  const kinds = findings.map((f) => f.kind ?? f.finding ?? f.status);
  assert.ok(findings.length >= 2);
  assert.deepEqual([...new Set(kinds)], ["evidenced"]);
});

// ── the mapping is held to the provider's own schema ─────────────────────────

const withService = (change) => {
  const mapping = structuredClone(KUBERNETES_MAPPING);
  change(mapping.types.kubernetes_service_v1, mapping);
  return mapping;
};

test("the shipped mapping follows the provider's schema, and Kubernetes' for the objects a manifest holds", () => {
  assert.doesNotThrow(() => validateMapping(KUBERNETES_MAPPING, KUBERNETES_SPEC, KUBERNETES_OBJECT_SPECS));
});

for (const [what, change, message] of [
  ["a host template that uses an attribute the entry does not read", (s) => { s.report.hosts = ["{metadata.uid}.svc"]; }, /hosts uses "\{metadata\.uid\}", which is not in its "read" list/],
  ["a host template that names no attribute", (s) => { s.report.hosts = ["fixed.example"]; }, /names no attribute: a fixed host is not a resource's address/],
  ["a selector that is not one of the entry's maps", (s) => { s.report.standsFor.selector = "spec.other"; }, /selector must be one of the entry's "maps"/],
  ["a label map the target does not read", (s) => { s.report.standsFor.labels = "metadata.labels"; }, /labels "metadata\.labels" is not one of kubernetes_deployment_v1's "maps"/],
  ["a target type the mapping does not describe", (s) => { s.report.standsFor.toTypes = ["kubernetes_pod_v1"]; }, /names "kubernetes_pod_v1", which this mapping does not describe/],
  ["a scope attribute the target does not read", (_s, m) => { m.types.kubernetes_deployment_v1.read = []; m.types.kubernetes_deployment_v1.report.show = []; }, /scope "metadata\.namespace" is not read by kubernetes_deployment_v1/],
  ["a map that is not a map of strings", (s) => { s.maps = ["spec.type"]; s.report.standsFor.selector = "spec.type"; }, /"kubernetes_service_v1\.spec\.type" is not a map of strings/],
  ["an unknown key on standsFor", (s) => { s.report.standsFor.guess = true; }, /standsFor has unknown key "guess"/],
]) {
  test(`the mapping validator refuses ${what}`, () => {
    assert.throws(() => validateMapping(withService(change), KUBERNETES_SPEC, KUBERNETES_OBJECT_SPECS), message);
  });
}

test("no reader names a Kubernetes resource type: the mapping is the only place", () => {
  const named = [...Object.keys(KUBERNETES_MAPPING.types), ...Object.keys(KUBERNETES_MAPPING.objects)];
  for (const file of ["report.mjs", "draft.mjs", "terraform.mjs", "configuration.mjs", "facts.mjs", "import.mjs", "validate.mjs"]) {
    const source = readFileSync(here(`../../lib/facts/${file}`), "utf8");
    for (const type of named) assert.ok(!source.includes(type), `${file} names ${type}`);
  }
});

// ── one definition, and every type that refers to it is run ──────────────────

const RAW = JSON.parse(readFileSync(here("../../lib/facts/mappings/kubernetes.json"), "utf8"));
const ALL_WORKLOAD_TYPES = Object.keys(KUBERNETES_MAPPING.types).filter((type) => KUBERNETES_MAPPING.types[type].report?.bundle);
// The provider's own types. A kind of object a manifest holds is read from a
// differently shaped document, and is run in kubernetes-manifest.test.mjs.
const WORKLOAD_TYPES = ALL_WORKLOAD_TYPES.filter((type) => !readsHeldObject(type));

// The provider names a pod template's fields one way and Kubernetes another
// (`container`, `containers`), so it is written out once per shape. A Knative
// Service is a different kind of workload: placed knative, an address itself,
// and its one port's name is its protocol (`http1` or `h2c`), so it is
// written out too. `like` could not drop the port names it would inherit.
const KNATIVE_SERVICE = "kubernetes_manifest serving.knative.dev/v1 Service";
test("the pod template is written out once per shape, and every other workload type refers to it", () => {
  const written = ALL_WORKLOAD_TYPES.filter((type) => RAW.types[type].like === undefined);
  assert.deepEqual(written, ["kubernetes_deployment_v1", "kubernetes_manifest apps/v1 Deployment", KNATIVE_SERVICE]);
  assert.deepEqual(RAW.types[KNATIVE_SERVICE].lists, RAW.types["kubernetes_manifest apps/v1 Deployment"].lists, "the Knative pod template reads as a manifest's does");
  for (const type of ALL_WORKLOAD_TYPES) {
    if (written.includes(type)) continue;
    const base = written[readsHeldObject(type) ? 1 : 0];
    // What a type may say for itself is its section and whether it runs to
    // completion. How a pod template is read is not restated anywhere.
    const { like, report, ...rest } = RAW.types[type];
    assert.equal(like, base, type);
    assert.deepEqual(rest, {}, `${type} restates more than its report`);
    // The second name of the same type says nothing for itself at all.
    const { section, bundle, ...other } = report ?? {};
    assert.ok(section === undefined || typeof section === "string", type);
    assert.deepEqual(other, {}, type);
    if (bundle !== undefined) assert.deepEqual(bundle, { runs: "job" }, type);
  }
});

// The fixture holds a Deployment and a Job. Every OTHER mapped workload type
// is run too: the same resource, declared as that type, must read the same.
for (const type of WORKLOAD_TYPES) {
  const isJob = KUBERNETES_MAPPING.types[type].report.bundle.runs === "job";
  test(`a workload declared as ${type} reads as one, with its image, port, env and edges`, () => {
    const doc = plan();
    const from = isJob ? "kubernetes_job_v1.probe" : "kubernetes_deployment_v1.caller";
    const name = from.split(".")[1];
    for (const list of [resourcesOf(doc), doc.configuration.root_module.resources, doc.resource_changes]) {
      const resource = list.find((r) => r.address === from);
      resource.type = type;
      resource.address = `${type}.${name}`;
    }
    const imported = importFacts(doc);
    assert.deepEqual(imported.skipped, {}, "a mapped type was skipped");
    const read = named(doc, name, KUBERNETES_MAPPING.types[type].report.section);
    assert.ok(read, `${type} produced no workload`);
    assert.equal(read.bundle.image, "registry.k8s.io/e2e-test-images/agnhost:2.53");
    assert.equal(read.bundle.runs, isJob ? "job" : "service");
    assert.equal(read.bundle.placement, "kubernetes");
    assert.deepEqual(read.dials.map((d) => d.to), ["server"]);
    assert.equal(read.bundle.run.env.find((e) => e.name === "SERVER_URL").kind, "workload");
  });
}

// A Service must be able to stand for every long-running workload type.
for (const type of WORKLOAD_TYPES.filter((t) => KUBERNETES_MAPPING.types[t].report.bundle.runs !== "job")) {
  test(`a Service stands for a workload declared as ${type}`, () => {
    const doc = plan();
    for (const list of [resourcesOf(doc), doc.configuration.root_module.resources, doc.resource_changes]) {
      const resource = list.find((r) => r.address === "kubernetes_deployment_v1.server");
      resource.type = type;
      resource.address = `${type}.server`;
    }
    assert.deepEqual(named(doc, "probe", "Kubernetes jobs").dials.map((d) => [d.to, d.section]), [["server", KUBERNETES_MAPPING.types[type].report.section]]);
  });
}

test("both names of the Service type, and of the Namespace type, read the same", () => {
  for (const [from, type] of [["kubernetes_service_v1.server", "kubernetes_service"], ["kubernetes_namespace_v1.shop", "kubernetes_namespace"]]) {
    const doc = plan();
    for (const list of [resourcesOf(doc), doc.configuration.root_module.resources, doc.resource_changes]) {
      const resource = list.find((r) => r.address === from);
      if (!resource) continue;
      resource.type = type;
      resource.address = `${type}.${from.split(".")[1]}`;
    }
    assert.deepEqual(importFacts(doc).skipped, {});
    assert.deepEqual(named(doc, "probe", "Kubernetes jobs").dials.map((d) => d.to), ["server"], type);
  }
});

// ── `like` itself ────────────────────────────────────────────────────────────

test("an entry that is like another gets everything it says, with its differences laid over", async () => {
  const { expandMapping } = await import("../../lib/facts/mapping.mjs");
  const mapping = { provider: "x/y", types: { a: { name: "n", read: ["p", "q"], report: { section: "A", show: ["p"] } }, b: { like: "a", read: ["p"], report: { section: "B" } } } };
  const expanded = expandMapping(mapping);
  assert.deepEqual(expanded.types.b, { name: "n", read: ["p"], report: { section: "B", show: ["p"] } });
  assert.equal(expanded.types.b.like, undefined);
  // The input is untouched, and the base is not shared with the copy.
  assert.equal(mapping.types.b.like, "a");
  expanded.types.b.report.show.push("z");
  assert.deepEqual(expanded.types.a.report.show, ["p"]);
});

test("a `like` that names nothing, itself, or another `like` is refused by name", async () => {
  const { expandMapping } = await import("../../lib/facts/mapping.mjs");
  const types = (t) => ({ provider: "x/y", types: t });
  assert.throws(() => expandMapping(types({ b: { like: "missing" } })), /b is like "missing", which this mapping does not describe/);
  assert.throws(() => expandMapping(types({ b: { like: "b" } })), /b is like itself/);
  assert.throws(() => expandMapping(types({ a: { name: "n" }, b: { like: "a" }, c: { like: "b" } })), /c is like b, which is itself like "a"\. Name the entry that is written out in full/);
  // A name from the document must not find Object.prototype.
  assert.throws(() => expandMapping(types({ b: { like: "constructor" } })), /which this mapping does not describe/);
});

test("a type that is like another is still held to its own schema", () => {
  // The Job type has no `strategy`; the Deployment type does. A path that is
  // valid for the entry it is like must still be refused for the Job.
  const mapping = structuredClone(KUBERNETES_MAPPING);
  mapping.types.kubernetes_job_v1.read = [...mapping.types.kubernetes_job_v1.read, "spec.min_ready_seconds"];
  assert.throws(() => validateMapping(mapping, KUBERNETES_SPEC, KUBERNETES_OBJECT_SPECS), /unknown attribute "kubernetes_job_v1\.spec\.min_ready_seconds"/);
});

// ── a bundle called something else where it is deployed (ADR-0074 §4) ────────

/** The drafted cluster, with a bundle renamed and its plan-side name kept on the placement row. */
async function renamedCluster({ bundle = "server", as = "api", env = "prod", rowName = bundle } = {}) {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  let toml = draftCluster(importFacts(plan()), { env: "prod" }).toml;
  // Everywhere the bundle is named: its own row, and each connection's target.
  toml = toml.replaceAll(`name = "${bundle}"\nkind = "external"`, () => `name = "${as}"\nkind = "external"`)
    .replaceAll(`bundle = "${bundle}"`, () => `bundle = "${as}"`);
  const at = toml.indexOf(`name = "${as}"\nkind = "external"`);
  const row = toml.indexOf(`env = "${env}"\nkind = "kubernetes"\n`, at) + `env = "${env}"\nkind = "kubernetes"\n`.length;
  toml = toml.slice(0, row) + (rowName === null ? "" : `name = ${JSON.stringify(rowName)}\n`) + toml.slice(row);
  return parseTomlToCluster(toml);
}
/** Every finding but what each workload runs (the value check's, below). */
const kindsOf = (cluster, options) => buildReport(importFacts(plan()), cluster, options).findings.filter((f) => !f.value).map((f) => [f.kind, f.connection ? `${f.connection.from}→${f.connection.to}` : f.reason ?? ""]);
const valuesOf = (cluster, options) => buildReport(importFacts(plan()), cluster, options).findings.filter((f) => f.value);

test("a bundle named differently from its resource is matched by its placement's name", async () => {
  // The bundle is `api`; in prod the plan calls it `server`.
  const cluster = await renamedCluster();
  const findings = kindsOf(cluster, { env: "prod" });
  assert.deepEqual(findings, [["evidenced", "caller→api"], ["evidenced", "probe→api"]]);
  // What it runs is held to the workload it goes by there, field by field.
  const values = valuesOf(cluster, { env: "prod" });
  assert.deepEqual(values.filter((f) => f.value.bundle === "api").map((f) => [f.kind, f.value.workload, f.value.field, f.value.name]), [
    ["evidenced", "server", "placement", ""], ["evidenced", "server", "runs", ""], ["evidenced", "server", "image", ""],
    ["evidenced", "server", "command", ""], ["evidenced", "server", "port", "http"],
    ["evidenced", "server", "limit", "cpu"], ["evidenced", "server", "limit", "memory"],
  ]);
  // A variable that holds its address names it by both names.
  assert.equal(values.find((f) => f.value.bundle === "caller" && f.value.name === "SERVER_URL").matched,
    'the address of "server" (what "api" is called in "prod"), the target of connection "server", with the same path');
  assert.deepEqual(values.filter((f) => f.kind !== "evidenced"), []);
});

test("without the name, the same cluster is not matched: nothing is guessed from likeness", async () => {
  const cluster = await renamedCluster({ rowName: null });
  const findings = kindsOf(cluster, { env: "prod" });
  assert.deepEqual(findings.map(([kind]) => kind).sort(), ["undeclared", "undeclared", "unknown", "unknown", "unknown"]);
  assert.ok(findings.some(([kind, text]) => kind === "unknown" && /caller→api/.test(text)));
  // Nothing of api's is compared with a workload it was not named for, and a
  // variable that holds the address of "server" is not said to miss api: no
  // workload here is api's, so there is no address of its to compare with.
  const values = valuesOf(cluster, { env: "prod" });
  assert.ok(!values.some((f) => f.value.bundle === "api"));
  assert.deepEqual(values.filter((f) => f.kind !== "evidenced").map((f) => [f.kind, f.value.bundle, f.value.name, f.reason]), [
    ["unknown", "caller", "SERVER_URL", 'it is the address of "server", which is no bundle\'s name in "prod", and no workload in these inputs is named "api", which connection "server" reaches there'],
    ["unknown", "probe", "SERVER_URL", 'it is the address of "server", which is no bundle\'s name in "prod", and no workload in these inputs is named "api", which connection "server" reaches there'],
  ]);
  // And the report says which bundle it looked for, and by what name (#389).
  const placed = buildReport(importFacts(plan()), cluster, { env: "prod" }).findings.filter((f) => f.placement);
  assert.deepEqual(placed.map((f) => f.placement), [{ bundle: "api", env: "prod", name: "api" }]);
});

test("a placement name applies to its environment only, and --env says which", async () => {
  const cluster = await renamedCluster();
  // No environment: there is no one name to take, and the report says so.
  const all = buildReport(importFacts(plan()), cluster, {}).findings;
  assert.ok(all.some((f) => f.unchecked && /"api" goes by another name in some environment; pass --env/.test(f.reason)));
});

test("two bundles cannot go by one name in the same environment", async () => {
  await assert.rejects(renamedCluster({ rowName: "caller" }), /bundles "caller" and "api" are both called "caller" in env "prod"\. A name means one bundle there/);
});

test("a constructed placement takes no name: cloister names it after the bundle", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const toml = draftCluster(importFacts(plan()), { env: "prod" }).toml.replace('env = "prod"\nkind = "kubernetes"\n', 'env = "compose"\nkind = "compose"\nname = "other"\n');
  await assert.rejects(parseTomlToCluster(toml), /kind "compose" is constructed by cloister and named after the bundle; it takes no `name`/);
});

test("a placement's name survives the round trip through cluster.toml", async () => {
  const { clusterToToml } = await import("../../lib/cluster/cluster-to-toml.mjs");
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const cluster = await renamedCluster();
  const again = await parseTomlToCluster(clusterToToml(cluster));
  assert.equal(again.bundles.find((b) => b.name === "api").placements.find((p) => p.env === "prod").name, "server");
});

// ── the plan-check Action's fixtures (test/e2e/plan-check) ──────────────────

const planCheck = (rel) => here(`../../../test/e2e/plan-check/${rel}`);
/**
 * `cloister inspect` with `args` on an untracked copy of the sample plan, as
 * the plan-check-action CI job runs it (cloister refuses a plan git tracks):
 * the exit code, and what it printed to stdout and stderr.
 */
async function inspectSample(args) {
  const dir = mkdtempSync(join(tmpdir(), "plan-check-"));
  try {
    const copy = join(dir, "plan.json");
    writeFileSync(copy, readFileSync(here("../../../test/fixtures/terraform/kubernetes-plan.show.json")));
    let out = "";
    let err = "";
    const code = await inspectMain(["--terraform", copy, ...args], { log: (value) => { out += `${value}\n`; }, errLog: (value) => { err += `${value}\n`; } });
    return { code, out, err };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the plan-check fixtures are what their README says: matches is the sample plan's draft, unedited, undeclared is it without probe's call to server, and a locked check of matches fails", async () => {
  // A change to the sample plan that leaves these behind fails here, and not
  // only in the CI job that runs the Action on them.
  const drafted = await inspectSample(["--draft", "--env", "prod", "--name", "plan-check"]);
  assert.equal(drafted.code, 0, drafted.err);
  const matches = readFileSync(planCheck("matches/cluster.toml"), "utf8");
  assert.equal(matches, drafted.out, "test/e2e/plan-check/matches/cluster.toml is not the sample plan's draft: draft it again (its README says how), and make the same change to undeclared/");
  const file = parseToml(matches);
  const probe = file.bundles.find((b) => b.name === "probe");
  probe.external.env = probe.external.env.filter((row) => row.name !== "SERVER_URL");
  file.connections = file.connections.filter((c) => !(c.from === "probe" && c.name === "server"));
  assert.deepEqual(parseToml(readFileSync(planCheck("undeclared/cluster.toml"), "utf8")), file);

  // And each check ends as the job requires.
  const passed = await inspectSample(["--dir", planCheck("matches"), "--env", "prod", "--fail-on", "undeclared,contradicted"]);
  assert.deepEqual([passed.code, passed.err], [0, ""]);
  const failed = await inspectSample(["--dir", planCheck("undeclared"), "--env", "prod", "--fail-on", "undeclared,contradicted"]);
  assert.deepEqual([failed.code, failed.err], [3, "cloister inspect: 2 undeclared (--fail-on undeclared,contradicted)\n"]);
  const locked = await inspectSample(["--dir", planCheck("matches"), "--env", "prod", "--fail-on", "undeclared,contradicted", "--locked"]);
  assert.deepEqual([locked.code, locked.err], [3, "cloister inspect: 3 contradicted (--fail-on undeclared,contradicted)\n"]);
});
