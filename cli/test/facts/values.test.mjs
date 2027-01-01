// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What each workload runs is held to its bundle, field by field (ADR-0074 §4,
// decisions 3 and 4, amendment of 2026-12-04).
//
// A bundle's name differs by environment; what it runs does not. So with
// --env, the workload a bundle joins is compared with it: the kind it is
// placed as, `runs`, which container it is, the image (by digest where both
// give one), the command and arguments, each env row, each port, and its CPU
// and memory limits, by number. A difference is contradicted, a value the
// bundle does not hold is undeclared, and what the inputs do not show exactly
// is unknown. A finding names the field, never the value, except a CPU or
// memory limit's: a limit is a number, not a secret, so both are given
// (ADR-0088 §5).
//
// The plan is the drafted smoke's: a real, trimmed `tofu show -json` of a
// system that also runs on kind. It is drafted as the smoke drafts it, and
// each test changes the plan or the draft in one place.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { main as inspectMain } from "../../commands/inspect.mjs";
import { buildLockfile } from "../../lib/cluster/resolve-inputs.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { GOOGLE_MAPPING, GOOGLE_SPEC, makeRegistry } from "../../lib/facts/cloudflare.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";

const TWIN = fileURLToPath(new URL("../../../test/e2e/drafted-kind/plan.show.json", import.meta.url));
const KUBERNETES = fileURLToPath(new URL("../../../test/fixtures/terraform/kubernetes-plan.show.json", import.meta.url));
const plan = (file = TWIN) => JSON.parse(readFileSync(file, "utf8"));

const BUNDLES = new Map([["server-prod", "server"], ["caller-prod", "caller"], ["probe-prod", "probe"], ["batch-prod", "batch"]]);
const draftOf = (doc, container = "main") => draftCluster(importFacts(doc), { env: "prod", name: "values", containers: new Map([["batch-prod", container]]), bundles: BUNDLES });
/**
 * cluster.toml text, changed by `edit` as an operator changes the file, then
 * read as cloister reads it. A test changes the file, never the cluster read
 * from it, so it holds only a cluster cloister would.
 */
async function edited(toml, edit = () => {}) {
  const file = parseToml(toml);
  edit(file);
  return parseTomlToCluster(stringifyToml(file));
}
/** The twin's draft, changed by `edit`, and read. */
const clusterOf = (doc = plan(), edit = undefined) => edited(draftOf(doc).toml, edit);
const check = (doc, cluster, options = {}) => buildReport(importFacts(doc), cluster, { env: "prod", ...options });

/** The value findings about one field of a bundle (a variable or port by its name). */
const about = (report, bundle, field, name = "") => report.findings.filter((f) => f.value && f.value.bundle === bundle && f.value.field === field && f.value.name === name);
/** The one finding about that field, as [kind, what matched or why]. */
function one(report, bundle, field, name = "") {
  const found = about(report, bundle, field, name);
  assert.equal(found.length, 1, `${bundle} ${field} ${name}: ${JSON.stringify(found)}`);
  return [found[0].kind, found[0].matched ?? found[0].reason];
}
/** Every value finding of a bundle, as [kind, field, name]. */
const fieldsOf = (report, bundle) => report.findings.filter((f) => f.value?.bundle === bundle).map((f) => [f.kind, f.value.field, f.value.name]);

// What cloister read:
const external = (cluster, name) => cluster.bundles.find((b) => b.name === name).kind.external;
const prodRow = (cluster, name) => cluster.bundles.find((b) => b.name === name).placements.find((p) => p.env === "prod");
const envRow = (cluster, bundle, name) => external(cluster, bundle).env.find((e) => e.name === name);
// The file a test changes:
const bundleIn = (file, name) => file.bundles.find((b) => b.name === name);
const prodRowIn = (file, name) => bundleIn(file, name).placements.find((p) => p.env === "prod");
const envIn = (file, bundle, name) => bundleIn(file, bundle).external.env.find((e) => e.name === name);
function addEnv(file, bundle, ...rows) {
  const ext = bundleIn(file, bundle).external;
  ext.env = [...(ext.env ?? []), ...rows];
}
/** Writes a bundle's variable as `row`, or removes it. */
function setEnv(file, bundle, name, row) {
  const ext = bundleIn(file, bundle).external;
  ext.env = ext.env.flatMap((e) => (e.name !== name ? [e] : row ? [{ name, ...row }] : []));
}
/** The twin's draft with caller's image written as `image`, or none. */
const callerImage = (image) => clusterOf(plan(), (file) => {
  const ext = bundleIn(file, "caller").external;
  if (image === null) delete ext.image;
  else ext.image = image;
});
/** The twin's draft with caller started by `entryPoint` (or the image's, given null) and `args`. */
const callerStart = (entryPoint, args) => clusterOf(plan(), (file) => {
  const ext = bundleIn(file, "caller").external;
  if (entryPoint === null) delete ext.entryPoint;
  else ext.entryPoint = entryPoint;
  ext.args = args;
});

const CALLER = "google_cloud_run_v2_service.caller";
const SERVER = "google_cloud_run_v2_service.server";
const STRANGER = "google_cloud_run_v2_service.stranger";
const BATCH = "google_cloud_run_v2_job.batch";
const planned = (doc, address) => doc.planned_values.root_module.resources.find((r) => r.address === address);
const changed = (doc, address) => doc.resource_changes.find((r) => r.address === address).change;
const written = (doc, address) => doc.configuration.root_module.resources.find((r) => r.address === address).expressions;
/** A service's one container, as the plan gives it, marks it, and writes it. */
const container = (doc, address) => ({
  planned: planned(doc, address).values.template[0].containers[0],
  sensitive: planned(doc, address).sensitive_values.template[0].containers[0],
  unknown: changed(doc, address).after_unknown.template[0].containers[0],
  written: written(doc, address).template[0].containers[0],
});
const IMAGE = "registry.k8s.io/e2e-test-images/agnhost:2.53";
const DIGEST = `sha256:${"a".repeat(64)}`;

/** The server's URL, as a plan shows it once the service exists. */
const URL_OF = (name) => `https://${name}-1111111111-uc.a.run.app`;
function knowUrl(doc, address, name) {
  planned(doc, address).values.uri = URL_OF(name);
  changed(doc, address).after_unknown.uri = false;
}
/** caller's SERVER_URL, set to `value` and known when the plan is made. */
function callerServerUrl(doc, value) {
  const c = container(doc, CALLER);
  const at = c.planned.env.findIndex((e) => e.name === "SERVER_URL");
  c.planned.env[at].value = value;
  c.unknown.env[at] = {};
}

// ── the plan the smoke drafts from checks clean, field by field ─────────────

test("what each workload runs is what its bundle declares, and the plan leaves unknown only what it knows after apply", async () => {
  const report = check(plan(), await clusterOf());
  assert.deepEqual(fieldsOf(report, "server"), [
    ["evidenced", "placement", ""], ["evidenced", "runs", ""], ["evidenced", "image", ""], ["evidenced", "command", ""], ["evidenced", "port", "http1"],
    ["evidenced", "limit", "cpu"], ["evidenced", "limit", "memory"],
  ]);
  assert.deepEqual(fieldsOf(report, "caller"), [
    ["evidenced", "placement", ""], ["evidenced", "runs", ""], ["evidenced", "image", ""], ["evidenced", "command", ""],
    ["unknown", "env", "SERVER_URL"], ["evidenced", "env", "LOG_LEVEL"], ["evidenced", "port", "http1"],
  ]);
  assert.deepEqual(fieldsOf(report, "batch"), [
    ["evidenced", "placement", ""], ["evidenced", "runs", ""], ["evidenced", "container", "main"], ["evidenced", "image", ""],
    ["evidenced", "command", ""], ["unknown", "env", "SERVER_URL"],
  ]);
  assert.deepEqual(one(report, "caller", "env", "SERVER_URL"), ["unknown", "its value is taken from google_cloud_run_v2_service.server, and is known only after apply"]);
  // Each finding says which workload, in which environment, and its section.
  assert.deepEqual(about(report, "caller", "env", "LOG_LEVEL")[0].value, { bundle: "caller", workload: "caller-prod", env: "prod", field: "env", name: "LOG_LEVEL", section: "Cloud Run services" });
});

test("without --env nothing is compared: a bundle's workload is joined in one environment", async () => {
  const report = buildReport(importFacts(plan()), await clusterOf(), {});
  assert.deepEqual(report.findings.filter((f) => f.value), []);
});

// ── placement and runs ──────────────────────────────────────────────────────

test("a placement row of another kind, or a bundle that runs otherwise, is contradicted", async () => {
  const cluster = await clusterOf(plan(), (file) => {
    Object.assign(prodRowIn(file, "caller"), { kind: "kubernetes", manifest: "caller.yaml" });
    // A job serves no port (the file refuses one that does), so the bundle
    // that runs otherwise is one the plan runs as a job.
    delete bundleIn(file, "probe").external.runs;
  });
  const report = check(plan(), cluster);
  assert.deepEqual(one(report, "caller", "placement"), ["contradicted", `its "prod" placement row says kubernetes, and the inputs describe a cloudRun workload (Cloud Run services)`]);
  assert.deepEqual(one(report, "probe", "runs"), ["contradicted", "the bundle runs as a service, until stopped, and the workload as a job, to completion"]);
});

test("a workload two resources are named for is not compared with either", async () => {
  const doc = plan();
  const twin = structuredClone(planned(doc, CALLER));
  Object.assign(twin, { address: "google_cloud_run_v2_service.caller_again", name: "caller_again" });
  doc.planned_values.root_module.resources.push(twin);
  doc.resource_changes.push({ ...structuredClone(doc.resource_changes.find((r) => r.address === CALLER)), address: twin.address, name: twin.name });
  const report = check(doc, await clusterOf());
  assert.deepEqual(fieldsOf(report, "caller"), [["unknown", "workload", ""]]);
  assert.match(about(report, "caller", "workload")[0].reason, /^more than one workload in these inputs is named "caller-prod" \(what "caller" is called in "prod"\) \(Cloud Run services, Cloud Run services\), so which one runs it is not known$/);
  assert.equal(
    report.findings.find((f) => f.connection?.from === "caller").reason,
    'more than one workload named "caller-prod" (what "caller" is called in "prod") in these inputs (Cloud Run services, Cloud Run services)',
  );
});

// ── which container is the bundle (decision 4) ──────────────────────────────

test("a workload that runs several containers is held to the one its placement row names, and to nothing without one", async () => {
  const cluster = await clusterOf();
  assert.equal(prodRow(cluster, "batch").container, "main");
  // A single container needs no name: the draft writes none.
  assert.equal(prodRow(cluster, "caller").container, "");

  let report = check(plan(), await clusterOf(plan(), (file) => { delete prodRowIn(file, "batch").container; }));
  assert.deepEqual(fieldsOf(report, "batch"), [["evidenced", "placement", ""], ["evidenced", "runs", ""], ["unknown", "container", ""]]);
  assert.equal(about(report, "batch", "container")[0].reason, `it runs 2 containers ("sidecar", "main") and nothing says which is the bundle: its "prod" placement row names it, container = "<name>"`);

  report = check(plan(), await clusterOf(plan(), (file) => { prodRowIn(file, "batch").container = "nope"; }));
  assert.deepEqual(one(report, "batch", "container", "nope"), ["contradicted", `its "prod" placement row names it, and "batch-prod" runs no container "nope"; it runs "sidecar", "main"`]);
  assert.deepEqual(fieldsOf(report, "batch").map(([, field]) => field), ["placement", "runs", "container"]);
});

test("the container the row names decides what is compared: main's start is not the sidecar's", async () => {
  const report = check(plan(), await clusterOf(plan(), (file) => { prodRowIn(file, "batch").container = "sidecar"; }));
  assert.deepEqual(one(report, "batch", "container", "sidecar"), ["evidenced", "it runs a container by that name"]);
  assert.deepEqual(one(report, "batch", "command"), ["contradicted", "its command and arguments differ"]);
  // The sidecar sets no SERVER_URL, and a Cloud Run job's env list is the only place one is set.
  assert.deepEqual(one(report, "batch", "env", "SERVER_URL"), ["contradicted", "the bundle sets it, and the workload does not"]);
});

