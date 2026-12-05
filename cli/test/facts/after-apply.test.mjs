// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A value a plan knows only after apply is withheld, never read as absent
// (ADR-0073, amendment of 2026-12-04).
//
// A plan's planned values leave such a value out, or render it null, as they
// do a value that is not set. Its changes say which values those are:
// `after_unknown` mirrors the planned value, `true` at each one known only
// after apply. So the reader takes them from there, and says why each is not
// read. The one exception is a value the configuration does not write, which
// the provider sets: read as unstated, as a state document before apply would
// have it, and only where the configuration shows the blocks it is in.
//
// The documents are the real Google plan fixture, edited where a test needs
// a value the plan learns only after apply. Each edit is what a plan renders
// for it: tofu leaves an unknown attribute out of an object, renders an
// unknown element of a list null, and marks it true in after_unknown.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { wholePlan, trimPlan } from "../../../gen/trim-plan-fixture.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { pathWithheld } from "../../lib/facts/cloudflare.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { AFTER_APPLY, UNKNOWN, mergeMarkers } from "../../lib/facts/facts.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";

const FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
const plan = () => JSON.parse(readFileSync(FIXTURE, "utf8"));

const WORKQUEUE = "google_cloud_run_v2_service.workqueue";
const RECONCILER = "google_cloud_run_v2_service.reconciler";
const MEMBER = "google_cloud_run_v2_service_iam_member.workqueue_calls_reconciler";

/** One resource of a plan: its planned values, its change and its configuration, to edit in place. */
const resource = (doc, address) => ({
  planned: doc.planned_values.root_module.resources.find((r) => r.address === address),
  unknown: doc.resource_changes.find((c) => c.address === address).change.after_unknown,
  expressions: doc.configuration.root_module.resources.find((r) => r.address === address).expressions,
});
const references = (...addresses) => ({ references: addresses });

const drafted = async () => parseTomlToCluster(draftCluster(importFacts(plan()), { env: "prod" }).toml);
const report = async (doc) => buildReport(importFacts(doc), await drafted(), { env: "prod" });
const workload = (built, name) => built.sections.flatMap((s) => s.resources).find((r) => r.name === name);
const finding = (built, from) => built.findings.find((f) => f.access?.from === from);
const notesOf = (doc) => draftCluster(importFacts(doc), { env: "prod" }).notes;

// ── a plan says what it knows only after apply, or it is not read ───────────

