// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An object written as `kubernetes_manifest` is read like the same object
// written as the provider's typed resource (ADR-0073, amendment of
// 2026-11-23).
//
// The plan fixture is written once, as typed resources. Every test here
// rewrites it as manifests (`asManifests`), so both forms are always the same
// plan, and a difference between their reports is a difference in reading.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { objectMetaDocument, projectObjectMeta, projectObjectSpec, readCrds, renderSpec } from "../../lib/facts/object-spec.mjs";
import { OBJECT_SOURCES } from "../../../gen/facts-sources.mjs";
import { KNATIVE_SERVING_SPEC, KUBERNETES_API_SPEC, KUBERNETES_MAPPING, KUBERNETES_OBJECT_META, KUBERNETES_OBJECT_SPECS, KUBERNETES_SPEC } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, sectionsOf } from "../../lib/facts/report.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));

/**
 * The source a reproducibility check reads, named by `variable`. Without it
 * the check skips, except under FACTS_SOURCES_REQUIRED=1 (gen/facts-sources.mjs
 * --check, which CI's facts-checked job runs), where it fails.
 */
function sourceOf(t, variable, what) {
  const value = process.env[variable];
  if (value) return value;
  if (process.env.FACTS_SOURCES_REQUIRED === "1") assert.fail(`FACTS_SOURCES_REQUIRED=1 and ${variable} is not set: it names ${what}`);
  t.skip(`set ${variable} to ${what} to check the projection byte for byte (node gen/facts-sources.mjs fetches it)`);
  return undefined;
}
const plan = () => JSON.parse(readFileSync(here("../../../test/fixtures/terraform/kubernetes-plan.show.json"), "utf8"));
const resourcesOf = (doc) => doc.planned_values.root_module.resources;
const configOf = (doc) => doc.configuration.root_module.resources;

// ── the same plan, written as manifests ─────────────────────────────────────

const KINDS = {
  kubernetes_deployment_v1: ["apps/v1", "Deployment"],
  kubernetes_job_v1: ["batch/v1", "Job"],
  kubernetes_service_v1: ["v1", "Service"],
  kubernetes_namespace_v1: ["v1", "Namespace"],
};
const one = (x) => (Array.isArray(x) ? x[0] : x);

/** The object a typed resource describes, as Kubernetes writes it. Which secret a variable is read from is in its configuration alone. */
function objectOf(resource, configured) {
  const [apiVersion, kind] = KINDS[resource.type];
  const values = resource.values;
  const meta = one(values.metadata);
  const object = { apiVersion, kind, metadata: { name: meta.name, ...(meta.namespace ? { namespace: meta.namespace } : {}) } };
  const spec = one(values.spec);
  if (kind === "Service") {
    object.spec = { type: spec.type, selector: spec.selector };
  } else if (spec?.template) {
    const template = one(spec.template);
    const pod = one(template.spec);
    const rows = one(one(one(configured.spec).template).spec).container;
    object.spec = {
      template: {
        metadata: { labels: one(template.metadata).labels },
        spec: {
          containers: pod.container.map((c, i) => ({
            name: c.name,
            image: c.image,
            ...(c.args ? { args: c.args } : {}),
            ...(c.command ? { command: c.command } : {}),
            env: c.env.map((e) => {
              const ref = one(one(rows[i].env.find((row) => row.name.constant_value === e.name).value_from)?.secret_key_ref);
              return {
                name: e.name,
                ...(e.value !== null ? { value: e.value } : {}),
                ...(ref ? { valueFrom: { secretKeyRef: { name: ref.name.constant_value, key: ref.key.constant_value } } } : {}),
              };
            }),
            ports: c.port.map((p) => ({ name: p.name, containerPort: p.container_port })),
            ...(one(c.resources)?.limits ? { resources: { limits: one(c.resources).limits } } : {}),
          })),
        },
      },
    };
  }
  return object;
}

/** `kubernetes_deployment_v1.caller` → `kubernetes_manifest.deployment_caller`. */
function manifestAddress(address) {
  const [type, name] = address.split(".");
  return `kubernetes_manifest.${type.replace(/^kubernetes_/, "").replace(/_v1$/, "")}_${name}`;
}

/** Every reference string in an expression tree. */
function referencesIn(node) {
  if (Array.isArray(node)) return node.flatMap(referencesIn);
  if (!node || typeof node !== "object") return [];
  return [...(Array.isArray(node.references) ? node.references : []), ...Object.entries(node).filter(([k]) => k !== "references").flatMap(([, v]) => referencesIn(v))];
}

/** Rewrite every reference into a renamed resource, in place. */
function renameReferences(node, renamed) {
  if (Array.isArray(node)) { node.forEach((n) => renameReferences(n, renamed)); return; }
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.references)) {
    node.references = node.references.map((ref) => {
      for (const [from, to] of renamed) if (ref === from || ref.startsWith(`${from}.`)) return to + ref.slice(from.length);
      return ref;
    });
  }
  for (const [key, value] of Object.entries(node)) if (key !== "references") renameReferences(value, renamed);
}

/**
 * The plan with the typed resources at `addresses` (all of them by default)
 * written as `kubernetes_manifest`: the object in `manifest`, and one
 * expression that takes from what the typed resource took from.
 */
function asManifests(doc, addresses = resourcesOf(doc).filter((r) => KINDS[r.type]).map((r) => r.address)) {
  const renamed = new Map(addresses.map((a) => [a, manifestAddress(a)]));
  for (const [i, r] of resourcesOf(doc).entries()) {
    if (!renamed.has(r.address)) continue;
    const address = renamed.get(r.address);
    resourcesOf(doc)[i] = {
      address, mode: "managed", type: "kubernetes_manifest", name: address.split(".")[1], provider_name: r.provider_name,
      schema_version: 1, values: { manifest: objectOf(r, manifestConfigOf(doc, r.address).expressions) }, sensitive_values: { manifest: {} },
    };
  }
  for (const r of configOf(doc)) if (!renamed.has(r.address)) renameReferences(r.expressions, renamed);
  for (const [i, r] of configOf(doc).entries()) {
    if (!renamed.has(r.address)) continue;
    const address = renamed.get(r.address);
    const takes = [...new Set(referencesIn(r.expressions))].map((ref) => {
      for (const [from, to] of renamed) if (ref === from || ref.startsWith(`${from}.`)) return to + ref.slice(from.length);
      return ref;
    });
    configOf(doc)[i] = {
      address, mode: "managed", type: "kubernetes_manifest", name: address.split(".")[1], provider_config_key: r.provider_config_key,
      expressions: { manifest: takes.length ? { references: takes } : {} },
    };
  }
  // The typed fixture knows every value these read before apply, and so does
  // each manifest written from it: the changes of the typed resources go, and
  // each manifest is given one that knows every value.
  return withChanges(doc);
}

const manifestOf = (doc, address) => resourcesOf(doc).find((r) => r.address === address);
const manifestConfigOf = (doc, address) => configOf(doc).find((r) => r.address === address);