test("containers the plan withholds leave which one is the bundle unknown", async () => {
  const doc = plan();
  planned(doc, BATCH).sensitive_values.template[0].template[0].containers = true;
  const report = check(doc, await clusterOf());
  assert.deepEqual(one(report, "batch", "container", "main"), ["unknown", "its containers are marked sensitive, in whole or in part, and were not read, so which one is the bundle is not known"]);
});

test("a service's bundle is the container that serves: a row that names another is contradicted, and nothing else is compared", async () => {
  // Cloud Run adds PORT to that container only (its container contract), so
  // the mapping's list of what the platform sets is exact for the bundle.
  const doc = plan();
  const lists = [
    planned(doc, SERVER).values.template[0].containers,
    planned(doc, SERVER).sensitive_values.template[0].containers,
    changed(doc, SERVER).after_unknown.template[0].containers,
    written(doc, SERVER).template[0].containers,
  ];
  for (const list of lists) list.push({ ...structuredClone(list[0]), ports: [] });
  lists[0][1].name = "sidecar";
  lists[3][1].name = { constant_value: "sidecar" };
  delete lists[3][1].ports;
  const report = check(doc, await clusterOf(doc, (file) => { prodRowIn(file, "server").container = "sidecar"; }));
  assert.deepEqual(fieldsOf(report, "server"), [["evidenced", "placement", ""], ["evidenced", "runs", ""], ["contradicted", "container", "sidecar"]]);
  assert.equal(about(report, "server", "container", "sidecar")[0].reason, `its "prod" placement row names it, and the container of "server-prod" that serves is "#1", not "sidecar"`);
});

// ── image: by digest, or the same reference ─────────────────────────────────

test("an image is the same by digest, wherever each side's registry is, and another digest is another image", async () => {
  const doc = plan();
  container(doc, CALLER).planned.image = `europe-docker.pkg.dev/example/app@${DIGEST}`;
  let report = check(doc, await callerImage(`registry.example.com/app@${DIGEST}`));
  assert.deepEqual(one(report, "caller", "image"), ["evidenced", "the same digest"]);
  assert.equal(about(report, "caller", "image")[0].label, "image (by digest)");

  report = check(doc, await callerImage(`registry.example.com/app@sha256:${"b".repeat(64)}`));
  assert.deepEqual(one(report, "caller", "image"), ["contradicted", "it runs another digest"]);
});

test("the lock's pin is the bundle's digest", async () => {
  const doc = plan();
  container(doc, CALLER).planned.image = `${IMAGE}@${DIGEST}`;
  const cluster = await callerImage(IMAGE);
  assert.deepEqual(one(check(doc, cluster), "caller", "image")[0], "unknown");
  assert.deepEqual(one(check(doc, cluster, { lock: { images: [{ ref: IMAGE, digest: DIGEST }] } }), "caller", "image"), ["evidenced", "the same digest"]);
});

test("a bundle whose image its inputs name is held to that image, as every placement runs it", async () => {
  const doc = plan();
  container(doc, CALLER).planned.image = `registry.k8s.io/e2e-test-images/agnhost@${DIGEST}`;
  // The caller declares no image, and the inputs named run in it.
  const hosting = (...inputs) => clusterOf(plan(), (file) => {
    delete bundleIn(file, "caller").external.image;
    file.inputs = Object.fromEntries(inputs.map((name) => [name, { ref: `file:///${name}/server.json`, tenancy: { host: "caller" } }]));
  });
  const pinned = (rows) => ({ inputs: Object.fromEntries(rows.map(([name, identifier, digest]) => [name, { oci: { identifier, digest } }])) });
  const AGNHOST = "registry.k8s.io/e2e-test-images/agnhost";
  const cluster = await hosting("agnhost");
  assert.deepEqual(one(check(doc, cluster, { lock: pinned([["agnhost", AGNHOST, DIGEST]]) }), "caller", "image"), ["evidenced", "the same digest"]);
  assert.deepEqual(one(check(doc, cluster, { lock: pinned([["agnhost", AGNHOST, `sha256:${"b".repeat(64)}`]]) }), "caller", "image"), ["contradicted", "it runs another digest"]);
  // Without the lock nothing names it.
  assert.deepEqual(one(check(doc, cluster), "caller", "image"), ["unknown", "cluster.toml writes no image for the bundle, and no input that runs in it has one in cluster.lock.toml"]);
  // Two images decide neither, and the finding names neither: it names no value.
  const both = pinned([["agnhost", AGNHOST, DIGEST], ["other", "registry.example.com/other", DIGEST]]);
  assert.deepEqual(one(check(doc, await hosting("agnhost", "other"), { lock: both }), "caller", "image"), ["unknown", "cluster.toml writes no image for the bundle, and the inputs that run in it name 2 images: a bundle runs one, and nothing decides which"]);
});

test("inspect reads the lock beside cluster.toml, as `cluster resolve` writes it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-values-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const doc = plan();
  container(doc, CALLER).planned.image = `${IMAGE}@${DIGEST}`;
  writeFileSync(join(dir, "plan.json"), JSON.stringify(doc));
  writeFileSync(join(dir, "cluster.toml"), draftOf(plan()).toml);
  const image = async () => {
    const out = [];
    const err = [];
    const deps = { log: (line) => out.push(line), errLog: (line) => err.push(line), isGitTracked: () => false };
    const status = await inspectMain(["--terraform", join(dir, "plan.json"), "--env", "prod", "--dir", dir, "--json"], deps);
    assert.equal(status, 0, err.join("\n"));
    return JSON.parse(out.join("\n")).findings.find((f) => f.subject.value?.bundle === "caller" && f.subject.value.field === "image");
  };
  assert.equal((await image()).kind, "unknown");
  writeFileSync(join(dir, "cluster.lock.toml"), stringifyToml(buildLockfile({ name: "values", version: "0.0.0" }, [], [{ ref: IMAGE, digest: DIGEST }])));
  const pinned = await image();
  assert.deepEqual([pinned.kind, pinned.basis], ["evidenced", { matched: "the same digest" }]);
});

test("without a digest on both sides, only the same reference is evidence", async () => {
  let report = check(plan(), await clusterOf());
  assert.deepEqual(one(report, "caller", "image"), ["evidenced", "the same reference; neither side pins it by digest"]);
  assert.equal(about(report, "caller", "image")[0].label, "image (by reference: no digest)");

  report = check(plan(), await callerImage("registry.example.com/agnhost:2.53"));
  assert.deepEqual(one(report, "caller", "image"), ["unknown", "the bundle's image is not pinned by digest (`cloister cluster resolve` pins one that names a registry), and a reference is not compared across placements: a registry path is per environment"]);

  report = check(plan(), await callerImage(`registry.example.com/agnhost@${DIGEST}`));
  assert.deepEqual(one(report, "caller", "image"), ["unknown", "the workload's image gives no digest, and a reference is not compared across placements: a registry path is per environment"]);

  report = check(plan(), await callerImage(null));
  assert.deepEqual(one(report, "caller", "image"), ["unknown", "cluster.toml writes no image for the bundle, and no input that runs in it has one in cluster.lock.toml"]);
});

// A workload's image was split at its last ":" and "@" whatever it held, so
// one Docker refuses was compared, and a digest it wrote matched ours.
test("a workload's image cloister does not read is compared with nothing, and the finding names no value", async () => {
  const REASON = "the workload's image is not a reference cloister reads: Docker refuses it, or its digest is not sha256 (ADR-0083 §2)";
  const LOCKED = ", and --locked holds a workload only to the digest cluster.toml writes or cluster.lock.toml pins for its bundle (ADR-0083 §5)";
  const ours = await callerImage(`${IMAGE}@${DIGEST}`);
  for (const image of [
    `registry.k8s.io/e2e-test-images/../agnhost:2.53@${DIGEST}`,
    `registry.k8s.io/E2E-test-images/agnhost:2.53@${DIGEST}`,
    `${IMAGE}@sha512:${"a".repeat(128)}`,
  ]) {
    const doc = plan();
    container(doc, CALLER).planned.image = image;
    assert.deepEqual(one(check(doc, ours), "caller", "image"), ["unknown", REASON], image);
    assert.deepEqual(one(check(doc, ours, { locked: true }), "caller", "image"), ["contradicted", `${REASON}${LOCKED}`], image);
  }
});

test("an image the plan withholds is unknown, never another image", async () => {
  const doc = plan();
  container(doc, CALLER).sensitive.image = true;
  assert.deepEqual(one(check(doc, await clusterOf()), "caller", "image"), ["unknown", "its image is marked sensitive and was not read"]);
});

// ── --locked: held as a locked run holds what it starts (ADR-0083 §5) ──────

test("--locked: a Cloud Run workload's image is evidenced only by the digest its bundle is pinned by, and any other is contradicted", async () => {
  const LOCKED = ", and --locked holds a workload only to the digest cluster.toml writes or cluster.lock.toml pins for its bundle (ADR-0083 §5)";
  const locked = (doc, cluster, options = {}) => check(doc, cluster, { ...options, locked: true });
  const pinned = plan();
  container(pinned, CALLER).planned.image = `${IMAGE}@${DIGEST}`;
  // The same digest is evidence, written in cluster.toml or pinned by the lock;
  // another digest is contradicted, as it is unlocked.
  assert.deepEqual(one(locked(pinned, await callerImage(`${IMAGE}@${DIGEST}`)), "caller", "image"), ["evidenced", "the same digest"]);
  assert.deepEqual(one(locked(pinned, await callerImage(IMAGE), { lock: { images: [{ ref: IMAGE, digest: DIGEST }] } }), "caller", "image"), ["evidenced", "the same digest"]);
  assert.deepEqual(one(locked(pinned, await callerImage(`${IMAGE}@sha256:${"b".repeat(64)}`)), "caller", "image"), ["contradicted", "it runs another digest"]);
  // The same tag on both sides is not evidence, and neither is one side's digest.
  assert.deepEqual(one(locked(plan(), await clusterOf()), "caller", "image"), ["contradicted", `neither side pins its image by digest${LOCKED}`]);
  assert.deepEqual(one(locked(plan(), await callerImage(`${IMAGE}@${DIGEST}`)), "caller", "image"), ["contradicted", `the workload's image gives no digest${LOCKED}`]);
  assert.deepEqual(one(locked(pinned, await callerImage(IMAGE)), "caller", "image"), ["contradicted", `the bundle's image is not pinned by digest (\`cloister cluster resolve\` pins one that names a registry)${LOCKED}`]);
  assert.deepEqual(one(locked(pinned, await callerImage(null)), "caller", "image"), ["contradicted", `cluster.toml writes no image for the bundle, and no input that runs in it has one in cluster.lock.toml${LOCKED}`]);
  // An image the plan does not show stays unknown: whether a digest pins it is not known.
  const withheld = plan();
  container(withheld, CALLER).sensitive.image = true;
  assert.deepEqual(one(locked(withheld, await clusterOf()), "caller", "image"), ["unknown", "its image is marked sensitive and was not read"]);
  // Nothing but the image is held differently, and the report says it was locked.
  const cluster = await clusterOf();
  const others = (report) => report.findings.filter((f) => f.value?.field !== "image");
  assert.deepEqual(others(locked(plan(), cluster)), others(check(plan(), cluster)));
  assert.deepEqual([locked(plan(), cluster).locked, check(plan(), cluster).locked], [true, false]);
  assert.throws(() => buildReport(importFacts(plan()), cluster, { locked: true }), /a locked check compares each workload's image with its bundle's, which needs an environment and a cluster/);
});

// ── command and arguments, compared as one start ────────────────────────────