test("a plan without the changes that say what it knows only after apply is refused", () => {
  const doc = plan();
  for (const changes of [undefined, []]) {
    assert.throws(() => importFacts({ ...doc, resource_changes: changes }), /the plan describes no change for google_cloud_run_v2_job\.sweep \(resource_changes\)\. A plan leaves out a value it knows only after apply, or renders it null, and its changes say which values those are/);
  }
  assert.throws(() => importFacts({ ...doc, resource_changes: {} }), /the plan's resource_changes is not a list/);
  // A change for every planned resource but one is not enough either.
  assert.throws(() => importFacts({ ...doc, resource_changes: doc.resource_changes.filter((c) => c.address !== MEMBER) }), /describes no change for google_cloud_run_v2_service_iam_member\.workqueue_calls_reconciler/);
});

test("two changes for one object, or a change that does not say what is unknown, is refused", () => {
  const doc = plan();
  const twice = { ...doc, resource_changes: [...doc.resource_changes, structuredClone(doc.resource_changes[0])] };
  assert.throws(() => importFacts(twice), /the plan describes two changes for google_cloud_run_v2_job\.sweep \(resource_changes\), and a resource's current object has one/);
  for (const afterUnknown of [undefined, null, false, [], "true", 1]) {
    const bad = plan();
    bad.resource_changes.find((c) => c.address === WORKQUEUE).change.after_unknown = afterUnknown;
    assert.throws(() => importFacts(bad), /the plan's change for google_cloud_run_v2_service\.workqueue has no after_unknown object/, String(afterUnknown));
  }
});

test("a deposed object's change is not the current object's", () => {
  // A replacement made before the old object is destroyed leaves the old one
  // deposed, and the plan destroys it. Its change says nothing of the new one.
  const doc = plan();
  const current = doc.resource_changes.find((c) => c.address === RECONCILER);
  doc.resource_changes.unshift({ ...structuredClone(current), deposed: "0bd3a1f4", change: { after_unknown: {} } });
  const fact = importFacts(doc).facts.find((f) => f.address === RECONCILER);
  // Still the current object's: its address is known only after apply.
  assert.equal(fact.attrs.uri, undefined);
  // A deposed object's change alone is no change for the current one.
  doc.resource_changes = doc.resource_changes.filter((c) => c.address !== RECONCILER || c.deposed);
  assert.throws(() => importFacts(doc), /describes no change for google_cloud_run_v2_service\.reconciler/);
});

test("a value marked sensitive and unknown is said to be sensitive, and markers of two shapes fail closed", () => {
  assert.deepEqual(mergeMarkers(undefined, { uri: true }), { uri: UNKNOWN });
  assert.deepEqual(mergeMarkers({ env: true }, { env: true }), { env: true });
  // A list the plan knows only after apply is [] in its sensitivity markers.
  assert.equal(mergeMarkers([], true), UNKNOWN);
  assert.deepEqual(mergeMarkers([false, false], [false, true]), [false, UNKNOWN]);
  // One marker per element, in both. An element one of them has no marker for is not read.
  assert.deepEqual(mergeMarkers([{}], [{ value: true }, {}]), [{ value: UNKNOWN }, true]);
  assert.equal(mergeMarkers({ args: [false] }, [true]), true);
});

// ── who it runs as, and who may call it ──────────────────────────────────────

test("an account the configuration writes from what is known only after apply is withheld, not unstated", async () => {
  const doc = plan();
  // workqueue runs as an account the same apply creates.
  const { planned, unknown, expressions } = resource(doc, WORKQUEUE);
  delete planned.values.template[0].service_account;
  unknown.template[0].service_account = true;
  expressions.template[0].service_account = references("google_service_account.workqueue.email", "google_service_account.workqueue");
  const built = await report(doc);
  assert.equal(workload(built, "workqueue").identity, "");
  assert.equal(workload(built, "workqueue").identityWithheld, AFTER_APPLY);
  assert.deepEqual(finding(built, "workqueue"), {
    kind: "unknown",
    access: { from: "workqueue", to: "reconciler", name: "reconciler", env: "prod", label: "invoker" },
    reason: 'who "workqueue" runs as is known only after apply, so it was not read',
  });
});

test("an account the configuration does not write is the provider's: unstated, as before apply", async () => {
  // reconciler's configuration writes no service_account, and the plan knows
  // the one Cloud Run gives it only after apply.
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, RECONCILER);
  assert.equal(unknown.template[0].service_account, true);
  assert.equal(planned.values.template[0].service_account, undefined);
  assert.ok(!Object.hasOwn(expressions.template[0], "service_account"));
  const reconciler = workload(await report(doc), "reconciler");
  assert.deepEqual([reconciler.identity, reconciler.identityWithheld], ["", ""]);
  // Where the configuration does not show the block the value is in, nothing
  // is concluded: a `dynamic` block is not in a plan's configuration.
  delete expressions.template;
  assert.equal(workload(await report(doc), "reconciler").identityWithheld, AFTER_APPLY);
  // Nor without the configuration at all.
  const bare = plan();
  delete bare.configuration;
  assert.equal(workload(buildReport(importFacts(bare), { bundles: [], connections: [] }), "reconciler").identityWithheld, AFTER_APPLY);
});

test("whether the invoker check is off, known only after apply, leaves who may call it unknown", async () => {
  const doc = plan();
  const { unknown, expressions } = resource(doc, RECONCILER);
  unknown.invoker_iam_disabled = true;
  expressions.invoker_iam_disabled = references("google_project_service.run.id", "google_project_service.run");
  const built = await report(doc);
  assert.deepEqual(finding(built, "workqueue"), {
    kind: "unknown",
    access: { from: "workqueue", to: "reconciler", name: "reconciler", env: "prod", label: "invoker" },
    reason: "its invoker_iam_disabled is known only after apply, so who may call it is not known from these inputs",
  });
  assert.match(renderReport(built), / {2}reconciler {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n {4}invoker: serviceAccount:workqueue@example-project\.iam\.gserviceaccount\.com\n {4}invoker: \(not read\) {2}\(its invoker_iam_disabled is known only after apply, so it was not read\)\n/);
  // Not written, it is the provider's default, and the grant is evidence again.
  delete expressions.invoker_iam_disabled;
  assert.equal(finding(await report(doc), "workqueue").kind, "evidenced");
});

test("a grant whose member or role is known only after apply is said, unread, and decides nothing", async () => {
  const member = plan();
  const m = resource(member, MEMBER);
  delete m.planned.values.member;
  m.unknown.member = true;
  m.expressions.member = references("google_service_account.workqueue.member", "google_service_account.workqueue");
  const byMember = await report(member);
  assert.equal(finding(byMember, "workqueue").reason, "in a row granting invoker, the member is known only after apply, so who may call it is not known from these inputs");
  assert.match(renderReport(byMember), / {4}invoker: \(not read\) {2}\(its member is known only after apply, so it was not read\)\n/);

  const role = plan();
  const r = resource(role, MEMBER);
  delete r.planned.values.role;
  r.unknown.role = true;
  r.expressions.role = references("google_project_iam_custom_role.caller.id", "google_project_iam_custom_role.caller");
  const byRole = await report(role);
  // A role not read may be any, so the row is under none and counts against every one.
  assert.equal(finding(byRole, "workqueue").reason, "in a row, the role is known only after apply (the row names serviceAccount:workqueue@example-project.iam.gserviceaccount.com), so who may call it is not known from these inputs");
  // reconciler's whole entry: that row, and no "invoker: unknown" for want of one.
  assert.match(renderReport(byRole), / {2}reconciler {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n {4}\(any role\): serviceAccount:workqueue@example-project\.iam\.gserviceaccount\.com {2}\(its role is known only after apply, so it was not read\)\n {4}resources: withheld \(the plan knows it only after apply, so it was not read\)\n {2}workqueue {2}/);
});

// ── what it runs ─────────────────────────────────────────────────────────────

test("an image or arguments known only after apply are not drafted, and the draft says why", () => {
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, WORKQUEUE);
  // The image is built in the same apply; one argument is an address made there.
  delete planned.values.template[0].containers[0].image;
  unknown.template[0].containers[0].image = true;
  expressions.template[0].containers[0].image = references("docker_registry_image.workqueue.sha256_digest", "docker_registry_image.workqueue");
  planned.values.template[0].containers[0].args = ["--db", null];
  unknown.template[0].containers[0].args = [false, true];
  expressions.template[0].containers[0].args = references("google_sql_database_instance.main.connection_name", "google_sql_database_instance.main");
  const notes = notesOf(doc);
  assert.ok(notes.includes('"workqueue": its image is known only after apply and was not read; add [bundles.external] image by hand'), notes.join("\n"));
  assert.ok(notes.includes('"workqueue": its args is known only after apply and was not read, so neither entryPoint nor args is drafted; add them by hand'), notes.join("\n"));
  // Nothing of what was read in part is drafted: "--db" alone is not its arguments.
  const toml = draftCluster(importFacts(doc), { env: "prod" }).toml;
  const block = toml.split("[[bundles]]").find((b) => b.includes('name = "workqueue"'));
  assert.ok(!/^image = /m.test(block) && !/^args = /m.test(block), block);
});

test("ports the plan knows only after apply: a sidecar's say nothing of the serving container's", () => {
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, RECONCILER);
  // A sidecar that configures no port: Cloud Run sets its ports after apply.
  planned.values.template[0].containers.push({ args: null, command: null, env: [], image: "example.com/collector:1", name: "collector" });
  unknown.template[0].containers.push({ env: [], ports: true });
  planned.sensitive_values.template[0].containers.push({ env: [], ports: [] });
  expressions.template[0].containers.push({ image: {}, name: {} });
  planned.values.template[0].containers[0].name = "app";
  const built = buildReport(importFacts(doc), { bundles: [], connections: [] });
  const { bundle, knownAfterApply } = workload(built, "reconciler");
  // Neither container's configuration writes a resources block, so the
  // provider sets each after apply.
  assert.deepEqual(knownAfterApply, ["ports", "resources"]);
  assert.equal(bundle.container, "app");
  assert.deepEqual(bundle.ports.map((p) => [p.name, p.port, p.assumed]), [["h2c", 8080, false]]);
  assert.equal(bundle.portsWithheld, undefined);
  const notes = notesOf(doc);
  assert.ok(!notes.some((n) => /"reconciler".*port/.test(n)), notes.join("\n"));
});

test("a port the plan knows only after apply is not drafted, and no port is assumed in its place", () => {
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, RECONCILER);
  delete planned.values.template[0].containers[0].ports[0].container_port;
  unknown.template[0].containers[0].ports[0].container_port = true;
  expressions.template[0].containers[0].ports[0].container_port = references("random_integer.port.result", "random_integer.port");
  const { bundle } = workload(buildReport(importFacts(doc), { bundles: [], connections: [] }), "reconciler");
  assert.deepEqual([bundle.ports, bundle.portsWithheld], [[], AFTER_APPLY]);
  assert.ok(notesOf(doc).includes('"reconciler": a port it declares is known only after apply and was not read; no port is assumed in its place'));
});

test("an env value known only after apply is said, and an edge is still found from what it references", () => {
  // sweep's TARGET is reconciler's address, which the plan knows only after apply.
  const built = buildReport(importFacts(plan()), { bundles: [], connections: [] });
  const sweep = workload(built, "sweep");
  assert.deepEqual(sweep.knownAfterApply, ["env", "resources"]);
  assert.deepEqual(sweep.dials.map((d) => [d.to, d.by, d.where]), [["reconciler", "configuration", "env TARGET"]]);
  // A workload whose env is read from the configuration loses no edge to it, so the draft does not say one is missing.
  assert.ok(!notesOf(plan()).some((n) => /an edge that is only in/.test(n)));
});

test("a name the plan knows only after apply leaves the resource unnamed, and says why", () => {
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, RECONCILER);
  delete planned.values.name;
  unknown.name = true;
  expressions.name = references("random_pet.service.id", "random_pet.service");
  const fact = importFacts(doc).facts.find((f) => f.address === RECONCILER);
  assert.equal(fact.name, "");
  assert.equal(pathWithheld(fact, "name"), AFTER_APPLY);
});