/** What the report says about each resource, without the env rows (they have tests of their own). */
function readout(doc) {
  const imported = importFacts(doc);
  return {
    skipped: imported.skipped,
    sections: sectionsOf(imported.facts, imported.kind, { withRun: true })
      .map((s) => ({
        title: s.title,
        resources: s.resources
          .map((r) => ({
            name: r.name,
            attrs: r.attrs,
            dials: r.dials,
            bundle: r.bundle && {
              placement: r.bundle.placement, runs: r.bundle.runs, image: r.bundle.image, ports: r.bundle.ports,
              exposure: r.bundle.exposure, args: r.bundle.run.args, command: r.bundle.run.command,
            },
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => a.title.localeCompare(b.title)),
  };
}

const workload = (doc, name, section) => {
  const imported = importFacts(doc);
  return sectionsOf(imported.facts, imported.kind, { withRun: true }).find((s) => s.title === section)?.resources.find((r) => r.name === name);
};
const envOf = (doc, name, section) => Object.fromEntries(workload(doc, name, section).bundle.run.env.map((e) => [e.name, e]));

// ── the same plan reads the same ─────────────────────────────────────────────

test("a plan written as manifests reports what the same plan written as typed resources reports", () => {
  const typed = readout(plan());
  const manifests = readout(asManifests(plan()));
  assert.deepEqual(manifests.skipped, {}, "a manifest was not read");
  assert.deepEqual(manifests, typed);
  // Not vacuous: the plan has a Deployment dialling a Service, a Job, and a Namespace.
  assert.deepEqual(typed.sections.map((s) => s.title), ["Kubernetes deployments", "Kubernetes jobs", "Kubernetes namespaces", "Kubernetes services"]);
  assert.ok(typed.sections.find((s) => s.title === "Kubernetes deployments").resources.some((r) => r.dials.length > 0));
});

test("each half of the plan may be written either way: a Service stands for a workload written the other way", () => {
  const typed = readout(plan());
  for (const addresses of [
    ["kubernetes_service_v1.server"],
    ["kubernetes_deployment_v1.server"],
    ["kubernetes_deployment_v1.caller", "kubernetes_job_v1.probe"],
    ["kubernetes_namespace_v1.shop", "kubernetes_service_v1.server", "kubernetes_job_v1.probe"],
  ]) {
    assert.deepEqual(readout(asManifests(plan(), addresses)), typed, addresses.join(", "));
  }
});

test("the findings against cluster.toml are the same, whichever way the plan is written", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const cluster = await parseTomlToCluster(draftCluster(importFacts(plan()), { env: "prod" }).toml);
  const findings = (doc) => buildReport(importFacts(doc), cluster, { env: "prod" }).findings.map((f) => JSON.stringify(f)).sort();
  const typed = findings(plan());
  assert.ok(typed.length >= 2);
  assert.deepEqual(findings(asManifests(plan())), typed);
});

test("a limit a manifest gives as a number is not read as one exact quantity: unknown against the bundle, and not drafted", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  // `cpu = 1` in a manifest's HCL is a number in the plan, not text, and a
  // quantity is read only from its text (ADR-0088 §5).
  const doc = asManifests(plan());
  manifestOf(doc, "kubernetes_manifest.deployment_server").values.manifest.spec.template.spec.containers[0].resources.limits.cpu = 1;
  const cpu = async (cluster) => buildReport(importFacts(doc), await parseTomlToCluster(cluster), { env: "prod" }).findings.filter((f) => f.value?.field === "limit" && f.value.name === "cpu").map((f) => [f.kind, f.reason]);
  assert.deepEqual(await cpu(draftCluster(importFacts(plan()), { env: "prod" }).toml), [
    ["unknown", "the workload gives its cpu limit as a number, which is not read exactly: a quantity is read from its text, so write it as a string"],
  ]);
  const { toml, notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.match(toml, /\[bundles\.external\.limits\]\nmemory = "512Mi"\n/);
  assert.ok(notes.includes('"server": its cpu limit is given as a number, which is not read exactly, and is not drafted: a quantity is read from its text, so write it as a string'), notes.join("\n"));
  // Not drafted, it is still said: the workload states one.
  assert.deepEqual(await cpu(toml), [["undeclared", "the workload states a cpu limit, and the bundle declares none"]]);
  // Nor is a value that is neither text nor a number, and it is not called one.
  manifestOf(doc, "kubernetes_manifest.deployment_server").values.manifest.spec.template.spec.containers[0].resources.limits.cpu = { amount: 1 };
  assert.ok(draftCluster(importFacts(doc), { env: "prod" }).notes.includes('"server": its cpu limit is given as a value that is not text, which is not read exactly, and is not drafted: a quantity is read from its text, so write it as a string'));
});

// ── a value is read in the type the cluster is given it in ───────────────────

// What OpenTofu 1.10.7 and the provider's 2.38.0 rendered of
// kubernetes-manifest.tf with a cluster: a plan, and the state after it.
// `manifest` keeps what the configuration writes, and `object`, the
// provider's own copy, has what the cluster is given.
const recorded = (kind) => JSON.parse(readFileSync(here(`../../../test/fixtures/terraform/kubernetes-manifest-${kind}.show.json`), "utf8"));

// The like for the server of the plan above: written in another type than
// Kubernetes takes, and as the cluster is given it.
const WRITTEN = {
  command: ["/agnhost", 2],
  args: ["serve", 8080, 1234567890123, 1.5, true],
  env: [{ name: "PORT", value: 8080 }, { name: "VERBOSE", value: false }, { name: "LISTEN", value: ":$(PORT)" }],
  ports: "8080",
  cpu: 1,
  version: 2,
};
const GIVEN = {
  command: ["/agnhost", "2"],
  args: ["serve", "8080", "1.23456789e+12", "1.5", "true"],
  env: [{ name: "PORT", value: "8080" }, { name: "VERBOSE", value: "false" }, { name: "LISTEN", value: ":$(PORT)" }],
  ports: 8080,
  cpu: "1",
  version: "2",
};
const containerIn = (object) => object.spec.template.spec.containers[0];
/** Puts `values` into a workload, or a Service's selector. */
const put = ({ command, args, env, ports, cpu, version }) => (object) => {
  if (object.kind === "Service" && object.apiVersion === "v1") { object.spec.selector.version = version; return; }
  const container = containerIn(object);
  Object.assign(container, structuredClone({ command, args, env }));
  container.ports[0].containerPort = ports;
  container.resources.limits.cpu = cpu;
  object.spec.template.metadata.labels.version = version;
};
/** `doc` with `written` made to the manifests at `addresses`, and a copy of each with `given` made to it, where there is one. */
function rewritten(doc, addresses, written, given) {
  for (const address of addresses) {
    const { values } = manifestOf(doc, address);
    if (given) values.object = structuredClone(values.manifest);
    written(values.manifest);
    given?.(values.object);
  }
  return doc;
}
const SERVER = "kubernetes_manifest.deployment_server";
const SERVICE = "kubernetes_manifest.service_server";
function asState(doc) {
  const { planned_values: values, configuration: _configuration, ...state } = doc;
  return { ...state, values };
}

test("a value in a manifest is read as the cluster is given it, in the type that its provider's copy of the object has", () => {
  const SENSITIVE = { unknown: "its value is marked sensitive and was not read" };
  for (const [kind, later] of [["plan", { unknown: "its value is known only after apply and was not read" }], ["state", { text: "after-apply" }]]) {
    const doc = recorded(kind);
    const read = (name, section) => {
      const { dials, bundle: { run, ports, limits } } = workload(doc, name, section);
      return { args: run.args, env: Object.fromEntries(run.shown.rows), ports: ports.map((p) => p.port), limits: limits.stated, dials: dials.map((d) => d.to) };
    };
    assert.deepEqual(read("server", "Kubernetes deployments"), {
      args: ["pause", "8080", "1.23456789e+12", "1.5", "true"],
      env: { PORT: { text: "8080" }, VERBOSE: { text: "false" }, PIN: SENSITIVE, LATER: later },
      ports: [8080], limits: { cpu: "1", memory: "512Mi" }, dials: [],
    }, kind);
    assert.deepEqual(read("site", "Knative services"), { args: ["pause", "3000"], env: { WORKERS: { text: "4" } }, ports: [3000], limits: { cpu: "1" }, dials: [] }, kind);
    // A selector's number is the label's text, so the Service stands for the server.
    assert.deepEqual(read("probe", "Kubernetes jobs"), { args: ["pause", "2", "--next=http://server.shop.svc.cluster.local:80"], env: {}, ports: [], limits: {}, dials: ["server"] }, kind);
    // Each is written in another type, and the value marked sensitive is in the copy with no marker.
    const { values, sensitive_values: marks } = (doc.planned_values ?? doc.values).root_module.resources.find((r) => r.address === "kubernetes_manifest.server");
    assert.deepEqual(containerIn(values.manifest).args, ["pause", 8080, 1234567890123, 1.5, true]);
    assert.deepEqual([containerIn(marks.manifest).env[2].value, containerIn(values.object).env[2].value, containerIn(marks.object).env[2].value], [true, "190045", undefined]);
  }
});

test("a value that is not of the type meant, and that no copy shows, is said and never read as one that is not there", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const declared = await parseTomlToCluster(draftCluster(importFacts(rewritten(asManifests(plan()), [SERVER, SERVICE], put(GIVEN))), { env: "prod" }).toml);
  const doc = rewritten(asManifests(plan()), [SERVER, SERVICE], put(WRITTEN));
  const found = buildReport(importFacts(doc), declared, { env: "prod" }).findings.filter((f) => f.value?.bundle === "server" && f.kind !== "evidenced");
  const ITEM = "given with an item that is not text";
  const VALUE = "its value is given as something other than text and was not read";
  const PORT = "given as something other than a whole number and was not read";
  const QUANTITY = "a quantity is read from its text, so write it as a string";
  assert.deepEqual(found.map((f) => [f.kind, f.value.field, f.value.name, f.reason]), [
    ["unknown", "command", "", `its command is ${ITEM}, and its arguments are ${ITEM}, so what it is started with is not known`],
    ["unknown", "env", "PORT", VALUE],
    ["unknown", "env", "VERBOSE", VALUE],
    ["unknown", "env", "LISTEN", `kubelet expands $(PORT) in it, and the value of PORT is not shown (${VALUE})`],
    ["unknown", "port", "http", `a port the workload declares is ${PORT}`],
    ["unknown", "limit", "cpu", `the workload gives its cpu limit as a number, which is not read exactly: ${QUANTITY}`],
  ]);
  const { toml, notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.deepEqual(notes.filter((n) => n.startsWith('"server": ')), [
    `"server": its command and args are ${ITEM} and were not read, so neither entryPoint nor args is drafted; add them by hand`,
    `"server": its cpu limit is given as a number, which is not read exactly, and is not drafted: ${QUANTITY}`,
    `"server": a port it declares is ${PORT}; no port is assumed in its place`,
    `"server": env PORT and VERBOSE are not drafted. Of each: ${VALUE}`,
    `"server": env LISTEN is not drafted: kubelet expands $(PORT) in it, and the value of PORT is not shown (${VALUE})`,
  ]);
  const server = (await parseTomlToCluster(toml)).bundles.find((b) => b.name === "server");
  assert.deepEqual([server.kind.external.entryPoint, server.kind.external.args, server.kind.external.env, server.ports], ["", [], [], []]);

  // A port that Knative gives a Service with none is not this one's.
  const knative = withKnativeServer((o) => { containerIn(o).ports[0].containerPort = "3000"; });
  assert.deepEqual(workload(knative, "server", "Knative services").bundle.ports, []);
  assert.ok(draftCluster(importFacts(knative), { env: "prod" }).notes.includes(`"server": a port it declares is ${PORT}; no port is assumed in its place`));

  // A variable with no value here, and a port with no number, are not values of another type.
  const bare = rewritten(asManifests(plan()), [SERVER], (o) => { Object.assign(containerIn(o), { env: [{ name: "FROM", valueFrom: { configMapKeyRef: { name: "c", key: "k" } } }], ports: [{ name: "http" }] }); });
  const { bundle } = workload(bare, "server", "Kubernetes deployments");
  assert.deepEqual([...bundle.run.shown.rows], [["FROM", { unknown: "its value is taken from something cloister does not read, such as a ConfigMap or a field of the pod" }]]);
  assert.deepEqual([bundle.ports, bundle.portsWithheld], [[], undefined]);

  // A null in a list stays in the plan, in the copy too.
  const none = rewritten(asManifests(plan()), [SERVER], put({ ...GIVEN, args: ["serve", null] }), () => {});
  assert.equal(workload(none, "server", "Kubernetes deployments").bundle.run.argsWithheld, ITEM);
});

test("an address among a workload's arguments is an edge, though one of them is not text", () => {
  const doc = rewritten(asManifests(plan()), ["kubernetes_manifest.job_probe"], (o) => { Object.assign(containerIn(o), { env: [], args: [3, "--next=http://server.shop.svc.cluster.local:80"] }); });
  assert.deepEqual(workload(doc, "probe", "Kubernetes jobs").dials.map((d) => [d.to, d.by, d.where]), [["server", "address", "args"]]);
});

test("a selector with a value that is not text stands for no workload without it", () => {
  const stands = (written, given) => {
    const doc = rewritten(asManifests(plan()), [SERVICE], written, given);
    return workload(doc, "probe", "Kubernetes jobs").dials.map((d) => d.to);
  };
  // The server has no such label, so the Service selects none of its pods.
  assert.deepEqual(stands(put({ version: 2 })), []);
  assert.deepEqual(stands(put({ version: 2 }), put({ version: "2" })), []);
  // A null is no value: the provider's copy has no such key.
  assert.deepEqual(stands(put({ version: null })), ["server"]);
  // And where both are written as one number, they are one text.
  assert.deepEqual(workload(rewritten(asManifests(plan()), [SERVER, SERVICE], put(WRITTEN)), "probe", "Kubernetes jobs").dials.map((d) => d.to), ["server"]);
});

test("what a manifest marks sensitive is not read from its copy, and nor is what the copy marks", () => {
  const PIN = "190045";
  const env = (pin) => (o) => { containerIn(o).env = [{ name: "PIN", value: pin }]; };
  const at = (mark) => ({ spec: { template: { spec: { containers: [{ env: [{ value: mark }] }] } } } });
  const read = (mark) => {
    const doc = rewritten(asManifests(plan()), [SERVER], env(Number(PIN)), env(PIN));
    mark(manifestOf(doc, SERVER).sensitive_values, doc.resource_changes.find((c) => c.address === SERVER).change.after_unknown);
    const imported = importFacts(doc);
    const { toml, notes } = draftCluster(imported, { env: "prod" });
    assert.ok(!JSON.stringify(sectionsOf(imported.facts, imported.kind)).includes(PIN), "the report has the value");
    const [[, { text, unknown }]] = workload(doc, "server", "Kubernetes deployments").bundle.run.shown.rows;
    assert.equal(toml.includes(PIN), text === PIN, notes.join("\n"));
    return text ?? unknown;
  };
  assert.equal(read(() => {}), PIN);
  // OpenTofu marks a sensitive value in `manifest`, and not its copy in `object`.
  assert.equal(read((sensitive) => { sensitive.manifest = at(true); }), "its value is marked sensitive and was not read");
  const WRITTEN_SO = "its value is given as something other than text and was not read";
  const containers = (marks) => ({ spec: { template: { spec: { containers: marks } } } });
  for (const mark of [at(true), true, { spec: true }, "true", containers([]), containers({ 0: {} }), { spec: [{}] }]) {
    assert.equal(read((sensitive) => { sensitive.object = mark; }), WRITTEN_SO, JSON.stringify(mark));
  }
  assert.equal(read((_sensitive, unknown) => { unknown.object = at(true); }), WRITTEN_SO);
  // A marker that says nothing is marked keeps nothing from being read.
  for (const mark of [false, {}, at(false), containers([false])]) assert.equal(read((sensitive) => { sensitive.object = mark; }), PIN, JSON.stringify(mark));
});

test("of two ports not read, the reason is the one that says the most", () => {
  const TYPE = "given as something other than a whole number";
  const why = (ports, mark) => {
    const doc = rewritten(asManifests(plan()), [SERVER], (o) => { containerIn(o).ports = ports.map((containerPort) => ({ containerPort })); });
    mark(manifestOf(doc, SERVER).sensitive_values, doc.resource_changes.find((c) => c.address === SERVER).change.after_unknown, (ports_) => ({ spec: { template: { spec: { containers: [{ ports: ports_ }] } } } }));
    return workload(doc, "server", "Kubernetes deployments").bundle.portsWithheld;
  };
  assert.equal(why(["8080", 8081], () => {}), TYPE);
  for (const [ports, marks] of [[["8080", 8081], [{}, { containerPort: true }]], [[8081, "8080"], [{ containerPort: true }, {}]]]) {
    assert.equal(why(ports, (sensitive, _unknown, at) => { sensitive.manifest = at(marks); }), "marked sensitive");
    assert.equal(why(ports, (_sensitive, unknown, at) => { unknown.manifest = at(marks); }), TYPE);
  }
  assert.equal(why([8080, 8081], (_sensitive, unknown, at) => { unknown.manifest = at([{}, { containerPort: true }]); }), "known only after apply");
});

test("a state's copy is read only where the same item stands in it", () => {
  // The cluster answers with what it has, which someone may have changed.
  const read = (given) => {
    const doc = asState(rewritten(asManifests(plan()), [SERVER], put(WRITTEN), (o) => { put(GIVEN)(o); given(containerIn(o)); }));
    const { run, ports, limits } = workload(doc, "server", "Kubernetes deployments").bundle;
    return { args: run.argsWithheld ?? run.args, port: run.shown.rows.get("PORT").text, ports: ports.map((p) => p.port), limits: limits.stated };
  };
  const all = { args: GIVEN.args, port: "8080", ports: [8080], limits: { cpu: "1", memory: "512Mi" } };
  const ITEM = "given with an item that is not text";
  assert.deepEqual(read(() => {}), all);
  assert.deepEqual(read((c) => { c.env = [c.env[1], c.env[0], c.env[2]]; }), { ...all, port: undefined });
  assert.deepEqual(read((c) => { c.env = c.env.slice(0, 2); }), { ...all, port: undefined });
  assert.deepEqual(read((c) => { c.args = ["8080", "serve", ...c.args.slice(2)]; }), { ...all, args: ITEM });
  assert.deepEqual(read((c) => { c.args = [...c.args, "--more"]; }), { ...all, args: ITEM });
  assert.deepEqual(read((c) => { c.ports = undefined; }), { ...all, ports: [] });
  // Another container's are not this one's.
  assert.deepEqual(read((c) => { c.name = "another"; }), { args: ITEM, port: undefined, ports: [], limits: { cpu: 1, memory: "512Mi" } });
  // A number that someone changed there is read as the cluster has it.
  assert.deepEqual(read((c) => { c.env[0].value = "9090"; }), { ...all, port: "9090" });
  // A text stays as it is written, whatever text the cluster has for it.
  assert.deepEqual(read((c) => { c.resources.limits.memory = "536870912"; }), all);
  // And what the manifest leaves to the cluster is not read from its answer.
  const unstated = asState(rewritten(asManifests(plan()), [SERVER], (o) => { o.metadata.namespace = null; }, (o) => { o.metadata.namespace = "default"; }));
  assert.deepEqual(workload(unstated, "server", "Kubernetes deployments").attrs, { "metadata.namespace": "" });
});

// ── env: a value is what the configuration says it is, or unknown ───────────

test("a secret reference and a workload's address are drafted from a manifest as they are from a typed resource", () => {
  const env = envOf(asManifests(plan()), "caller", "Kubernetes deployments");
  // The object is one expression, which takes from the Service: whether the
  // secret's name is written out in it is not said.
  assert.deepEqual(env.DB_PASSWORD, { name: "DB_PASSWORD", kind: "secret", secret: "db-password", version: "latest", written: false });
  assert.deepEqual([env.SERVER_URL.kind, env.SERVER_URL.to], ["workload", "server"]);
});

test("a manifest's value is a constant only when its expression takes from nothing", () => {
  const address = "kubernetes_manifest.deployment_caller";
  // The fixture's caller takes SERVER_URL from the Service. Which of its
  // values that reached is not written, so LOG_LEVEL is not drafted.
  const takes = asManifests(plan());
  const unknown = envOf(takes, "caller", "Kubernetes deployments").LOG_LEVEL;
  assert.equal(unknown.kind, "unknown");
  assert.deepEqual(unknown.from, ["kubernetes_manifest.service_server"]);
  const { toml, notes } = draftCluster(importFacts(takes), { env: "prod" });
  assert.ok(!/name = "LOG_LEVEL"/.test(toml), "a value of unknown origin was drafted");
  assert.ok(notes.some((n) => n.includes("env LOG_LEVEL is not drafted: its value is written in an object that takes values from kubernetes_manifest.service_server")));

  // An expression that takes from nothing: every value is the source's own text.
  const literal = asManifests(plan());
  manifestConfigOf(literal, address).expressions.manifest = {};
  assert.deepEqual(envOf(literal, "caller", "Kubernetes deployments").LOG_LEVEL, { name: "LOG_LEVEL", kind: "constant", value: "info" });
  assert.match(draftCluster(importFacts(literal), { env: "prod" }).toml, /name = "LOG_LEVEL"\nvalue = "info"/);

  // A variable is named, never copied.
  const variable = asManifests(plan());
  manifestConfigOf(variable, address).expressions.manifest = { references: ["var.log_level"] };
  assert.deepEqual(envOf(variable, "caller", "Kubernetes deployments").LOG_LEVEL, { name: "LOG_LEVEL", kind: "unknown", from: ["var.log_level"], why: "its value is written in an object that takes values from var.log_level, and the configuration does not say which of them, if any, it came from" });

  // No configuration for it (a state document): nothing says where any value came from.
  const state = asManifests(plan());
  delete state.configuration;
  state.values = state.planned_values;
  delete state.planned_values;
  const stateEnv = envOf(state, "caller", "Kubernetes deployments");
  assert.deepEqual(stateEnv.LOG_LEVEL, { name: "LOG_LEVEL", kind: "unknown", from: [], why: "its value is written in an object that takes values from something these inputs do not show, and the configuration does not say which of them, if any, it came from" });
  assert.equal(stateEnv.DB_PASSWORD.kind, "secret");
});

test("a withheld env list is said in the draft, for a manifest as for a typed resource", () => {
  const doc = asManifests(plan());
  manifestOf(doc, "kubernetes_manifest.deployment_caller").sensitive_values.manifest = { spec: { template: { spec: { containers: [{ env: true }] } } } };
  const { notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.ok(notes.some((n) => n.startsWith('"caller": its env is marked sensitive and was not read')), notes.join("\n"));
});

// ── what the configuration cannot say is not guessed ────────────────────────

test("a manifest's configuration references are not read as edges: where in the object they sit is not written", async () => {
  // SERVER_URL's value is unknown until apply, so only the configuration
  // could say the caller uses the Service. For a typed resource it does, by
  // the block the reference is written in. For a manifest it cannot.
  // A plan leaves such a value out, and its change marks it (ADR-0073,
  // amendment of 2026-12-04).
  const typed = plan();
  delete resourcesOf(typed).find((r) => r.address === "kubernetes_deployment_v1.caller").values.spec[0].template[0].spec[0].container[0].env[0].value;
  typed.resource_changes.find((c) => c.address === "kubernetes_deployment_v1.caller").change.after_unknown.spec[0].template[0].spec[0].container[0].env[0].value = true;
  assert.deepEqual(workload(typed, "caller", "Kubernetes deployments").dials.map((d) => [d.to, d.by]), [["server", "configuration"]]);

  const doc = asManifests(plan());
  const containers = manifestOf(doc, "kubernetes_manifest.deployment_caller").values.manifest.spec.template.spec.containers;
  delete containers[0].env[0].value;
  // A list in an object held whole has a marker per element, as any list does.
  doc.resource_changes.find((c) => c.address === "kubernetes_manifest.deployment_caller").change.after_unknown = {
    manifest: { spec: { template: { spec: { containers: containers.map((c, i) => (i === 0 ? { env: c.env.map((_, j) => (j === 0 ? { value: true } : {})) } : {})) } } } },
  };
  assert.ok(manifestConfigOf(doc, "kubernetes_manifest.deployment_caller").expressions.manifest.references.includes("kubernetes_manifest.service_server"));
  assert.deepEqual(workload(doc, "caller", "Kubernetes deployments").dials, []);
  // A declared connection is then unknown, with the reason, never evidenced by a guess.
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const cluster = await parseTomlToCluster(draftCluster(importFacts(plan()), { env: "prod" }).toml);
  const caller = buildReport(importFacts(doc), cluster, { env: "prod" }).findings.find((f) => f.connection?.from === "caller");
  assert.equal(caller.kind, "unknown");
  // And it says why nothing was found: the value is not in the plan yet.
  assert.equal(caller.reason, 'nothing "caller" is started with names "server" in these inputs; its env is known only after apply and was not read');
  const { notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.ok(notes.includes('"caller": env SERVER_URL is not drafted: its value is known only after apply and was not read'), notes.join("\n"));
  assert.ok(notes.includes('"caller": its env is known only after apply and was not read; an edge that is only in it is missing below'), notes.join("\n"));
});

test("a kind no entry reads is named on the Not read line, and an object whose kind cannot be read is counted as such", () => {
  const doc = plan();
  const add = (name, manifest, sensitive = {}) => {
    resourcesOf(doc).push({
      address: `kubernetes_manifest.${name}`, mode: "managed", type: "kubernetes_manifest", name, values: manifest === undefined ? {} : { manifest }, sensitive_values: sensitive,
    });
    withChanges(doc);
  };
  add("ingress", { apiVersion: "networking.k8s.io/v1", kind: "Ingress", metadata: { name: "web", namespace: "shop" } });
  add("ingress_two", { apiVersion: "networking.k8s.io/v1", kind: "Ingress", metadata: { name: "api", namespace: "shop" } });
  add("no_kind", { apiVersion: "v1", metadata: { name: "x" } });
  add("no_object", undefined);
  add("list", [{ apiVersion: "v1", kind: "Service" }]);
  add("spaced", { apiVersion: "v1", kind: "Service Account" });
  add("kind_sensitive", { apiVersion: "v1", kind: "Service", metadata: { name: "x" } }, { manifest: { kind: true } });
  add("all_sensitive", { apiVersion: "v1", kind: "Service", metadata: { name: "x" } }, { manifest: true });
  const { skipped, facts } = importFacts(doc);
  assert.deepEqual(skipped, {
    "kubernetes_manifest networking.k8s.io/v1 Ingress": 2,
    "kubernetes_manifest (kind not stated)": 6,
  });
  assert.ok(!facts.some((f) => f.address.startsWith("kubernetes_manifest.")), "an unread object produced a fact");
  // The draft says the same, so a draft is never taken for the whole plan.
  const { notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.ok(notes.includes("2 kubernetes_manifest networking.k8s.io/v1 Ingress resources were not read: no mapping describes that type"));
});

test("a marker on a parent object withholds everything under it", () => {
  // Walking on under a `true` finds no marker and would read the value as
  // public. The walk stops at the marker.
  const doc = asManifests(plan());
  manifestOf(doc, "kubernetes_manifest.deployment_server").sensitive_values.manifest = { spec: true };
  const server = workload(doc, "server", "Kubernetes deployments");
  assert.equal(server.bundle.image, "");
  assert.deepEqual(server.bundle.ports, []);
  assert.deepEqual(server.attrs, { "metadata.namespace": "shop" }, "what is outside the marked parent is still read");
  // Its pod labels are under the marker too, so the Service stands for nothing.
  assert.deepEqual(workload(doc, "probe", "Kubernetes jobs").dials, []);

  // The same for a field read through a nested object in a row.
  const secret = asManifests(plan());
  manifestOf(secret, "kubernetes_manifest.deployment_caller").sensitive_values.manifest = {
    spec: { template: { spec: { containers: [{ env: [{}, {}, { valueFrom: true }] }] } } },
  };
  const env = envOf(secret, "caller", "Kubernetes deployments");
  assert.notEqual(env.DB_PASSWORD.kind, "secret");
  assert.equal(env.SERVER_URL.kind, "workload");
});

// ── the mapping is held to both schemas ──────────────────────────────────────

const HELD = "kubernetes_manifest apps/v1 Deployment";
const edited = (change, spec = KUBERNETES_SPEC) => () => {
  const mapping = structuredClone(KUBERNETES_MAPPING);
  const provider = structuredClone(spec);
  change(mapping, provider);
  validateMapping(mapping, provider, KUBERNETES_OBJECT_SPECS);
};

for (const [what, change, message] of [
  ["a path the kind's schema does not have", (m) => { m.types[HELD].read.push("spec.nope"); }, /unknown attribute "kubernetes_manifest apps\/v1 Deployment\.spec\.nope"/],
  ["a provider-shaped path on a kind", (m) => { m.types[HELD].lists[0].path = "spec.template.spec.container"; }, /unknown attribute "kubernetes_manifest apps\/v1 Deployment\.spec\.template\.spec\.container"/],
  ["a kind the API's schema does not define", (m) => { m.types["kubernetes_manifest apps/v1 Nope"] = { name: "metadata.name" }; }, /reads a kind, apps\/v1 Nope, that no object spec defines \(kubernetes, knative-serving\)/],
  ["a kind of a resource no `objects` entry declares", (m) => { m.types["kubernetes_other apps/v1 Deployment"] = { name: "metadata.name" }; }, /names "kubernetes_other", which the mapping does not declare under "objects"/],
  ["a kind named by fewer values than `by` lists", (m) => { m.types["kubernetes_manifest Deployment"] = { name: "metadata.name" }; }, /must name kubernetes_manifest and its apiVersion and kind, one space apart/],
  ["reference attributes on a kind", (m) => { m.types[HELD].referenceAttrs = ["manifest"]; }, /referenceAttrs: an object held whole is one expression, and where a reference sits in it is not written/],
  ["configured rows on a kind", (m) => { m.types[HELD].configLists = [{ path: "spec.template.spec.containers.env", fields: ["name"] }]; }, /configLists: an object held whole has no rows in the configuration/],
  ["an env that names neither configured rows nor a list", (m) => { delete m.types[HELD].report.bundle.env.list; }, /env needs exactly one of "configured" \(a configList\) or "list" \(a list the entry reads\)/],
  ["an env field the list does not read", (m) => { m.types[HELD].report.bundle.env.secret = "valueFrom.configMapKeyRef.name"; }, /env secret "valueFrom\.configMapKeyRef\.name" is not a field of list "env"/],
  ["a holding resource that is also a type", (m) => { m.types.kubernetes_manifest = { name: "manifest" }; }, /kubernetes_manifest is read as the objects it holds, and cannot also be a type/],
  ["a `by` that repeats a field", (m) => { m.objects.kubernetes_manifest.by = ["kind", "kind"]; }, /"by" must list the object's fields that say what it is, each once/],
  ["an unknown key on an `objects` entry", (m) => { m.objects.kubernetes_manifest.guess = true; }, /objects\.kubernetes_manifest has unknown key "guess"/],
  ["a holding attribute the provider does not have", (m) => { m.objects.kubernetes_manifest.attr = "manifests"; }, /unknown attribute "kubernetes_manifest\.manifests"/],
  ["a holding attribute the provider types", (_m, p) => { p.resources.kubernetes_manifest.attributes.manifest.type = "string"; }, /kubernetes_manifest\.manifest is typed by the provider; map its paths, not an object/],
  ["an `objects` entry that names no copy", (m) => { delete m.objects.kubernetes_manifest.given; }, /objects\.kubernetes_manifest needs a "given": another attribute, which has the object as the provider gives it to its API/],
  ["a copy that is the object itself", (m) => { m.objects.kubernetes_manifest.given = "manifest"; }, /objects\.kubernetes_manifest needs a "given": another attribute/],
  ["a copy within an attribute", (m) => { m.objects.kubernetes_manifest.given = "object.spec"; }, /objects\.kubernetes_manifest needs a "given": another attribute/],
  ["a copy the provider does not have", (m) => { m.objects.kubernetes_manifest.given = "objects"; }, /unknown attribute "kubernetes_manifest\.objects"/],
  ["a copy the provider types", (m) => { m.objects.kubernetes_manifest.given = "computed_fields"; }, /kubernetes_manifest\.computed_fields is typed by the provider/],
]) {
  test(`the mapping validator refuses ${what}`, () => {
    assert.throws(edited(change), message);
  });
}

test("a kind that is like a provider type is held to Kubernetes' schema, not the provider's", () => {
  // A Service and a Namespace name what is read exactly as the provider does,
  // so their kinds are `like` the provider's types. Each is still checked
  // against its own schema: a path only the provider has is refused.
  assert.throws(edited((m) => { m.types["kubernetes_manifest v1 Service"].read.push("spec.session_affinity"); }), /unknown attribute "kubernetes_manifest v1 Service\.spec\.session_affinity"/);
  assert.doesNotThrow(edited((m) => { m.types["kubernetes_manifest v1 Service"].read.push("spec.sessionAffinity"); }));
});

// ── the API's schema is projected, not hand-written ─────────────────────────

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const WIDGET_API = {
  components: {
    schemas: {
      "x.Widget": {
        "x-kubernetes-group-version-kind": [{ group: "example.test", version: "v1", kind: "Widget" }],
        type: "object",
        properties: {
          apiVersion: { type: "string" },
          kind: { type: "string" },
          metadata: { allOf: [ref("x.Meta")], description: "a ref with a description, as OpenAPI v3 writes it" },
          spec: ref("x.Spec"),
          status: ref("x.Status"),
        },
      },
      "x.Meta": {
        type: "object",
        properties: {
          name: { type: "string" },
          labels: { type: "object", additionalProperties: { type: "string" } },
          owners: { type: "array", items: ref("x.Owner") },
        },
      },
      "x.Owner": { type: "object", properties: { uid: { type: "string" } } },
      "x.Spec": {
        type: "object",
        properties: {
          port: { "x-kubernetes-int-or-string": true },
          replicas: { type: "integer" },
          paused: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
          items: { type: "array", items: ref("x.Item") },
        },
      },
      "x.Item": { type: "object", properties: { name: { type: "string" }, size: { type: "integer" }, detail: ref("x.Detail") } },
      "x.Detail": { type: "object", properties: { note: { type: "string" } } },
      "x.Status": { type: "object", properties: { ready: { type: "boolean" } } },
    },
  },
};
const WIDGET_MAPPING = {
  provider: "test/x",
  objects: { x_object: { attr: "body", given: "sent", by: ["apiVersion", "kind"] } },
  types: {
    "x_object example.test/v1 Widget": {
      name: "metadata.name",
      read: ["spec.replicas"],
      maps: ["metadata.labels"],
      lists: [{ path: "spec.items", read: ["name", "detail.note"] }],
    },
  },
};

test("a kind's projection holds every value field on a mapped path, and only the nested objects a mapped path walks", () => {
  const spec = projectObjectSpec([WIDGET_API], { api: "test", version: "1.0.0" }, WIDGET_MAPPING);
  const s = (type) => ({ sensitive: false, type });
  assert.deepEqual(spec, {
    api: "test",
    version: "1.0.0",
    objects: {
      "example.test/v1 Widget": {
        attributes: {
          apiVersion: s("string"),
          kind: s("string"),
          metadata: { nesting_mode: "single", sensitive: false, attributes: { labels: s(["map", "string"]), name: s("string") } },
          spec: {
            nesting_mode: "single",
            sensitive: false,
            attributes: {
              items: {
                nesting_mode: "list",
                sensitive: false,
                attributes: {
                  detail: { nesting_mode: "single", sensitive: false, attributes: { note: s("string") } },
                  name: s("string"),
                  size: s("number"),
                },
              },
              paused: s("bool"),
              port: s("dynamic"),
              replicas: s("number"),
              tags: s(["list", "string"]),
            },
          },
        },
      },
    },
  });
  // And the mapping validates against it, as the shipped one does against Kubernetes'.
  const provider = { resources: { x_object: { attributes: { body: s("dynamic"), sent: s("dynamic") } } } };
  assert.doesNotThrow(() => validateMapping(WIDGET_MAPPING, provider, spec));
});

test("a projection holds the kinds its inputs define; inputs that define none, or define one two ways, stop it", () => {
  // A kind these documents do not define belongs to another projection. The
  // validator, which sees every projection, refuses a kind none of them holds.
  const more = structuredClone(WIDGET_MAPPING);
  more.types["x_object example.test/v1 Gadget"] = { name: "metadata.name" };
  const spec = projectObjectSpec([WIDGET_API], { api: "test", version: "1.0.0" }, more);
  assert.deepEqual(Object.keys(spec.objects), ["example.test/v1 Widget"]);
  const provider = { resources: { x_object: { attributes: { body: { sensitive: false, type: "dynamic" }, sent: { sensitive: false, type: "dynamic" } } } } };
  assert.throws(() => validateMapping(more, provider, [spec]), /reads a kind, example\.test\/v1 Gadget, that no object spec defines \(test\)/);
  const none = { ...structuredClone(WIDGET_MAPPING), types: { "x_object example.test/v1 Gadget": { name: "metadata.name" } } };
  assert.throws(() => projectObjectSpec([WIDGET_API], { api: "test", version: "1.0.0" }, none), /the test inputs define no kind the mapping reads/);
  // Every document carries a copy of the kinds it refers to. The copies must agree.
  const other = structuredClone(WIDGET_API);
  other.components.schemas["x.Spec"].properties.replicas = { type: "string" };
  assert.throws(() => projectObjectSpec([WIDGET_API, other], { api: "test", version: "1.0.0" }, WIDGET_MAPPING), /define example\.test\/v1 Widget more than one way/);
  // An identical copy is one definition.
  assert.doesNotThrow(() => projectObjectSpec([WIDGET_API, structuredClone(WIDGET_API)], { api: "test", version: "1.0.0" }, WIDGET_MAPPING));
});

test("the vendored Kubernetes projection is reproducible from Kubernetes' OpenAPI documents", (t) => {
  const dir = sourceOf(t, "FACTS_KUBERNETES_OPENAPI", `a directory holding Kubernetes ${KUBERNETES_API_SPEC.version}'s api/openapi-spec/v3 documents`);
  if (!dir) return;
  const documents = OBJECT_SOURCES.kubernetes.files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  const projected = renderSpec(projectObjectSpec(documents, { api: KUBERNETES_API_SPEC.api, version: KUBERNETES_API_SPEC.version }, KUBERNETES_MAPPING));
  assert.equal(projected, readFileSync(here("../../lib/facts/spec/kubernetes-api.schema.json"), "utf8"));
});

// ── a Knative Service ────────────────────────────────────────────────────────

/**
 * The fixture with its server written as a Knative Service. Knative gives the
 * Service its own cluster name, so the Kubernetes Service in front of the
 * Deployment goes, and the callers dial the Knative Service's name as before.
 */
function withKnativeServer(change = () => {}) {
  const doc = plan();
  const server = resourcesOf(doc).find((r) => r.address === "kubernetes_deployment_v1.server");
  const object = objectOf(server, manifestConfigOf(doc, server.address).expressions);
  object.apiVersion = "serving.knative.dev/v1";
  object.kind = "Service";
  // A Knative port's name is its protocol.
  for (const c of object.spec.template.spec.containers) c.ports = c.ports.map((p) => ({ ...p, name: "http1" }));
  change(object);
  resourcesOf(doc)[resourcesOf(doc).indexOf(server)] = {
    address: "kubernetes_manifest.server", mode: "managed", type: "kubernetes_manifest", name: "server", provider_name: server.provider_name,
    schema_version: 1, values: { manifest: object }, sensitive_values: { manifest: {} },
  };
  doc.planned_values.root_module.resources = resourcesOf(doc).filter((r) => r.address !== "kubernetes_service_v1.server");
  doc.configuration.root_module.resources = configOf(doc).filter((r) => !["kubernetes_service_v1.server", "kubernetes_deployment_v1.server"].includes(r.address));
  return withChanges(doc);
}

test("a Knative Service is read as a workload placed knative, and answers at its own cluster name", () => {
  const doc = withKnativeServer();
  assert.deepEqual(importFacts(doc).skipped, {});
  const server = workload(doc, "server", "Knative services");
  assert.ok(server, "the Knative Service was not read");
  assert.equal(server.bundle.placement, "knative");
  assert.equal(server.bundle.runs, "service");
  assert.equal(server.bundle.image, "registry.k8s.io/e2e-test-images/agnhost:2.53");
  // The port's name is not free text here, so its protocol is read, not taken by convention.
  assert.deepEqual(server.bundle.ports, [{ name: "http1", port: 8080, appProtocol: "art.http", assumed: false, byConvention: false }]);
  for (const [name, section] of [["caller", "Kubernetes deployments"], ["probe", "Kubernetes jobs"]]) {
    assert.deepEqual(workload(doc, name, section).dials.map((d) => [d.to, d.section]), [["server", "Knative services"]], name);
  }
  // The draft places it as what it is.
  assert.match(draftCluster(importFacts(doc), { env: "prod" }).toml, /name = "server"\nkind = "external"[\s\S]*?env = "prod"\nkind = "knative"/);
});

// Knative's ingress finds a Service by the name a request states, and answered
// one that states the dot 404 (Serving 1.24.0 with Kourier). A Kubernetes
// Service is found by the lookup alone, so it answers by either.
test("a Knative Service has no address that ends with the root's dot, as a Kubernetes Service has", () => {
  const kindOf = (doc, host) => {
    const configured = configOf(doc).find((r) => r.address === "kubernetes_job_v1.probe").expressions.spec[0].template[0].spec[0].container[0];
    configured.env[0].value = { constant_value: `http://${host}/v1` };
    const planned = one(one(one(resourcesOf(doc).find((r) => r.address === "kubernetes_job_v1.probe").values.spec).template).spec).container[0];
    planned.env[0].value = `http://${host}/v1`;
    return workload(doc, "probe", "Kubernetes jobs").bundle.run.env[0].kind;
  };
  const NAME = "server.shop.svc.cluster.local";
  assert.deepEqual([kindOf(withKnativeServer(), NAME), kindOf(withKnativeServer(), `${NAME}.`), kindOf(plan(), `${NAME}.`)], ["workload", "constant", "workload"]);
});

test("a Knative Service with no port is served on 8080 over http1, and the draft says that was assumed", () => {
  const doc = withKnativeServer((o) => { for (const c of o.spec.template.spec.containers) delete c.ports; });
  assert.deepEqual(workload(doc, "server", "Knative services").bundle.ports, [{ name: "http1", port: 8080, appProtocol: "art.http", assumed: true }]);
  const { notes } = draftCluster(importFacts(doc), { env: "prod" });
  assert.ok(notes.includes(`"server": declares no port; 8080 ("http1") is this provider's default and was assumed, not read`), notes.join("\n"));
});

test("a Knative Service's visibility label says when it is cluster-local; with none, the inputs do not say", () => {
  const label = 'metadata.labels["networking.knative.dev/visibility"]';
  const local = withKnativeServer((o) => { o.metadata.labels = { "networking.knative.dev/visibility": "cluster-local" }; });
  assert.deepEqual(workload(local, "server", "Knative services").bundle.exposure, { attr: label, setting: "cluster-local", expose: "cluster" });
  // With no label, the cluster's own default decides, and the plan does not state it.
  const unstated = withKnativeServer();
  assert.deepEqual(workload(unstated, "server", "Knative services").bundle.exposure, { attr: label, setting: "", expose: "" });
  const { notes } = draftCluster(importFacts(unstated), { env: "prod" });
  assert.ok(notes.some((n) => n.startsWith(`"server": these inputs do not state its ${label}, so whether it can be reached from outside is unknown`)), notes.join("\n"));
});

test("--locked holds a Knative Service's image to the digest its bundle is pinned by, as a Deployment's", async () => {
  const { parseTomlToCluster } = await import("../../lib/cluster/toml-to-cluster.mjs");
  const LOCKED = ", and --locked holds a workload only to the digest cluster.toml writes or cluster.lock.toml pins for its bundle (ADR-0083 §5)";
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const drafted = async (doc) => parseTomlToCluster(draftCluster(importFacts(doc), { env: "prod" }).toml);
  const image = (doc, cluster, locked) => {
    const found = buildReport(importFacts(doc), cluster, { env: "prod", locked }).findings.filter((f) => f.value?.bundle === "server" && f.value.field === "image");
    assert.equal(found.length, 1, JSON.stringify(found));
    return [found[0].kind, found[0].matched ?? found[0].reason];
  };
  const tagged = withKnativeServer();
  const pinned = withKnativeServer((o) => { for (const c of o.spec.template.spec.containers) c.image = `${c.image}@${DIGEST}`; });
  // The same tag is evidence unlocked, and contradicted locked.
  assert.deepEqual(image(tagged, await drafted(tagged), false), ["evidenced", "the same reference; neither side pins it by digest"]);
  assert.deepEqual(image(tagged, await drafted(tagged), true), ["contradicted", `neither side pins its image by digest${LOCKED}`]);
  // The same digest is evidence, and a workload without one is contradicted.
  assert.deepEqual(image(pinned, await drafted(pinned), true), ["evidenced", "the same digest"]);
  assert.deepEqual(image(tagged, await drafted(pinned), true), ["contradicted", `the workload's image gives no digest${LOCKED}`]);
});

// A Knative revision runs as a pod, so kubelet starts its container: a value
// is read as kubelet gives it to the process, as a Deployment's is.
test("a Knative Service's values are read as kubelet starts its container, as a Deployment's are", () => {
  const doc = withKnativeServer((o) => {
    const [c] = o.spec.template.spec.containers;
    c.env = [{ name: "LEVEL", value: "info" }, { name: "FLAG", value: "--level=$(LEVEL)" }, { name: "ESCAPED", value: "$$(LEVEL)" }];
    c.args = ["--flag=$(FLAG)"];
  });
  const { run } = workload(doc, "server", "Knative services").bundle;
  assert.deepEqual(Object.fromEntries([...run.shown.rows].map(([name, shown]) => [name, shown.text])), { LEVEL: "info", FLAG: "--level=info", ESCAPED: "$(LEVEL)" });
  assert.deepEqual(run.args, ["--flag=--level=info"]);
});

test("a Knative Service's limits are read from its container as a Deployment's are, and drafted", () => {
  const doc = withKnativeServer();
  assert.deepEqual(workload(doc, "server", "Knative services").bundle.limits, { stated: { cpu: "1", memory: "512Mi" }, withheld: {} });
  assert.match(draftCluster(importFacts(doc), { env: "prod" }).toml, /name = "server"\nkind = "external"[\s\S]*?\[bundles\.external\.limits\]\ncpu = "1"\nmemory = "512Mi"\n/);
});

test("one kind is read one way: a kind two object specs define is refused", () => {
  assert.throws(() => validateMapping(KUBERNETES_MAPPING, KUBERNETES_SPEC, [KUBERNETES_API_SPEC, KUBERNETES_API_SPEC, KNATIVE_SERVING_SPEC]), /kind apps\/v1 \S+ is defined by more than one object spec \(kubernetes, kubernetes\)/);
});

// ── a custom resource's schema is its CRD's ─────────────────────────────────

const OBJECT_META_API = {
  components: {
    schemas: {
      "io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta": {
        type: "object",
        properties: { name: { type: "string" }, namespace: { type: "string" }, labels: { type: "object", additionalProperties: { type: "string" } } },
      },
    },
  },
};
const GIZMO_CRD = {
  apiVersion: "apiextensions.k8s.io/v1",
  kind: "CustomResourceDefinition",
  spec: {
    group: "example.test",
    names: { kind: "Gizmo" },
    versions: [
      {
        name: "v1",
        served: true,
        schema: {
          openAPIV3Schema: {
            type: "object",
            properties: {
              apiVersion: { type: "string" },
              kind: { type: "string" },
              metadata: { type: "object" },
              spec: { type: "object", properties: { size: { type: "integer" }, extra: { type: "object", "x-kubernetes-preserve-unknown-fields": true } } },
            },
          },
        },
      },
      { name: "v1alpha1", served: false, schema: { openAPIV3Schema: { type: "object", properties: { spec: { type: "object" } } } } },
    ],
  },
};
const GIZMO_MAPPING = {
  provider: "test/x",
  objects: { x_object: { attr: "body", given: "sent", by: ["apiVersion", "kind"] } },
  types: { "x_object example.test/v1 Gizmo": { name: "metadata.name", read: ["metadata.namespace", "spec.size"], maps: ["metadata.labels"] } },
};
const GIZMO_PROVIDER = { resources: { x_object: { attributes: { body: { sensitive: false, type: "dynamic" }, sent: { sensitive: false, type: "dynamic" } } } } };

test("a custom resource is projected from its CRD, with metadata from Kubernetes' ObjectMeta", () => {
  const spec = projectObjectSpec([], { api: "gizmos", version: "1.0.0", crds: [GIZMO_CRD], metadata: OBJECT_META_API, metadataVersion: "1.37.0" }, GIZMO_MAPPING);
  assert.deepEqual(Object.keys(spec.objects), ["example.test/v1 Gizmo"], "a version the CRD does not serve is not a kind");
  assert.deepEqual(spec.objectMeta, { api: "kubernetes", version: "1.37.0" });
  const attributes = spec.objects["example.test/v1 Gizmo"].attributes;
  // A CRD cannot describe metadata: the API server's ObjectMeta is projected instead.
  assert.deepEqual(Object.keys(attributes.metadata.attributes).sort(), ["labels", "name", "namespace"]);
  // A field the CRD leaves open has no shape, so no path walks into it.
  assert.deepEqual(attributes.spec.attributes.extra, { sensitive: false, type: "dynamic" });
  assert.doesNotThrow(() => validateMapping(GIZMO_MAPPING, GIZMO_PROVIDER, [spec]));
  const into = structuredClone(GIZMO_MAPPING);
  into.types["x_object example.test/v1 Gizmo"].read.push("spec.extra.anything");
  assert.throws(() => validateMapping(into, GIZMO_PROVIDER, [spec]), /"x_object example\.test\/v1 Gizmo\.spec\.extra\.anything" is not a nested attribute/);
  // Without ObjectMeta, or without saying which release it came from, metadata is not checked against anything.
  assert.throws(() => projectObjectSpec([], { api: "gizmos", version: "1.0.0", crds: [GIZMO_CRD], metadataVersion: "1.37.0" }, GIZMO_MAPPING), /is a custom resource, whose metadata is Kubernetes' ObjectMeta/);
  assert.throws(() => projectObjectSpec([], { api: "gizmos", version: "1.0.0", crds: [GIZMO_CRD], metadata: OBJECT_META_API }, GIZMO_MAPPING), /say which \(--metadata-version\)/);
  assert.throws(() => projectObjectSpec([], { api: "gizmos", version: "1.0.0", crds: [{ kind: "ConfigMap" }], metadata: OBJECT_META_API, metadataVersion: "1.37.0" }, GIZMO_MAPPING), /not a CustomResourceDefinition/);
});

test("the Knative projection's metadata is from the same Kubernetes release as the Kubernetes projection", () => {
  // Moving one without the other would check a custom resource's metadata against another release's.
  assert.deepEqual(KNATIVE_SERVING_SPEC.objectMeta, { api: "kubernetes", version: KUBERNETES_API_SPEC.version });
});

test("the vendored Knative projection is reproducible from Knative's CRD and Kubernetes' ObjectMeta", (t) => {
  const crd = sourceOf(t, "FACTS_KNATIVE_SERVICE_CRD", `Knative ${KNATIVE_SERVING_SPEC.version}'s config/core/300-resources/service.yaml`);
  if (!crd) return;
  const dir = sourceOf(t, "FACTS_KUBERNETES_OPENAPI", `Kubernetes ${KNATIVE_SERVING_SPEC.objectMeta.version}'s api/openapi-spec/v3 directory`);
  if (!dir) return;
  const projected = renderSpec(projectObjectSpec([], {
    api: KNATIVE_SERVING_SPEC.api,
    version: KNATIVE_SERVING_SPEC.version,
    crds: readCrds(readFileSync(crd, "utf8"), crd),
    metadata: JSON.parse(readFileSync(join(dir, "api__v1_openapi.json"), "utf8")),
    metadataVersion: KNATIVE_SERVING_SPEC.objectMeta.version,
  }, KUBERNETES_MAPPING));
  assert.equal(projected, readFileSync(here("../../lib/facts/spec/knative-serving.schema.json"), "utf8"));
});

test("the vendored ObjectMeta is reproducible from Kubernetes' OpenAPI documents, and is the Kubernetes projection's release", (t) => {
  // A checkout's CRD is projected with it, when inspect runs: its kinds' metadata is this ObjectMeta.
  assert.equal(KUBERNETES_OBJECT_META.version, KUBERNETES_API_SPEC.version);
  const dir = sourceOf(t, "FACTS_KUBERNETES_OPENAPI", `a directory holding Kubernetes ${KUBERNETES_OBJECT_META.version}'s api/openapi-spec/v3 documents`);
  if (!dir) return;
  const documents = OBJECT_SOURCES.kubernetes.files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  const projected = renderSpec(projectObjectMeta(documents, { api: KUBERNETES_OBJECT_META.api, version: KUBERNETES_OBJECT_META.version }));
  assert.equal(projected, readFileSync(here("../../lib/facts/spec/kubernetes-object-meta.schema.json"), "utf8"));
});

test("a CRD projected with the vendored ObjectMeta is what the generator projects with Kubernetes' own document", (t) => {
  // What inspect does with a checkout's CRD, done to the CRD cloister ships a projection of.
  const crd = sourceOf(t, "FACTS_KNATIVE_SERVICE_CRD", `Knative ${KNATIVE_SERVING_SPEC.version}'s config/core/300-resources/service.yaml`);
  if (!crd) return;
  const projected = renderSpec(projectObjectSpec([], {
    api: KNATIVE_SERVING_SPEC.api,
    version: KNATIVE_SERVING_SPEC.version,
    crds: readCrds(readFileSync(crd, "utf8"), crd),
    metadata: objectMetaDocument(KUBERNETES_OBJECT_META),
    metadataVersion: KUBERNETES_OBJECT_META.version,
  }, KUBERNETES_MAPPING));
  assert.equal(projected, readFileSync(here("../../lib/facts/spec/knative-serving.schema.json"), "utf8"));
});