test("a start is compared as both would start from the same image: the same or different only where the image's entrypoint and arguments cannot change that", async () => {
  // [bundle entryPoint, bundle args, workload command, workload args, finding]
  // The plan's caller runs command ["/agnhost"] and args ["pause"].
  const cases = [
    // A command and arguments on both sides: the whole start is written out.
    ["/agnhost", ["pause"], ["/agnhost"], ["pause"], ["evidenced", "the same command and arguments"]],
    ["/agnhost", ["pause", "--x"], ["/agnhost", "pause"], ["--x"], ["evidenced", "the same command and arguments"]],
    ["/agnhost", ["pause", "--again"], ["/agnhost"], ["pause"], ["contradicted", "its command and arguments differ"]],
    // A command alone may be followed by the image's own arguments.
    ["/agnhost", [], ["/agnhost"], null, ["evidenced", "the same command and arguments"]],
    ["/other", [], ["/agnhost"], null, ["contradicted", "its command differs, and neither passes arguments"]],
    ["/agnhost", ["pause"], ["/agnhost", "pause"], null, ["unknown", "the workload sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it"]],
    ["/agnhost", [], ["/agnhost"], ["pause"], ["unknown", "the bundle sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it"]],
    ["/other", [], ["/agnhost"], ["pause"], ["contradicted", "the bundle sets its command and no arguments, and the workload's start does not begin with that command"]],
    // A command beside the image's entrypoint: the same only if that
    // entrypoint is what the command's start has before the arguments.
    ["/agnhost", ["pause"], null, ["pause"], ["unknown", "the bundle sets its command, and the workload runs the image's entrypoint, which these inputs do not show"]],
    ["/agnhost", ["pause"], null, ["netexec"], ["contradicted", "the bundle sets its command, and the workload runs the image's entrypoint with arguments the bundle's start does not end with, so no entrypoint makes them the same"]],
    [null, ["/agnhost", "pause"], ["/agnhost"], ["pause"], ["unknown", "the workload sets its command, and the bundle runs the image's entrypoint, which these inputs do not show"]],
    [null, ["netexec"], ["/agnhost"], ["pause"], ["contradicted", "the workload sets its command, and the bundle runs the image's entrypoint with arguments the workload's start does not end with, so no entrypoint makes them the same"]],
    [null, [], ["/agnhost"], ["pause"], ["unknown", "the workload sets its command, and the bundle runs the image's entrypoint, which these inputs do not show"]],
    ["/agnhost", [], null, ["pause"], ["unknown", "the bundle sets its command, and the workload runs the image's entrypoint, which these inputs do not show"]],
    // Both run the image's entrypoint.
    [null, ["pause"], null, ["pause"], ["evidenced", "both run the image's entrypoint, with the same arguments"]],
    [null, [], null, null, ["evidenced", "both run the image's entrypoint, with the image's own arguments"]],
    [null, ["pause"], null, ["netexec"], ["contradicted", "its arguments differ"]],
    [null, [], null, ["pause"], ["unknown", "the workload passes arguments to the image's entrypoint, and the bundle runs it with the image's own, which these inputs do not show"]],
    [null, ["pause"], null, null, ["unknown", "the bundle passes arguments to the image's entrypoint, and the workload runs it with the image's own, which these inputs do not show"]],
  ];
  for (const [entryPoint, args, command, theirArgs, expected] of cases) {
    const doc = plan();
    // A plan writes an attribute the configuration does not set as null.
    Object.assign(container(doc, CALLER).planned, { command, args: theirArgs });
    assert.deepEqual(one(check(doc, await callerStart(entryPoint, args)), "caller", "command"), expected, JSON.stringify([entryPoint, args, command, theirArgs]));
  }
});

test("an argument that names a port's address is compared as the workload's placement gives the port", async () => {
  // The plan's server runs ["/agnhost"] with ["netexec", "--http-port=8080"],
  // and Cloud Run gives its port http1 every address, at the port's own
  // number (ADR-0078 §5).
  const serverArgs = (args) => clusterOf(plan(), (file) => { bundleIn(file, "server").external.args = args; });
  const cases = [
    [["netexec", "--http-port=${CLOISTER_PORT_http1}"], ["netexec", "--http-port=8080"], "evidenced"],
    [["netexec", "--http-addr=${CLOISTER_ADDR_http1}"], ["netexec", "--http-addr=0.0.0.0:8080"], "evidenced"],
    // Loopback is where nothing outside the container reaches the port.
    [["netexec", "--http-addr=${CLOISTER_ADDR_http1}"], ["netexec", "--http-addr=127.0.0.1:8080"], "contradicted"],
    // A workload started with the token itself was given no address.
    [["netexec", "--http-addr=${CLOISTER_ADDR_http1}"], ["netexec", "--http-addr=${CLOISTER_ADDR_http1}"], "contradicted"],
  ];
  for (const [declared, theirs, kind] of cases) {
    const doc = plan();
    container(doc, SERVER).planned.args = theirs;
    assert.equal(one(check(doc, await serverArgs(declared)), "server", "command")[0], kind, JSON.stringify([declared, theirs]));
  }
});

test("a command of two words and no arguments is drafted as a command and its argument, and the draft says it is not known to be the same", async () => {
  const doc = plan();
  Object.assign(container(doc, CALLER).planned, { command: ["/agnhost", "pause"], args: null });
  const draft = draftOf(doc);
  const cluster = await edited(draft.toml);
  assert.deepEqual([external(cluster, "caller").entryPoint, external(cluster, "caller").args], ["/agnhost", ["pause"]]);
  assert.ok(draft.notes.includes(`"caller": its command is more than one word and it passes no arguments; it is drafted as entryPoint and args, which the image's own arguments do not follow, and these inputs do not show whether they follow its command`), draft.notes.join("\n"));
  assert.deepEqual(one(check(doc, cluster), "caller", "command"), ["unknown", "the workload sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it"]);
  // A command of one word and no arguments is written as it is.
  Object.assign(container(doc, CALLER).planned, { command: ["/agnhost"], args: null });
  assert.ok(!draftOf(doc).notes.some((n) => n.includes("more than one word")));
  assert.deepEqual(one(check(doc, await edited(draftOf(doc).toml)), "caller", "command"), ["evidenced", "the same command and arguments"]);
});

test("arguments the plan withholds leave the start unknown", async () => {
  const doc = plan();
  container(doc, CALLER).sensitive.args = true;
  assert.deepEqual(one(check(doc, await clusterOf()), "caller", "command"), ["unknown", "its arguments are marked sensitive, so what it is started with is not known"]);
});

// ── env, row by row ─────────────────────────────────────────────────────────

test("a literal is compared as text, and a variable the bundle does not declare is undeclared", async () => {
  const logLevel = (row) => clusterOf(plan(), (file) => setEnv(file, "caller", "LOG_LEVEL", row));
  assert.deepEqual(one(check(plan(), await logLevel({ value: "debug" })), "caller", "env", "LOG_LEVEL"), ["contradicted", "its text differs"]);
  assert.deepEqual(one(check(plan(), await logLevel({ secret: "log-level" })), "caller", "env", "LOG_LEVEL"), ["contradicted", "the bundle reads it from a secret, and the workload sets it as text"]);
  assert.deepEqual(one(check(plan(), await logLevel(null)), "caller", "env", "LOG_LEVEL"), ["undeclared", "the workload sets it, and the bundle declares no such variable"]);
});

test("a value is compared and drafted as it is written, whatever characters it holds", async () => {
  // A line break and a tab, as a script or a configuration has, and characters that a terminal acts on.
  const TEXT = "first\n\tsecond\u001b[2J\u0085third\u2028";
  const doc = plan();
  const { planned: has, written: wrote } = container(doc, CALLER);
  has.env.find((e) => e.name === "LOG_LEVEL").value = TEXT;
  wrote.env.find((e) => e.name.constant_value === "LOG_LEVEL").value.constant_value = TEXT;
  has.args = [TEXT];
  const { toml } = draftOf(doc);
  const drafted = bundleIn(parseToml(toml), "caller").external;
  assert.deepEqual(drafted.args, [TEXT]);
  assert.equal(drafted.env.find((e) => e.name === "LOG_LEVEL").value, TEXT);
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(toml), "a draft is printed, and holds no such character itself");
  const found = async (edit) => {
    const report = check(doc, await clusterOf(doc, edit));
    return [one(report, "caller", "command"), one(report, "caller", "env", "LOG_LEVEL")];
  };
  assert.deepEqual(await found(), [["evidenced", "the same command and arguments"], ["evidenced", "the same text"]]);
  // Another such character is another text.
  const other = TEXT.replace("\n", () => "\r");
  assert.deepEqual(await found((file) => {
    bundleIn(file, "caller").external.args = [other];
    setEnv(file, "caller", "LOG_LEVEL", { value: other });
  }), [["contradicted", "its command and arguments differ"], ["contradicted", "its text differs"]]);
});

test("a literal that names a port's address is compared as the workload's placement gives the port", async () => {
  // As an argument is, above: Cloud Run gives the server's port http1 every
  // address, at the port's own number (ADR-0078 §5).
  for (const [theirs, kind] of [["0.0.0.0:8080", "evidenced"], ["127.0.0.1:8080", "contradicted"], ["${CLOISTER_ADDR_http1}", "contradicted"]]) {
    const doc = plan();
    const { planned: has, sensitive, unknown, written: wrote } = container(doc, SERVER);
    has.env = [...(has.env ?? []), { name: "LISTEN", value: theirs, value_source: [] }];
    for (const marks of [sensitive, unknown]) marks.env = [...(Array.isArray(marks.env) ? marks.env : []), { value_source: [] }];
    wrote.env = has.env;
    const declared = await clusterOf(plan(), (file) => addEnv(file, "server", { name: "LISTEN", value: "${CLOISTER_ADDR_http1}" }));
    assert.equal(one(check(doc, declared), "server", "env", "LISTEN")[0], kind, theirs);
  }
});

test("a variable the bundle sets is contradicted only where the workload's whole env is read and is the only place one is set", async () => {
  const cluster = await clusterOf(plan(), (file) => {
    addEnv(file, "caller", { name: "EXTRA", value: "1" }, { name: "PORT", value: "8080" }, { name: "K_SERVICE", value: "caller" });
    addEnv(file, "batch", { name: "CLOUD_RUN_TASK_INDEX", value: "0" });
  });
  let report = check(plan(), cluster);
  assert.deepEqual(one(report, "caller", "env", "EXTRA"), ["contradicted", "the bundle sets it, and the workload does not"]);
  // The platform sets these in the container itself, so no plan lists them (the mapping names them).
  for (const [bundle, name] of [["caller", "PORT"], ["caller", "K_SERVICE"], ["batch", "CLOUD_RUN_TASK_INDEX"]]) {
    assert.deepEqual(one(report, bundle, "env", name), ["unknown", "the platform sets it itself, so these inputs do not show it"], name);
  }
  // An env list not read in whole may hold it.
  const doc = plan();
  container(doc, CALLER).sensitive.env = true;
  report = check(doc, cluster);
  assert.deepEqual(one(report, "caller", "env", "EXTRA"), ["unknown", "its env list is marked sensitive, in whole or in part, and was not read"]);
});

test("where a container's spec may set a variable outside its env list, one the list does not set is unknown", async () => {
  const doc = plan(KUBERNETES);
  const cluster = await edited(draftCluster(importFacts(doc), { env: "prod" }).toml, (file) => addEnv(file, "caller", { name: "EXTRA", value: "1" }));
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "EXTRA"), ["unknown", "the workload's env list does not set it, and its spec may set it elsewhere (from a ConfigMap or a Secret as a whole), which these inputs do not read"]);
});

test("a variable set twice in its container is unknown, and is not drafted", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  c.planned.env.push({ name: "LOG_LEVEL", value: "debug" });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "LOG_LEVEL" }, value: { constant_value: "debug" } });
  assert.deepEqual(one(check(doc, await clusterOf()), "caller", "env", "LOG_LEVEL"), ["unknown", "it is set more than once in its container"]);
  assert.ok(draftOf(doc).notes.includes('"caller": env LOG_LEVEL is not drafted: it is set more than once in its container'));
});