// ── the trimmer keeps what the reader reads ──────────────────────────────────

test("a trimmed plan reads as the plan it was trimmed from, changes and configuration included", () => {
  // The fixture, with what a whole plan has and the trim drops: attributes no
  // mapping reads, a provider's configuration, a resource of a type no
  // mapping reads, and a deposed object's change.
  const doc = plan();
  const { planned, unknown, expressions } = resource(doc, WORKQUEUE);
  planned.values.labels = { team: "queue" };
  unknown.etag = true;
  unknown.conditions = true;
  expressions.labels = { constant_value: { team: "queue" } };
  doc.configuration.provider_config = { google: { name: "google", expressions: { project: { constant_value: "example-project" } } } };
  const other = { address: "google_storage_bucket.assets", mode: "managed", type: "google_storage_bucket", name: "assets", values: { name: "assets" }, sensitive_values: {} };
  doc.planned_values.root_module.resources.push(other);
  doc.resource_changes.push({ address: other.address, mode: "managed", type: other.type, name: other.name, change: { after_unknown: { id: true } } });
  doc.resource_changes.push({ ...structuredClone(doc.resource_changes[0]), deposed: "0bd3a1f4" });
  const facts = (d) => JSON.stringify(importFacts(d).facts);
  const trimmed = trimPlan(doc);
  assert.equal(facts(trimmed), facts(doc));
  assert.ok(!JSON.stringify(trimmed).includes("deposed") && !JSON.stringify(trimmed).includes("provider_config"));
  // What the trim keeps of a change is what says what is unknown, and of the
  // configuration, whether each attribute read is written: without either,
  // the same values read differently.
  assert.deepEqual(trimmed.resource_changes.find((c) => c.address === RECONCILER).change, { after_unknown: { id: true, template: [{ containers: [{ env: [], ports: [{}], resources: true }], service_account: true }], uri: true, urls: true } });
  assert.deepEqual(trimmed.configuration.root_module.resources.find((r) => r.address === RECONCILER).expressions.template, [{ containers: [{ image: {}, ports: [{ container_port: {}, name: { constant_value: "h2c" } }] }] }]);
  // --whole keeps the planned values and the root module's configuration as they are.
  const whole = wholePlan(doc);
  assert.deepEqual(Object.keys(whole), ["configuration", "format_version", "planned_values", "resource_changes"]);
  assert.equal(facts(whole), facts(doc));
  assert.ok(!JSON.stringify(whole).includes("deposed") && !JSON.stringify(whole).includes("provider_config"));
  assert.ok(whole.resource_changes.every((c) => Object.keys(c.change).join() === "after_unknown"));
});

test("every committed plan is what the trimmer makes of itself, byte for byte", () => {
  // So each can be made again from a fresh render, and none holds what the
  // trimmer would drop, or lacks what it keeps.
  const fixtures = [
    ["test/fixtures/terraform/google-plan.show.json", trimPlan],
    ["test/fixtures/terraform/oss/jsr-plan.show.json", trimPlan],
    ["test/e2e/drafted-kind/plan.show.json", trimPlan],
    ["test/fixtures/terraform/kubernetes-plan.show.json", wholePlan],
  ];
  for (const [file, trim] of fixtures) {
    const raw = readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), "utf8");
    assert.equal(`${JSON.stringify(trim(JSON.parse(raw)), null, 2)}\n`, raw, file);
  }
});