test("a secret is compared by its name and key, never its value", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  c.planned.env.push({ name: "DB_PASSWORD", value: "", value_source: [{ secret_key_ref: [{ secret: "db-password", version: "3" }] }] });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "DB_PASSWORD" }, value_source: [{ secret_key_ref: [{ secret: { constant_value: "db-password" }, version: { constant_value: "3" } }] }] });
  const cluster = await clusterOf(doc);
  assert.deepEqual(envRow(cluster, "caller", "DB_PASSWORD"), { name: "DB_PASSWORD", value: "", secret: "db-password", secretKey: "3", connection: "", path: "" });
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "DB_PASSWORD"), ["evidenced", "the same secret, at the same key or version"]);

  for (const [row, expected] of [
    [{ secret: "other", secretKey: "3" }, ["contradicted", 'it reads another secret, and no [[bundles.placements.secrets]] row says its secret goes by another name in "prod"']],
    // A row that names no key reads "latest", as every placement lowers it.
    [{ secret: "db-password" }, ["contradicted", 'it reads another key or version of its secret, and no [[bundles.placements.secrets]] row says another is read in "prod"']],
    [{ secret: "db-password", secretKey: "4" }, ["contradicted", 'it reads another key or version of its secret, and no [[bundles.placements.secrets]] row says another is read in "prod"']],
    [{ value: "text" }, ["contradicted", 'the bundle sets it as text, the workload reads it from a secret, and no [[bundles.placements.secrets]] row says it is read from one in "prod"']],
  ]) {
    const declared = await clusterOf(doc, (file) => setEnv(file, "caller", "DB_PASSWORD", row));
    assert.deepEqual(one(check(doc, declared), "caller", "env", "DB_PASSWORD"), expected, JSON.stringify(row));
  }
  // The configuration says which secret and version a workload reads.
  const ref = (side) => side.env.at(-1).value_source[0].secret_key_ref[0];
  const unkeyed = await clusterOf(doc, (file) => setEnv(file, "caller", "DB_PASSWORD", { secret: "db-password" }));
  ref(c.planned).version = "latest";
  ref(c.written).version = { constant_value: "latest" };
  assert.deepEqual(one(check(doc, unkeyed), "caller", "env", "DB_PASSWORD"), ["evidenced", "the same secret, at the key or version a row that names none reads"]);

  // A workload that names no key (its configuration writes none, and the plan
  // an unset one as null) reads the one its platform reads, which Cloud Run's
  // reference does not state.
  ref(c.planned).version = null;
  delete ref(c.written).version;
  for (const declared of [unkeyed, cluster]) {
    assert.deepEqual(one(check(doc, declared), "caller", "env", "DB_PASSWORD"), ["unknown", "the workload names no key or version of its secret, and these inputs do not show which one it reads"]);
  }
  // The draft writes it without one, and says what that reads.
  const draft = draftOf(doc);
  assert.deepEqual(envRow(await edited(draft.toml), "caller", "DB_PASSWORD"), { name: "DB_PASSWORD", value: "", secret: "db-password", secretKey: "", connection: "", path: "" });
  assert.ok(draft.notes.includes('"caller": env DB_PASSWORD names no key or version of its secret, and is drafted without one, which cloister reads as "latest"; these inputs do not show which one the workload reads'), draft.notes.join("\n"));
});

test("a secret named differently in one environment is held to what its placement there names (ADR-0074 §4)", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  // GCP reads it from another project, by a name no Kubernetes Secret may have.
  const GCP = "projects/shop-prod/secrets/DB_PASSWORD";
  c.planned.env.push({ name: "DB_PASSWORD", value: "", value_source: [{ secret_key_ref: [{ secret: GCP, version: "3" }] }] });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "DB_PASSWORD" }, value_source: [{ secret_key_ref: [{ secret: { constant_value: GCP }, version: { constant_value: "3" } }] }] });
  // The bundle reads "db-password" at key "password" wherever its placement
  // says nothing; its prod placement may say otherwise.
  const finding = async (secrets) => one(check(doc, await clusterOf(doc, (file) => {
    setEnv(file, "caller", "DB_PASSWORD", { secret: "db-password", secretKey: "password" });
    if (secrets) prodRowIn(file, "caller").secrets = secrets;
  })), "caller", "env", "DB_PASSWORD");
  const row = (fields) => [{ variable: "DB_PASSWORD", ...fields }];

  assert.deepEqual(await finding(), ["contradicted", 'it reads another secret, and no [[bundles.placements.secrets]] row says its secret goes by another name in "prod"']);
  assert.deepEqual(await finding(row({ secret: GCP, secretKey: "3" })), ["evidenced", "the secret its placement here names, at the key or version its placement here names"]);
  // What the placement leaves empty is the row's.
  assert.deepEqual(await finding(row({ secret: GCP })), ["contradicted", 'it reads another key or version of its secret, and no [[bundles.placements.secrets]] row says another is read in "prod"']);
  assert.deepEqual(await finding(row({ secret: "projects/shop-prod/secrets/OTHER", secretKey: "3" })), ["contradicted", "it reads another secret than its placement here names"]);
  assert.deepEqual(await finding(row({ secret: GCP, secretKey: "4" })), ["contradicted", "it reads another key or version of its secret than its placement here names"]);

  // A placement that names only the key keeps the row's name.
  const ref = (side) => side.env.at(-1).value_source[0].secret_key_ref[0];
  ref(c.planned).secret = "db-password";
  ref(c.written).secret = { constant_value: "db-password" };
  assert.deepEqual(await finding(row({ secretKey: "3" })), ["evidenced", "the same secret, at the key or version its placement here names"]);
  assert.deepEqual(await finding(), ["contradicted", 'it reads another key or version of its secret, and no [[bundles.placements.secrets]] row says another is read in "prod"']);

  // Neither name reaches the report.
  const report = check(doc, await clusterOf(doc, (file) => {
    setEnv(file, "caller", "DB_PASSWORD", { secret: "db-password", secretKey: "password" });
    prodRowIn(file, "caller").secrets = row({ secret: GCP, secretKey: "3" });
  }));
  for (const text of [renderReport(report), JSON.stringify(declaredReport(report))]) {
    assert.ok(!text.includes(GCP) && !text.includes("db-password"), text);
  }
});

test("a variable its placement here reads from a secret is held to that secret, whatever its env row gives it elsewhere (ADR-0074 §4)", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  c.planned.env.push({ name: "DB_PASSWORD", value: "", value_source: [{ secret_key_ref: [{ secret: "db-password", version: "3" }] }] });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "DB_PASSWORD" }, value_source: [{ secret_key_ref: [{ secret: { constant_value: "db-password" }, version: { constant_value: "3" } }] }] });
  const connection = (await clusterOf(doc)).connections.find((x) => x.from === "caller").name;
  const finding = async (row, secrets, name = "DB_PASSWORD") => one(check(doc, await clusterOf(doc, (file) => {
    setEnv(file, "caller", name, row);
    if (secrets) prodRowIn(file, "caller").secrets = [{ variable: name, ...secrets }];
  })), "caller", "env", name);

  for (const [row, declares] of [
    [{ value: "not-a-secret" }, "the bundle sets it as text"],
    [{ connection, path: "/v1" }, `the bundle binds it to connection "${connection}"`],
  ]) {
    assert.deepEqual(await finding(row), ["contradicted", `${declares}, the workload reads it from a secret, and no [[bundles.placements.secrets]] row says it is read from one in "prod"`]);
    assert.deepEqual(await finding(row, { secret: "db-password", secretKey: "3" }), ["evidenced", "the secret its placement here names, at the key or version its placement here names"]);
    assert.deepEqual(await finding(row, { secret: "other", secretKey: "3" }), ["contradicted", "it reads another secret than its placement here names"]);
    assert.deepEqual(await finding(row, { secret: "db-password" }), ["contradicted", 'it reads another key or version of its secret, and no [[bundles.placements.secrets]] row says another is read in "prod"']);
  }
  // A workload that sets as text what is a secret there.
  assert.deepEqual(await finding({ value: "info" }, { secret: "log-level" }, "LOG_LEVEL"), ["contradicted", "its placement here reads it from a secret, and the workload sets it as text"]);
});

test("a secret whose name the configuration takes from elsewhere is unknown, and is not drafted", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  // The plan shows the name it resolved to here; another environment may resolve another.
  c.planned.env.push({ name: "DB_PASSWORD", value: "", value_source: [{ secret_key_ref: [{ secret: "db-password", version: null }] }] });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "DB_PASSWORD" }, value_source: [{ secret_key_ref: [{ secret: { references: ["var.secret_name"] } }] }] });
  const why = "it reads a secret whose name is taken from var.secret_name";
  assert.ok(draftOf(doc).notes.includes(`"caller": env DB_PASSWORD is not drafted: ${why}`));
  const cluster = await clusterOf(plan(), (file) => addEnv(file, "caller", { name: "DB_PASSWORD", secret: "db-password" }));
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "DB_PASSWORD"), ["unknown", why]);
});

test("a variable bound to a connection holds the whole address of the workload its target is there, with the same path", async () => {
  const doc = plan();
  knowUrl(doc, SERVER, "server-prod");
  knowUrl(doc, STRANGER, "stranger");
  callerServerUrl(doc, URL_OF("server-prod"));
  const cluster = await clusterOf(doc);
  // Drafted from an address the plan knows, the path is known: none.
  assert.deepEqual(envRow(cluster, "caller", "SERVER_URL"), { name: "SERVER_URL", value: "", secret: "", secretKey: "", connection: "server", path: "" });
  const matched = (report) => one(report, "caller", "env", "SERVER_URL");
  assert.deepEqual(matched(check(doc, cluster)), ["evidenced", `the address of "server-prod" (what "server" is called in "prod"), the target of connection "server", with the same path`]);

  callerServerUrl(doc, `${URL_OF("server-prod")}/v1`);
  assert.deepEqual(matched(check(doc, cluster)), ["contradicted", "the path after the address differs"]);

  callerServerUrl(doc, URL_OF("stranger"));
  assert.deepEqual(matched(check(doc, cluster)), ["contradicted", `it is the address of "stranger" (the bundle "stranger"), and the bundle binds it to connection "server", which reaches "server" in "prod"`]);

  callerServerUrl(doc, "see the server");
  assert.deepEqual(matched(check(doc, cluster)), ["unknown", `its text is not the whole address of one workload in these inputs, so whether it reaches "server" is not shown`]);

  // The connection reaches server in staging only: in prod it has no target.
  const elsewhere = await edited(draftOf(plan()).toml, (file) => {
    bundleIn(file, "caller").placements.push({ env: "staging", kind: "cloudRun", name: "caller-staging" });
    bundleIn(file, "server").placements.push({ env: "staging", kind: "cloudRun", name: "server-staging" });
    file.connections.find((c) => c.from === "caller").targets = [{ env: "staging", bundle: "server", port: "http1" }];
  });
  callerServerUrl(doc, URL_OF("server-prod"));
  assert.deepEqual(matched(check(doc, elsewhere)), ["unknown", `connection "server" has no target in "prod", so the bundle holds no address for it there`]);
});

// ── an address inside a text (ADR-0078 §5) ─────────────────────────────────
//
// A bundle's argument or value may name the address of one of its connections,
// and each placement writes its own there. So the text around it is compared,
// and what stands in its place is held to the connection.

/** The token that gives `form` of where caller dials its connection to server. */
const SERVER_AT = (form) => `\${CLOISTER_CONNECTION_${form}_server}`;
const CALLED = '"server-prod" (what "server" is called in "prod")';
const HOST_OF = (name) => new URL(URL_OF(name)).hostname;
/** The twin's plan with caller's SERVER_URL known, as \`value\`, and both addresses it may be. */
function planWith(value) {
  const doc = plan();
  knowUrl(doc, SERVER, "server-prod");
  knowUrl(doc, STRANGER, "stranger");
  callerServerUrl(doc, value);
  return doc;
}
const NOT_SERVER = 'it is given the address of "stranger" (the bundle "stranger") for connection "server", which reaches "server" in "prod"';
const NO_WORKLOAD = 'what it is given for connection "server" is not the address of one workload in these inputs, so whether it reaches "server" is not shown';

test("a text that names a connection's address holds the address of the workload its target is there, and the text around it", async () => {
  // Cloud Run serves a workload's port on 443, where a peer dials it: its
  // placement's row says so.
  const on443 = (file) => { prodRowIn(file, "server").ports = [{ name: "http1", port: 443 }]; };
  for (const [declared, theirs, expected, edit] of [
    [SERVER_AT("URL"), URL_OF("server-prod"), ["evidenced", `the same text, and the address of ${CALLED} for connection "server"`]],
    [`${SERVER_AT("URL")}/v1`, `${URL_OF("server-prod")}/v1`, ["evidenced", `the same text, and the address of ${CALLED} for connection "server"`]],
    [`${SERVER_AT("URL")}/v1`, `${URL_OF("server-prod")}/v2`, ["contradicted", "its text differs"]],
    [`${SERVER_AT("URL")}/v1`, `${URL_OF("stranger")}/v1`, ["contradicted", NOT_SERVER]],
    [`${SERVER_AT("URL")}/v1`, "https://elsewhere.example/v1", ["unknown", NO_WORKLOAD]],
    [SERVER_AT("HOST"), HOST_OF("server-prod"), ["evidenced", `the same text, and the host of ${CALLED} for connection "server"`]],
    [SERVER_AT("HOST"), HOST_OF("stranger"), ["contradicted", NOT_SERVER]],
    [SERVER_AT("HOST"), "elsewhere.example", ["unknown", NO_WORKLOAD]],
    [SERVER_AT("HOST"), URL_OF("server-prod"), ["contradicted", "its text differs"]],
    // The number is the one cluster.toml says a peer dials in this environment.
    [SERVER_AT("PORT"), "8080", ["evidenced", `the same text, and port 8080 of ${CALLED} for connection "server"`]],
    [SERVER_AT("PORT"), "443", ["contradicted", `it is given port 443 for connection "server", which reaches port 8080 of ${CALLED} in "prod"`]],
    [`tcp(${SERVER_AT("ADDR")})`, `tcp(${HOST_OF("server-prod")}:443)`, ["contradicted", `it is given port 443 for connection "server", which reaches port 8080 of ${CALLED} in "prod"`]],
    [SERVER_AT("PORT"), "443", ["evidenced", `the same text, and port 443 of ${CALLED} for connection "server"`], on443],
    [`tcp(${SERVER_AT("ADDR")})`, `tcp(${HOST_OF("server-prod")}:443)`, ["evidenced", `the same text, and the address of ${CALLED} for connection "server"`], on443],
    [`tcp(${SERVER_AT("ADDR")})`, `tcp(${HOST_OF("stranger")}:443)`, ["contradicted", NOT_SERVER], on443],
    // Of two addresses in one text, the one that is another's decides, and then the one not known.
    [`${SERVER_AT("HOST")},${SERVER_AT("HOST")}`, `elsewhere.example,${HOST_OF("stranger")}`, ["contradicted", NOT_SERVER]],
    [`${SERVER_AT("HOST")},${SERVER_AT("HOST")}`, `${HOST_OF("server-prod")},elsewhere.example`, ["unknown", NO_WORKLOAD]],
    // Nothing says where the first of these ends, and one way to read them gives each its own.
    [`${SERVER_AT("HOST")}-${SERVER_AT("PORT")}`, `${HOST_OF("server-prod")}-8080`, ["evidenced", `the same text, and the host of ${CALLED} for connection "server", and port 8080 of ${CALLED} for connection "server"`]],
    [`${SERVER_AT("HOST")}${SERVER_AT("PORT")}`, `${HOST_OF("server-prod")}8080`, ["evidenced", `the same text, and the host of ${CALLED} for connection "server", and port 8080 of ${CALLED} for connection "server"`]],
    [`${SERVER_AT("HOST")}-${SERVER_AT("HOST")}`, `${HOST_OF("server-prod")}-${HOST_OF("server-prod")}`, ["evidenced", `the same text, and the host of ${CALLED} for connection "server"`]],
  ]) {
    const cluster = await clusterOf(plan(), (file) => {
      setEnv(file, "caller", "SERVER_URL", { value: declared });
      edit?.(file);
    });
    assert.deepEqual(one(check(planWith(theirs), cluster), "caller", "env", "SERVER_URL"), expected, `${declared} ${theirs}`);
  }

  // The connection reaches server in staging only: in prod it has no target.
  const elsewhere = await clusterOf(plan(), (file) => {
    setEnv(file, "caller", "SERVER_URL", { value: SERVER_AT("URL") });
    bundleIn(file, "caller").placements.push({ env: "staging", kind: "cloudRun", name: "caller-staging" });
    bundleIn(file, "server").placements.push({ env: "staging", kind: "cloudRun", name: "server-staging" });
    file.connections.find((c) => c.from === "caller").targets = [{ env: "staging", bundle: "server", port: "http1" }];
  });
  assert.deepEqual(one(check(planWith(URL_OF("server-prod")), elsewhere), "caller", "env", "SERVER_URL"), ["unknown", `connection "server" has no target in "prod", so the bundle holds no address for it there`]);
});

test("a start that names a connection's address is the workload's where the address is the connection's, and another's address makes it another start whatever the image adds", async () => {
  const its = URL_OF("server-prod");
  const another = URL_OF("stranger");
  const at = SERVER_AT("URL");
  const imageArguments = "the workload sets its command and no arguments, and these inputs do not show whether the image's own arguments follow it";
  const imageEntrypoint = (command, image) => `the ${command} sets its command, and the ${image} runs the image's entrypoint, which these inputs do not show`;
  // [bundle entryPoint, bundle args, workload command, workload args, finding]
  for (const [entryPoint, args, command, theirArgs, expected] of [
    ["/agnhost", ["connect", at], ["/agnhost"], ["connect", its], ["evidenced", `the same command and arguments, and the address of ${CALLED} for connection "server"`]],
    ["/agnhost", ["connect", at], ["/agnhost"], ["connect", another], ["contradicted", NOT_SERVER]],
    ["/agnhost", ["connect", at], ["/agnhost"], ["connect", "https://elsewhere.example"], ["unknown", NO_WORKLOAD]],
    ["/agnhost", ["connect", at], ["/agnhost"], ["again", its], ["contradicted", "its command and arguments differ"]],
    // The same start, split elsewhere.
    ["/agnhost", ["connect", `--to=${at}`], ["/agnhost", "connect"], [`--to=${its}`], ["evidenced", `the same command and arguments, and the address of ${CALLED} for connection "server"`]],
    ["/agnhost", ["connect", at], ["/agnhost", "connect"], [another], ["contradicted", NOT_SERVER]],
    // One side leaves a part to the image.
    ["/agnhost", ["connect", at], ["/agnhost", "connect", its], null, ["unknown", imageArguments]],
    ["/agnhost", ["connect", at], ["/agnhost", "connect", another], null, ["contradicted", NOT_SERVER]],
    ["/agnhost", ["connect", at], null, ["connect", its], ["unknown", imageEntrypoint("bundle", "workload")]],
    ["/agnhost", ["connect", at], null, ["connect", another], ["contradicted", NOT_SERVER]],
    [null, ["connect", at], ["/agnhost"], ["connect", its], ["unknown", imageEntrypoint("workload", "bundle")]],
    [null, ["connect", at], ["/agnhost"], ["connect", another], ["contradicted", NOT_SERVER]],
    // Both run the image's entrypoint.
    [null, ["connect", at], null, ["connect", its], ["evidenced", `both run the image's entrypoint, with the same arguments, and the address of ${CALLED} for connection "server"`]],
    [null, ["connect", at], null, ["connect", another], ["contradicted", NOT_SERVER]],
    [null, ["connect", at], null, ["connect", "server"], ["contradicted", "its arguments differ"]],
  ]) {
    const doc = planWith(its);
    Object.assign(container(doc, CALLER).planned, { command, args: theirArgs });
    assert.deepEqual(one(check(doc, await callerStart(entryPoint, args)), "caller", "command"), expected, JSON.stringify([entryPoint, args, command, theirArgs]));
  }
});

test("a variable that holds the address of a port whose protocol has no URL form is not drafted, and the draft says what to write", async () => {
  // A checkout's own mapping may sort a port into such a protocol.
  const mapping = structuredClone(GOOGLE_MAPPING);
  mapping.types.google_cloud_run_v2_service.report.bundle.wires.http1 = "art.mysql";
  const draft = draftCluster(importFacts(plan(), makeRegistry([mapping])), { env: "prod", containers: new Map([["batch-prod", "main"]]), bundles: BUNDLES });
  assert.ok(draft.notes.includes('"caller": env SERVER_URL is not drafted: it is the address of "server", and connection "server" speaks "art.mysql", which has no URL form. ' +
    "In place of `connection`, write the text its program takes as the row's `value`, with ${CLOISTER_CONNECTION_ADDR_server} where its host and port stand, or " +
    "${CLOISTER_CONNECTION_HOST_server} and ${CLOISTER_CONNECTION_PORT_server} (ADR-0078 §5)"), draft.notes.join("\n"));
  // The draft is one cloister reads, and so it is with what the note says to write.
  for (const rows of [[], [{ name: "SERVER_URL", value: `tcp(${SERVER_AT("ADDR")})` }], [{ name: "HOST", value: SERVER_AT("HOST") }, { name: "PORT", value: SERVER_AT("PORT") }]]) {
    const cluster = await edited(draft.toml, (file) => addEnv(file, "caller", ...rows));
    assert.deepEqual(rows.map(({ name }) => envRow(cluster, "caller", name).value), rows.map(({ value }) => value));
    assert.equal(envRow(cluster, "caller", "SERVER_URL")?.connection ?? "", "");
  }
});

// ── a reference kubelet expands (ADR-0074 §4, amendment of 2026-12-09) ─────
//
// kubelet expands `$(NAME)` in a container's command, its args and each env
// value, from the container's variables: an env value from the rows before
// it, the command and args from all of them, and `$$` is one `$`. So a
// workload kubelet starts is compared, and drafted, as it is started. Cloud
// Run expands no reference, so its values are read as written.

const K_CALLER = "kubernetes_deployment_v1.caller";
/** The Kubernetes plan's caller container, as the plan gives it, marks it, and writes it. */
function kubeletContainer(doc) {
  const pod = (block) => block.spec[0].template[0].spec[0].container[0];
  return { planned: pod(planned(doc, K_CALLER).values), sensitive: pod(planned(doc, K_CALLER).sensitive_values), unknown: pod(changed(doc, K_CALLER).after_unknown), written: pod(written(doc, K_CALLER)) };
}
/**
 * The Kubernetes plan, with `rows` after caller's own env rows (SERVER_URL,
 * the server's address; LOG_LEVEL, "info"; DB_PASSWORD, read from a secret),
 * each a literal, and caller started with `args` where they are given.
 */
function kubeletPlan(rows, args = undefined) {
  const doc = plan(KUBERNETES);
  const c = kubeletContainer(doc);
  for (const [name, value] of rows) {
    c.planned.env.push({ name, value, value_from: [] });
    c.sensitive.env.push({ value_from: [] });
    c.unknown.env.push({ value_from: [] });
    c.written.env.push({ name: { constant_value: name }, value: { constant_value: value } });
  }
  if (args) c.planned.args = args;
  return doc;
}
const kubeletDraft = (doc) => draftCluster(importFacts(doc), { env: "prod" });
const SECRET_UNREAD = "the value of DB_PASSWORD is not shown (it is read from a secret, whose value is not read)";

test("on Kubernetes a value is compared as kubelet starts the container with it, and drafted as that", async () => {
  const doc = kubeletPlan([["LEVEL", "--$(LOG_LEVEL)"], ["LITERAL", "$$(LOG_LEVEL)"]]);
  const draft = kubeletDraft(doc);
  const cluster = await edited(draft.toml);
  // A reference to a row before it is that row's text, and `$$` is one `$`.
  assert.deepEqual([envRow(cluster, "caller", "LEVEL").value, envRow(cluster, "caller", "LITERAL").value], ["--info", "$(LOG_LEVEL)"]);
  for (const name of ["LEVEL", "LITERAL"]) assert.deepEqual(one(check(doc, cluster), "caller", "env", name), ["evidenced", "the same text"], name);
  // Every placement gives a bundle its value as declared, so a bundle that
  // declares the reference is started with it, and the workload is not.
  const asWritten = await edited(draft.toml, (file) => setEnv(file, "caller", "LEVEL", { value: "--$(LOG_LEVEL)" }));
  assert.deepEqual(one(check(doc, asWritten), "caller", "env", "LEVEL"), ["contradicted", "its text differs"]);
});

test("a value kubelet expands from what these inputs do not show is unknown, and is not drafted", async () => {
  const unset = "no row before it in its env list sets LATER: kubelet takes it from a ConfigMap or a Secret read as a whole, or from a variable it sets for a Service, which these inputs do not read, or else leaves it as written";
  for (const [rows, name, why] of [
    // An env value is expanded from the rows before it, and from no row after it.
    [[["EARLY", "$(LATER)"], ["LATER", "x"]], "EARLY", `kubelet expands $(LATER) in it, and ${unset}`],
    [[["EARLY", "$(LATER)"]], "EARLY", `kubelet expands $(LATER) in it, and ${unset}`],
    [[["DSN", "postgres://app:$(DB_PASSWORD)@db.data.svc:5432/app"]], "DSN", `kubelet expands $(DB_PASSWORD) in it, and ${SECRET_UNREAD}`],
  ]) {
    const doc = kubeletPlan(rows);
    const draft = kubeletDraft(doc);
    assert.ok(draft.notes.includes(`"caller": env ${name} is not drafted: ${why}`), draft.notes.join("\n"));
    const cluster = await edited(draft.toml, (file) => addEnv(file, "caller", { name, value: "x" }));
    assert.deepEqual(one(check(doc, cluster), "caller", "env", name), ["unknown", why], name);
  }
  // A row whose name is not read may set any name, so no reference after it is resolved.
  const doc = kubeletPlan([["AFTER", "--$(SERVER_URL)"]]);
  kubeletContainer(doc).sensitive.env[1] = { name: true, value_from: [] };
  assert.ok(kubeletDraft(doc).notes.includes('"caller": env AFTER is not drafted: kubelet expands $(SERVER_URL) in it, and the name of a row of its env list is marked sensitive and was not read'));
});

test("an env value built from another variable's address is drafted by the connection it is dialled through, and one built from text that differs by environment is not", async () => {
  const doc = kubeletPlan([["API", "$(SERVER_URL)/v1"], ["NOTE", "calls $(SERVER_URL)"], ["REGION", "west"], ["ZONE", "$(REGION)-a"]]);
  kubeletContainer(doc).written.env.find(({ name }) => name.constant_value === "REGION").value = { references: ["var.region"] };
  const draft = kubeletDraft(doc);
  const cluster = await edited(draft.toml);
  // SERVER_URL is the server's address, so API is that address, with what follows it.
  assert.deepEqual(envRow(cluster, "caller", "API"), { name: "API", value: "", secret: "", secretKey: "", connection: "server", path: "/v1" });
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "API"), ["evidenced", 'the address of "server", the target of connection "server", with the same path']);
  // NOTE has more than the address, so it is a text with the connection's name in it.
  assert.equal(envRow(cluster, "caller", "NOTE").value, "calls ${CLOISTER_CONNECTION_URL_server}");
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "NOTE"), ["evidenced", 'the same text, and the address of "server" for connection "server"']);
  // ZONE is written the same everywhere, and kubelet starts the container with text that is not.
  assert.ok(draft.notes.includes('"caller": env ZONE is not drafted: it holds $(REGION), which kubelet expands to text that may differ by environment'), draft.notes.join("\n"));
  const declared = await edited(draft.toml, (file) => addEnv(file, "caller", { name: "ZONE", value: "west-a" }));
  assert.deepEqual(one(check(doc, declared), "caller", "env", "ZONE"), ["evidenced", "the same text"]);
});

test("on Kubernetes an address inside a text is read in what kubelet starts the container with, by any name of the workload's Service", async () => {
  const at = (form) => `\${CLOISTER_CONNECTION_${form}_server}`;
  const doc = kubeletPlan([["DB_HOST", "server.shop.svc"], ["DSN", "app@tcp($(DB_HOST):8080)/shop"]], ["--to=$(DB_HOST)"]);
  const cluster = await edited(kubeletDraft(plan(KUBERNETES)).toml, (file) => {
    addEnv(file, "caller", { name: "DB_HOST", value: at("HOST") }, { name: "DSN", value: `app@tcp(${at("ADDR")})/shop` });
    Object.assign(bundleIn(file, "caller").external, { args: [`--to=${at("HOST")}`] });
    delete bundleIn(file, "caller").external.entryPoint;
  });
  kubeletContainer(doc).planned.command = null;
  const report = check(doc, cluster);
  assert.deepEqual(one(report, "caller", "env", "DB_HOST"), ["evidenced", 'the same text, and the host of "server" for connection "server"']);
  assert.deepEqual(one(report, "caller", "env", "DSN"), ["evidenced", 'the same text, and the address of "server" for connection "server"']);
  assert.deepEqual(one(report, "caller", "command"), ["evidenced", 'both run the image\'s entrypoint, with the same arguments, and the host of "server" for connection "server"']);
});

test("on Kubernetes the arguments are expanded from every row, and one kubelet expands from what these inputs do not show leaves the start unknown", async () => {
  const doc = kubeletPlan([["LATER", "x"]], ["--level=$(LOG_LEVEL)", "--later=$(LATER)", "$$(LOG_LEVEL)"]);
  const cluster = await edited(kubeletDraft(doc).toml);
  assert.deepEqual([external(cluster, "caller").entryPoint, external(cluster, "caller").args], ["/agnhost", ["--level=info", "--later=x", "$(LOG_LEVEL)"]]);
  assert.deepEqual(one(check(doc, cluster), "caller", "command"), ["evidenced", "the same command and arguments"]);

  const unread = kubeletPlan([], ["--password=$(DB_PASSWORD)"]);
  const why = `kubelet expands $(DB_PASSWORD) in its arguments, and ${SECRET_UNREAD}`;
  assert.deepEqual(one(check(unread, cluster), "caller", "command"), ["unknown", `${why}, so what it is started with is not known`]);
  const draft = kubeletDraft(unread);
  assert.ok(draft.notes.includes(`"caller": ${why}, so neither entryPoint nor args is drafted; add them by hand`), draft.notes.join("\n"));
});

test("on Cloud Run a reference is text: Cloud Run expands none", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  c.planned.env.push({ name: "REF", value: "$(LOG_LEVEL)" });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "REF" }, value: { constant_value: "$(LOG_LEVEL)" } });
  c.planned.args = ["--level=$(LOG_LEVEL)"];
  const cluster = await clusterOf(doc);
  assert.deepEqual([envRow(cluster, "caller", "REF").value, external(cluster, "caller").args], ["$(LOG_LEVEL)", ["--level=$(LOG_LEVEL)"]]);
  assert.deepEqual(one(check(doc, cluster), "caller", "env", "REF"), ["evidenced", "the same text"]);
  assert.deepEqual(one(check(doc, cluster), "caller", "command"), ["evidenced", "the same command and arguments"]);
});

// ── ports, by number ────────────────────────────────────────────────────────

test("a port is compared by its number, and by its protocol where the inputs declare one", async () => {
  const cluster = await clusterOf();
  let report = check(plan(), cluster);
  assert.deepEqual(one(report, "server", "port", "http1"), ["evidenced", "the same number and protocol"]);
  // caller declares none, so Cloud Run serves its default, and that is said.
  assert.deepEqual(one(report, "caller", "port", "http1"), ["evidenced", "8080 is this provider's default, assumed because the workload declares none, with its protocol"]);
  assert.equal(about(report, "caller", "port", "http1")[0].label, `port "http1" (the provider's default)`);

  // The port's protocol, and with it every connection's to it (the file holds them equal).
  report = check(plan(), await clusterOf(plan(), (file) => {
    bundleIn(file, "server").ports[0].appProtocol = "art.http2";
    for (const c of file.connections) c.appProtocol = "art.http2";
  }));
  assert.deepEqual(one(report, "server", "port", "http1"), ["contradicted", `it is served as "http1", which is not art.http2`]);
});

test("a port that is served as the version of HTTP that carries its protocol is as declared", async () => {
  // What cluster.toml says "server" speaks there, and its connections with it, beside how the plan serves it.
  const said = async (appProtocol, wire, name = "server") => {
    const doc = plan();
    if (wire) container(doc, SERVER).planned.ports[0].name = wire;
    const cluster = await clusterOf(plan(), (file) => {
      bundleIn(file, name).ports[0].appProtocol = appProtocol;
      for (const c of file.connections) if (name === "server") c.appProtocol = appProtocol;
    });
    return one(check(doc, cluster), name, "port", "http1");
  };
  for (const [appProtocol, wire, expected] of [
    ["art.grpc", "h2c", ["evidenced", 'the same number, served as "h2c", which carries art.grpc']],
    ["art.mcp-jsonrpc", "http1", ["evidenced", 'the same number, served as "http1", which carries art.mcp-jsonrpc']],
    ["art.mcp-jsonrpc", "h2c", ["evidenced", 'the same number, served as "h2c", which carries art.mcp-jsonrpc']],
    // gRPC needs HTTP/2, and what is not HTTP is carried by neither.
    ["art.grpc", "http1", ["contradicted", 'it is served as "http1", which is not art.grpc']],
    ["art.http", "h2c", ["contradicted", 'it is served as "h2c", which is not art.http']],
  ]) assert.deepEqual(await said(appProtocol, wire), expected, `${appProtocol} on ${wire}`);
  // caller declares no port, so Cloud Run's default is what is compared, and that is said.
  assert.deepEqual(await said("art.mcp-jsonrpc", undefined, "caller"), ["evidenced", '8080 is this provider\'s default, assumed because the workload declares none, served as "http1", which carries art.mcp-jsonrpc']);
  assert.deepEqual(await said("x-myorg-rpc", undefined, "caller"), ["unknown", 'it is served as "http1", and cloister does not know whether that carries x-myorg-rpc']);
});

test("a port only one side has is contradicted or undeclared, by its number", async () => {
  // Cloud Run serves a container on the one port it declares (the mapping's `ports.only`).
  const report = check(plan(), await clusterOf(plan(), (file) => { bundleIn(file, "server").ports[0].port = 9090; }));
  assert.deepEqual(one(report, "server", "port", "http1"), ["contradicted", "the bundle listens on 9090, and the workload declares no such port"]);
  assert.deepEqual(one(report, "server", "port", "8080"), ["undeclared", "the workload declares port 8080, and the bundle declares no port it can be reached on with that number"]);
});

test("where a container may serve a port it does not declare, a port the bundle listens on and the workload does not declare is unknown", async () => {
  // A Kubernetes container's ports are informational: one it does not list
  // may still be served.
  const doc = plan(KUBERNETES);
  const cluster = await edited(draftCluster(importFacts(doc), { env: "prod" }).toml, (file) => { bundleIn(file, "server").ports[0].port = 9090; });
  const report = check(doc, cluster);
  // The draft names the port as the container does.
  assert.deepEqual(one(report, "server", "port", "http"), ["unknown", "the workload declares no port 9090, and a port a container does not declare may still be served"]);
  assert.deepEqual(one(report, "server", "port", "8080"), ["undeclared", "the workload declares port 8080, and the bundle declares no port it can be reached on with that number"]);
});

// ── CPU and memory, by number (ADR-0088 §5) ─────────────────────────────────

/** The server's one resources block, as the plan gives it, marks it, and writes it. */
function serverResources(doc) {
  const c = container(doc, SERVER);
  return { planned: c.planned.resources[0], sensitive: c.sensitive.resources[0], unknown: c.unknown.resources[0], written: c.written.resources[0] };
}
/** The twin's draft with the server's limits written as `limits`, or none. */
const serverLimits = (limits) => clusterOf(plan(), (file) => {
  const ext = bundleIn(file, "server").external;
  if (limits === null) delete ext.limits;
  else ext.limits = limits;
});
/** The limits a draft writes on a bundle, as a plain object, or undefined. */
function draftedLimits(draft, bundle) {
  const limits = bundleIn(parseToml(draft.toml), bundle).external.limits;
  return limits && { ...limits };
}

test("a limit is compared by its number: the same number written otherwise is the same limit, and another is contradicted, with both", async () => {
  // The draft copies the plan's text: one CPU and 512Mi, which kind applies too.
  let report = check(plan(), await clusterOf());
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["evidenced", 'the same limit, "1"']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["evidenced", 'the same limit, "512Mi"']);
  report = check(plan(), await serverLimits({ cpu: "1000m", memory: "0.5Gi" }));
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["evidenced", 'the same number: "1000m" and "1" are 1000 millicores']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["evidenced", 'the same number: "0.5Gi" and "512Mi" are 536870912 bytes']);
  // A decimal suffix is not a binary one: 512M is fewer bytes than 512Mi.
  report = check(plan(), await serverLimits({ cpu: "500m", memory: "512M" }));
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["contradicted", 'the bundle\'s cpu limit is "500m" (500 millicores), and the workload\'s is "1" (1000 millicores)']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["contradicted", 'the bundle\'s memory limit is "512M" (512000000 bytes), and the workload\'s is "512Mi" (536870912 bytes)']);
});

test("a limit only the workload states is undeclared, and one it does not state is its platform's default, which is unknown", async () => {
  let report = check(plan(), await serverLimits(null));
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["undeclared", 'the workload\'s cpu limit is "1", and the bundle declares none']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["undeclared", 'the workload\'s memory limit is "512Mi", and the bundle declares none']);

  // The configuration sets no memory limit, so Cloud Run's default applies,
  // which no input shows. The draft has none to write, and says nothing.
  const doc = plan();
  delete serverResources(doc).planned.limits.memory;
  report = check(doc, await clusterOf());
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["evidenced", 'the same limit, "1"']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["unknown", "the workload states no memory limit, so the platform's default applies, which these inputs do not show"]);
  const draft = draftOf(doc);
  assert.deepEqual(draftedLimits(draft, "server"), { cpu: "1" });
  assert.ok(!draft.notes.some((n) => n.startsWith('"server"') && n.includes("limit")), draft.notes.join("\n"));
});

test("a limit the plan knows only after apply is unknown where the bundle declares it, and not reported where it does not", async () => {
  // caller writes no resources block, and Cloud Run computes one.
  const doc = plan();
  assert.equal(container(doc, CALLER).unknown.resources, true);
  const drafted = check(doc, await clusterOf(doc));
  assert.deepEqual([...about(drafted, "caller", "limit", "cpu"), ...about(drafted, "caller", "limit", "memory")], []);
  const report = check(doc, await clusterOf(doc, (file) => { bundleIn(file, "caller").external.limits = { cpu: "1", memory: "512Mi" }; }));
  assert.deepEqual(one(report, "caller", "limit", "cpu"), ["unknown", "the workload's cpu limit is known only after apply and was not read"]);
  assert.deepEqual(one(report, "caller", "limit", "memory"), ["unknown", "the workload's memory limit is known only after apply and was not read"]);

  // A map the configuration does not write, and the provider computes, is
  // not set (ADR-0073, amendment of 2026-12-04): the platform's default.
  const computed = plan();
  serverResources(computed).unknown.limits = true;
  delete serverResources(computed).planned.limits;
  delete serverResources(computed).written.limits;
  assert.deepEqual(one(check(computed, await clusterOf()), "server", "limit", "cpu"), ["unknown", "the workload states no cpu limit, so the platform's default applies, which these inputs do not show"]);
  // One it writes is not: it is there, unread.
  const written = plan();
  serverResources(written).unknown.limits = true;
  delete serverResources(written).planned.limits;
  assert.deepEqual(one(check(written, await clusterOf()), "server", "limit", "cpu"), ["unknown", "the workload's cpu limit is known only after apply and was not read"]);
});

test("a limit the plan withholds withholds only itself: the other is still compared, and drafted", async () => {
  // Marked sensitive: what the plan shows for it is not read.
  const doc = plan();
  serverResources(doc).sensitive.limits.memory = true;
  serverResources(doc).planned.limits.memory = "1Gi";
  let report = check(doc, await clusterOf());
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["evidenced", 'the same limit, "1"']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["unknown", "the workload's memory limit is marked sensitive and was not read"]);
  let draft = draftOf(doc);
  assert.deepEqual(draftedLimits(draft, "server"), { cpu: "1" });
  assert.ok(draft.notes.includes('"server": its memory limit is marked sensitive and was not read, so it is not drafted'), draft.notes.join("\n"));

  // Known only after apply.
  const later = plan();
  serverResources(later).unknown.limits.cpu = true;
  delete serverResources(later).planned.limits.cpu;
  report = check(later, await clusterOf());
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["unknown", "the workload's cpu limit is known only after apply and was not read"]);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["evidenced", 'the same limit, "512Mi"']);

  // Each for its own reason, or the whole map for one.
  const both = later;
  serverResources(both).sensitive.limits.memory = true;
  draft = draftOf(both);
  assert.equal(draftedLimits(draft, "server"), undefined);
  assert.ok(draft.notes.includes('"server": its cpu limit is known only after apply and its memory limit is marked sensitive, and neither was read, so neither is drafted'), draft.notes.join("\n"));
  const whole = plan();
  serverResources(whole).sensitive.limits = true;
  report = check(whole, await clusterOf());
  assert.deepEqual(["cpu", "memory"].map((field) => one(report, "server", "limit", field)), [
    ["unknown", "the workload's cpu limit is marked sensitive and was not read"],
    ["unknown", "the workload's memory limit is marked sensitive and was not read"],
  ]);
  draft = draftOf(whole);
  assert.ok(draft.notes.includes('"server": its cpu limit and memory limit are marked sensitive and were not read, so neither is drafted'), draft.notes.join("\n"));
});

test("a limit stated as a quantity ADR-0088 §2 refuses is not known exactly: unknown, and not drafted", async () => {
  // More precise than a millicore, and a fraction of a byte: Kubernetes
  // rounds the first and keeps the second, so neither is one exact limit.
  const doc = plan();
  serverResources(doc).planned.limits.cpu = "0.0005";
  serverResources(doc).planned.limits.memory = "0.1Ki";
  const report = check(doc, await clusterOf());
  assert.deepEqual(one(report, "server", "limit", "cpu"), ["unknown", 'the workload\'s cpu limit "0.0005" has more than three decimal places, which Kubernetes rounds up: a CPU limit is a whole number of millicores, so the number it is given is not known exactly']);
  assert.deepEqual(one(report, "server", "limit", "memory"), ["unknown", 'the workload\'s memory limit "0.1Ki" is not a whole number of bytes: compose and LLO size memory in bytes, and Kubernetes would keep the fraction, so the number it is given is not known exactly']);
  const draft = draftOf(doc);
  assert.equal(draftedLimits(draft, "server"), undefined);
  for (const note of [
    '"server": its cpu limit "0.0005" has more than three decimal places, which Kubernetes rounds up: a CPU limit is a whole number of millicores, and is not drafted (ADR-0088 §2)',
    '"server": its memory limit "0.1Ki" is not a whole number of bytes: compose and LLO size memory in bytes, and Kubernetes would keep the fraction, and is not drafted (ADR-0088 §2)',
  ]) assert.ok(draft.notes.includes(note), draft.notes.join("\n"));
});

test("a container with two resources blocks, which its schema does not allow, gives no limit that is known", async () => {
  const doc = plan();
  const c = container(doc, SERVER);
  c.planned.resources.push({ limits: { cpu: "2" } });
  c.sensitive.resources.push({ limits: {} });
  c.unknown.resources.push({ limits: {} });
  c.written.resources.push({ limits: {} });
  const report = check(doc, await clusterOf());
  assert.deepEqual(["cpu", "memory"].map((field) => one(report, "server", "limit", field)), [
    ["unknown", "its container has 2 resources blocks, so which limit it is given is not known"],
    ["unknown", "its container has 2 resources blocks, so which limit it is given is not known"],
  ]);
  const draft = draftOf(doc);
  assert.equal(draftedLimits(draft, "server"), undefined);
  assert.ok(draft.notes.includes('"server": its container has 2 resources blocks, so which limits it is given is not known; no limit is drafted'), draft.notes.join("\n"));
});

test("a container's limits are its own: the container the row names decides which are compared and drafted", async () => {
  // Each of batch's containers writes its own limits, as a job's sidecar can.
  const doc = plan();
  const containers = (at) => at.template[0].template[0].containers;
  const own = { sidecar: { cpu: "2", memory: "1Gi" }, main: { cpu: "1", memory: "512Mi" } };
  containers(planned(doc, BATCH).values).forEach(({ name }, i) => {
    containers(planned(doc, BATCH).values)[i].resources = [{ limits: own[name] }];
    containers(planned(doc, BATCH).sensitive_values)[i].resources = [{ limits: {} }];
    containers(changed(doc, BATCH).after_unknown)[i].resources = [{ limits: {} }];
    containers(written(doc, BATCH))[i].resources = [{ limits: {} }];
  });
  // Drafted from either, the bundle is given that container's limits, and is held to them.
  for (const [name, limits] of Object.entries(own)) {
    const draft = draftOf(doc, name);
    assert.deepEqual(draftedLimits(draft, "batch"), limits);
    const report = check(doc, await edited(draft.toml));
    assert.deepEqual(["cpu", "memory"].map((field) => one(report, "batch", "limit", field)), [
      ["evidenced", `the same limit, "${limits.cpu}"`],
      ["evidenced", `the same limit, "${limits.memory}"`],
    ]);
  }
  // main's limits, held to the sidecar's where the row names the sidecar.
  const report = check(doc, await clusterOf(doc, (file) => { prodRowIn(file, "batch").container = "sidecar"; }));
  assert.deepEqual(one(report, "batch", "limit", "cpu"), ["contradicted", 'the bundle\'s cpu limit is "1" (1000 millicores), and the workload\'s is "2" (2000 millicores)']);
  assert.deepEqual(one(report, "batch", "limit", "memory"), ["contradicted", 'the bundle\'s memory limit is "512Mi" (536870912 bytes), and the workload\'s is "1Gi" (1073741824 bytes)']);

  // What the plan withholds of one container's resources withholds nothing of another's.
  containers(planned(doc, BATCH).sensitive_values)[0].resources = true;
  const main = draftOf(doc, "main");
  assert.deepEqual(draftedLimits(main, "batch"), own.main);
  const held = check(doc, await edited(main.toml));
  assert.deepEqual(["cpu", "memory"].map((field) => one(held, "batch", "limit", field)), [
    ["evidenced", 'the same limit, "1"'],
    ["evidenced", 'the same limit, "512Mi"'],
  ]);
  const sidecar = draftOf(doc, "sidecar");
  assert.equal(draftedLimits(sidecar, "batch"), undefined);
  assert.ok(sidecar.notes.includes('"batch": its cpu limit and memory limit are marked sensitive and were not read, so neither is drafted'), sidecar.notes.join("\n"));
});

test("from a state, a limit is drafted as it is shown: a bundle has one for every environment", async () => {
  const state = {
    format_version: "1.0",
    values: { root_module: { resources: [{
      address: "google_cloud_run_v2_service.app", mode: "managed", type: "google_cloud_run_v2_service", name: "app", provider_name: "registry.opentofu.org/hashicorp/google",
      values: {
        name: "app", location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", uri: URL_OF("app"),
        template: [{ containers: [{ name: "app", image: IMAGE, ports: [{ name: "http1", container_port: 8080 }], resources: [{ limits: { cpu: "2", memory: "1Gi" } }] }] }],
      },
      sensitive_values: {},
    }] } },
  };
  // How a value is written is not shown, so an env value is not drafted
  // (above). A limit is, since an environment that gives another is
  // contradicted when it is checked (ADR-0088 §5).
  const draft = draftCluster(importFacts(state), { env: "prod" });
  assert.deepEqual(draftedLimits(draft, "app"), { cpu: "2", memory: "1Gi" });
  const report = check(state, await edited(draft.toml));
  assert.deepEqual(["cpu", "memory"].map((field) => one(report, "app", "limit", field)), [
    ["evidenced", 'the same limit, "2"'],
    ["evidenced", 'the same limit, "1Gi"'],
  ]);
});

// ── a configuration that cannot be paired with its containers ───────────────

test("a configuration that writes a different number of containers than the plan gives says nothing about which env row is whose", async () => {
  // As a `dynamic` block does: the configuration does not show it. Here it
  // writes only main, at the place the plan gives the sidecar.
  const doc = plan();
  const job = written(doc, BATCH).template[0].template[0];
  job.containers = job.containers.filter((c) => c.name?.constant_value !== "sidecar");
  assert.equal(job.containers.length, 1);
  // Drafted from the sidecar, main's SERVER_URL is not taken for the sidecar's.
  const sidecar = draftOf(doc, "sidecar");
  const cluster = await parseTomlToCluster(sidecar.toml);
  assert.deepEqual(external(cluster, "batch").env, []);
  assert.ok(sidecar.notes.some((n) => n.startsWith(`"batch": its env is read as the plan gives it, without the configuration:`)), sidecar.notes.join("\n"));
  // Drafted from main, its rows are what the plan gives: SERVER_URL is known only after apply.
  const main = draftOf(doc, "main");
  assert.ok(main.notes.includes('"batch": env SERVER_URL is not drafted: its value is known only after apply and was not read'), main.notes.join("\n"));
  const mainCluster = await edited(main.toml, (file) => addEnv(file, "batch", { name: "SERVER_URL", connection: "server" }));
  assert.deepEqual(one(check(doc, mainCluster), "batch", "env", "SERVER_URL"), ["unknown", "its value is known only after apply and was not read"]);
});

// ── a state: values, and no configuration ───────────────────────────────────

test("from a state, a value is shown and not how it is written: not drafted, and undeclared until it is", async () => {
  const state = {
    format_version: "1.0",
    values: { root_module: { resources: [{
      address: "google_cloud_run_v2_service.app", mode: "managed", type: "google_cloud_run_v2_service", name: "app", provider_name: "registry.opentofu.org/hashicorp/google",
      values: {
        name: "app", location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", uri: URL_OF("app"),
        template: [{ containers: [{ name: "app", image: IMAGE, env: [{ name: "LOG_LEVEL", value: "info" }], ports: [{ name: "http1", container_port: 8080 }] }] }],
      },
      sensitive_values: {},
    }] } },
  };
  const draft = draftCluster(importFacts(state), { env: "prod" });
  assert.ok(draft.notes.includes('"app": env LOG_LEVEL is not drafted: these inputs show its value and not how it is written, so whether it is the same in every environment is not known'), draft.notes.join("\n"));
  assert.deepEqual(one(check(state, await edited(draft.toml)), "app", "env", "LOG_LEVEL")[0], "undeclared");
  // Declared by hand, as the note asks, it is held to the value.
  const declared = await edited(draft.toml, (file) => addEnv(file, "app", { name: "LOG_LEVEL", value: "info" }));
  assert.deepEqual(one(check(state, declared), "app", "env", "LOG_LEVEL"), ["evidenced", "the same text"]);
});

// ── what is printed ─────────────────────────────────────────────────────────

test("a finding names the field and never the value: the text and the JSON hold none", async () => {
  const doc = plan();
  const c = container(doc, CALLER);
  const values = ["VALUE-NOT-PRINTED-1", "VALUE-NOT-PRINTED-2", "ARG-NOT-PRINTED-3", "SECRET-NOT-PRINTED-4"];
  c.planned.env.find((e) => e.name === "LOG_LEVEL").value = values[0];
  c.written.env.find((e) => e.name?.constant_value === "LOG_LEVEL").value = { constant_value: values[0] };
  c.planned.args = [values[2]];
  c.planned.env.push({ name: "DB_PASSWORD", value: "" });
  c.sensitive.env.push({});
  c.unknown.env.push({});
  c.written.env.push({ name: { constant_value: "DB_PASSWORD" }, value_source: [{ secret_key_ref: [{ secret: { constant_value: values[3] } }] }] });
  const cluster = await clusterOf(plan(), (file) => {
    envIn(file, "caller", "LOG_LEVEL").value = values[1];
    addEnv(file, "caller", { name: "DB_PASSWORD", secret: "another" });
  });
  const report = check(doc, cluster);
  assert.deepEqual(["env LOG_LEVEL", "command", "env DB_PASSWORD"].map((f) => {
    const [field, name = ""] = f.split(" ");
    return one(report, "caller", field, name)[0];
  }), ["contradicted", "contradicted", "contradicted"]);
  const text = renderReport(report);
  const json = JSON.stringify(await declaredOutput("InspectReport", declaredReport(report)));
  for (const value of values) {
    assert.ok(!text.includes(value), `the text prints ${value}`);
    assert.ok(!json.includes(value), `the JSON prints ${value}`);
  }
  assert.ok(!text.includes(IMAGE) && !json.includes(IMAGE), "an image reference is printed");
});

test("the text says each bundle's evidenced fields on one line, and every other finding on its own", async () => {
  const cluster = await clusterOf(plan(), (file) => { envIn(file, "caller", "LOG_LEVEL").value = "debug"; });
  const lines = renderReport(check(plan(), cluster)).split("\n");
  assert.ok(lines.includes(`  evidenced   caller in env prod (as "caller-prod"), as declared: placement, runs, image (by reference: no digest), command, port "http1" (the provider's default)`), lines.join("\n"));
  assert.ok(lines.includes(`  evidenced   server in env prod (as "server-prod"), as declared: placement, runs, image (by reference: no digest), command, port "http1", limit "cpu", limit "memory"`), lines.join("\n"));
  assert.ok(lines.includes(`  contradicted caller env "LOG_LEVEL" in env prod (as "caller-prod"): its text differs`), lines.join("\n"));
  assert.ok(lines.includes(`  unknown     caller env "SERVER_URL" in env prod (as "caller-prod"): its value is taken from google_cloud_run_v2_service.server, and is known only after apply`), lines.join("\n"));
});

test("the JSON carries each value finding as manifest/cli.capnp declares it", async () => {
  const cluster = await clusterOf(plan(), (file) => { envIn(file, "caller", "LOG_LEVEL").value = "debug"; });
  const out = await declaredOutput("InspectReport", declaredReport(check(plan(), cluster)));
  const values = out.findings.filter((f) => f.subject.value);
  assert.ok(values.length > 0);
  assert.deepEqual(values.find((f) => f.subject.value.bundle === "caller" && f.subject.value.name === "LOG_LEVEL"), {
    kind: "contradicted",
    subject: { value: { bundle: "caller", workload: "caller-prod", env: "prod", field: "env", name: "LOG_LEVEL", section: "Cloud Run services" } },
    basis: { reason: "its text differs" },
  });
  assert.deepEqual(values.find((f) => f.subject.value.bundle === "server" && f.subject.value.field === "image").basis, { matched: "the same reference; neither side pins it by digest" });
  // A limit is named as a variable or a port is: its field, then which.
  assert.deepEqual(values.find((f) => f.subject.value.bundle === "server" && f.subject.value.field === "limit" && f.subject.value.name === "memory"), {
    kind: "evidenced",
    subject: { value: { bundle: "server", workload: "server-prod", env: "prod", field: "limit", name: "memory", section: "Cloud Run services" } },
    basis: { matched: 'the same limit, "512Mi"' },
  });
});

// ── what declares it ────────────────────────────────────────────────────────

test("only a placement something else builds names a container, as one printable name", async () => {
  const draft = parseToml(draftOf(plan()).toml);
  const batchProd = () => draft.bundles.find((b) => b.name === "batch").placements.find((p) => p.env === "prod");
  // cloister builds a compose placement, and the bundle is its only container.
  const server = draft.bundles.find((b) => b.name === "server");
  server.placements = [{ env: "compose", kind: "compose", container: "app" }];
  await assert.rejects(parseTomlToCluster(stringifyToml(draft)), /kind "compose" is constructed by cloister and runs the bundle as its only container; it takes no `container`/);
  server.placements = [{ env: "prod", kind: "cloudRun", name: "server-prod" }];
  batchProd().container = "ma\u0007in";
  await assert.rejects(parseTomlToCluster(stringifyToml(draft)), /container holds a control character/);
  batchProd().container = "main";
  await parseTomlToCluster(stringifyToml(draft));
});

test("a mapping says which variables the platform sets, and that the env list is the only place one is set, or nothing", () => {
  assert.doesNotThrow(() => validateMapping(GOOGLE_MAPPING, GOOGLE_SPEC));
  for (const [change, refusal] of [
    [(e) => { e.only = false; }, /env "only" must be true, or left out/],
    [(e) => { e.platform = "PORT"; }, /env "platform" must be a list of variable names/],
    [(e) => { e.platform = []; }, /env "platform" must be a list of variable names/],
    [(e) => { e.platform = ["PORT", "PORT"]; }, /env "platform" lists a variable twice/],
    [(e) => { e.sometimes = true; }, /env has unknown key "sometimes"/],
  ]) {
    const mapping = structuredClone(GOOGLE_MAPPING);
    change(mapping.types.google_cloud_run_v2_service.report.bundle.env);
    assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), refusal);
  }
});

test("a mapping says where a container's limits are: a map of strings or quantities that its container, or a list within it, reads", () => {
  assert.doesNotThrow(() => validateMapping(GOOGLE_MAPPING, GOOGLE_SPEC));
  const service = (mapping) => mapping.types.google_cloud_run_v2_service;
  const resources = (mapping) => service(mapping).lists.find((list) => list.path === "template.containers.resources");
  const where = "google_cloud_run_v2_service.report bundle limits";
  for (const [change, refusal] of [
    [(m) => { service(m).report.bundle.limits = "resources"; }, new RegExp(`${where} must be a table`)],
    [(m) => { service(m).report.bundle.limits.requests = "requests"; }, new RegExp(`${where} has unknown key "requests"`)],
    [(m) => { service(m).report.bundle.limits.map = "requests"; }, new RegExp(`${where} needs a "map" that list "resources" reads in its "maps"`)],
    [(m) => { delete service(m).report.bundle.container; }, /bundle needs a "container"/],
    [(m) => { resources(m).maps = ["limits", "cpu_idle"]; }, /"google_cloud_run_v2_service\.template\.containers\.resources\.cpu_idle" is not a map of strings or of quantities/],
    [(m) => { resources(m).maps = ["limits", "nope"]; }, /unknown attribute "google_cloud_run_v2_service\.template\.containers\.resources\.nope"/],
    [(m) => { resources(m).maps = "limits"; }, /list "google_cloud_run_v2_service\.template\.containers\.resources" maps must be a list of attribute paths/],
    // A list outside each container is another object's limits, if any.
    [(m) => { service(m).report.bundle.limits.list = "volumes"; }, new RegExp(`${where} must be read from the container list "containers" or a list within each container`)],
  ]) {
    const mapping = structuredClone(GOOGLE_MAPPING);
    change(mapping);
    assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), refusal);
  }
});

test("a mapping says that a container is served only on the ports it declares, or nothing", () => {
  // Cloud Run: "Only a single port can be specified" (the v2 and v1 Container references).
  for (const type of ["google_cloud_run_v2_service", "google_cloud_run_service"]) {
    assert.equal(GOOGLE_MAPPING.types[type].report.bundle.ports.only, true, type);
  }
  // A job serves no port, and Kubernetes' ports are informational, so neither says it.
  assert.equal(GOOGLE_MAPPING.types.google_cloud_run_v2_job.report.bundle.ports?.only, undefined);
  for (const value of [false, "yes"]) {
    const mapping = structuredClone(GOOGLE_MAPPING);
    mapping.types.google_cloud_run_v2_service.report.bundle.ports.only = value;
    assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), /ports "only" must be true, or left out/, String(value));
  }
});
