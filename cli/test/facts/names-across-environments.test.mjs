// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One system in two environments that name its workloads differently (#389).
// A name matches only exactly (ADR-0074 §4), and a bundle says what it is
// called in an environment with `name` on that environment's placement row.
// Checking an environment whose names cluster.toml does not know joined
// nothing: every workload was listed as having no bundle, and the report had
// no findings, so a clean report said nothing. Now each bundle placed there
// that no workload is named for is reported, with the name it was looked for
// by, and an environment cluster.toml places nothing in is said to be
// unchecked.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { main as inspectMain } from "../../commands/inspect.mjs";
import { dnsLabelProblem } from "../../lib/cluster/names.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { DraftChoiceError, draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";

const IMAGE = `registry.example.com/app@sha256:${"1".repeat(64)}`;
const uri = (name) => `https://${name}-1111111111-uc.a.run.app`;

/** A Cloud Run v2 service in a state document; `dials` names the service it calls by its URL, by its network. */
function service(name, dials) {
  const env = dials ? [{ name: "PEER_URL", value: uri(dials) }] : [];
  return {
    address: `google_cloud_run_v2_service.${name.replaceAll("-", "_")}`, mode: "managed", type: "google_cloud_run_v2_service",
    name: name.replaceAll("-", "_"), provider_name: "registry.opentofu.org/hashicorp/google",
    values: {
      name, location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", uri: uri(name),
      template: [{ containers: [{ name: "app", image: IMAGE, env, ports: [{ name: "http1", container_port: 8080 }] }], vpc_access: [{ egress: "ALL_TRAFFIC" }] }],
    },
    sensitive_values: {},
  };
}
const state = (...resources) => ({ format_version: "1.0", values: { root_module: { resources } } });

/** The same two services, named for environment `env`: orders-<env> calls payments-<env>. */
const environment = (env) => state(service(`orders-${env}`, `payments-${env}`), service(`payments-${env}`));

const drafted = async (options) => parseTomlToCluster(draftCluster(importFacts(environment("a")), options).toml);
const check = (cluster, env) => buildReport(importFacts(environment("b")), cluster, { env });
const placementFindings = (report) => report.findings.filter((f) => f.placement);

/** Name each bundle's `env` row after what environment `env` calls it, for the bundles in `which`. */
function nameRows(cluster, env, which) {
  for (const b of cluster.bundles) {
    if (!which.includes(b.name)) continue;
    b.placements.find((p) => p.env === env).name = b.name.replace(/-a$/, () => `-${env}`);
  }
  return cluster;
}

test("a bundle placed in the environment checked, that no workload is named for, is reported with the name it was looked for by", async () => {
  const report = check(await drafted({ env: "a", local: "b" }), "b");
  assert.deepEqual(report.unlisted.map((r) => r.name), ["orders-b", "payments-b"]);
  assert.deepEqual(placementFindings(report).map((f) => [f.kind, f.placement]), [
    ["unknown", { bundle: "orders-a", env: "b", name: "orders-a" }],
    ["unknown", { bundle: "payments-a", env: "b", name: "payments-a" }],
  ]);
  assert.match(placementFindings(report)[0].reason, /^it is placed kubernetes in "b", and no workload in these inputs is named "orders-a"\. If it goes by another name there, its "b" placement row says so: name = "<that name>"$/);
});

test("only a workload is a bundle by its name: a Service, a namespace or a database that has it is not", async () => {
  const cluster = await drafted({ env: "a", local: "b" });
  const name = "payments-a";
  const others = {
    kubernetes_service_v1: { metadata: [{ name, namespace: "shop" }], spec: [{ type: "ClusterIP", selector: { app: name } }] },
    kubernetes_namespace_v1: { metadata: [{ name }] },
    google_sql_database_instance: { name, database_version: "POSTGRES_15", region: "us-central1" },
  };
  for (const [type, values] of Object.entries(others)) {
    const other = { address: `${type}.payments_a`, mode: "managed", type, name: "payments_a", values, sensitive_values: {} };
    const said = (...resources) => {
      const report = buildReport(importFacts(state(other, service("orders-a", name), ...resources)), cluster, { env: "b" });
      const edge = report.findings.find((f) => f.connection);
      return { unplaced: placementFindings(report).map((f) => f.placement.bundle), edge: edge.reason ?? edge.kind };
    };
    assert.deepEqual(said(), { unplaced: [name], edge: 'no workload named "payments-a" in these inputs' }, type);
    assert.deepEqual(said(service(name)), { unplaced: [], edge: "evidenced" }, type);
  }
});

test("an environment cluster.toml places nothing in is unchecked, never a clean report", async () => {
  const report = check(await drafted({ env: "a" }), "b");
  assert.deepEqual(report.unlisted.map((r) => r.name), ["orders-b", "payments-b"]);
  const unchecked = report.findings.filter((f) => f.unchecked);
  assert.equal(unchecked.length, 1);
  assert.equal(unchecked[0].kind, "unknown");
  assert.match(unchecked[0].reason, /^cluster\.toml places nothing in "b", so no workload in these inputs could be matched to a bundle\. A bundle that runs there needs a "b" placement row, with name = "<what it is called there>" when that is not its own name$/);
  assert.deepEqual(placementFindings(report), []);
});

test("named on its placement row, a bundle matches, and the report checks what the inputs show", async () => {
  const cluster = nameRows(await drafted({ env: "a", local: "b" }), "b", ["orders-a", "payments-a"]);
  const report = check(cluster, "b");
  assert.deepEqual(placementFindings(report), []);
  assert.deepEqual(report.unlisted, []);
  const connection = report.findings.find((f) => f.connection);
  assert.equal(connection.kind, "evidenced");
  assert.deepEqual([connection.connection.from, connection.connection.to], ["orders-a", "payments-a"]);
});

test("a constructed placement is not looked for in the inputs: cloister builds it", async () => {
  const cluster = await drafted({ env: "a", local: "b" });
  for (const b of cluster.bundles) {
    const row = b.placements.find((p) => p.env === "b");
    row.kind = "microvm";
    delete row.manifest;
  }
  assert.deepEqual(placementFindings(check(cluster, "b")), []);
});

test("without --env nothing is looked for: there is no one environment to look in", async () => {
  const report = buildReport(importFacts(environment("b")), await drafted({ env: "a", local: "b" }), {});
  assert.deepEqual(placementFindings(report), []);
  assert.ok(!report.findings.some((f) => f.unchecked && /places nothing/.test(f.reason)));
});

test("the JSON report carries both findings as manifest/cli.capnp declares them", async () => {
  const placed = await declaredOutput("InspectReport", declaredReport(check(await drafted({ env: "a", local: "b" }), "b")));
  assert.deepEqual(
    placed.findings.filter((f) => f.subject.placement).map((f) => f.subject.placement),
    [{ bundle: "orders-a", env: "b", name: "orders-a" }, { bundle: "payments-a", env: "b", name: "payments-a" }],
  );
  assert.ok(placed.findings.filter((f) => f.subject.placement).every((f) => f.kind === "unknown" && typeof f.basis.reason === "string"));
  const nothing = await declaredOutput("InspectReport", declaredReport(check(await drafted({ env: "a" }), "b")));
  assert.ok(nothing.findings.some((f) => f.subject.unchecked === null && /places nothing in "b"/.test(f.basis.reason)));
});

test("∀ which bundles are named on their row: exactly the unnamed ones are reported", async () => {
  await fc.assert(fc.asyncProperty(fc.subarray(["orders-a", "payments-a"]), async (named) => {
    const report = check(nameRows(await drafted({ env: "a", local: "b" }), "b", named), "b");
    const reported = placementFindings(report).map((f) => f.placement.bundle).sort();
    const unnamed = ["orders-a", "payments-a"].filter((n) => !named.includes(n));
    return JSON.stringify(reported) === JSON.stringify(unnamed);
  }), { numRuns: 20 });
});

test("the rows docs/plan-checker.md shows match the workload named for that environment, and only it", async () => {
  const doc = readFileSync(new URL("../../../docs/plan-checker.md", import.meta.url), "utf8");
  const section = doc.slice(doc.indexOf("## When another environment names things differently"));
  const shown = parseToml(section.match(/```toml\n([\s\S]*?)```/)[1]);
  const [{ name, placements }] = shown.bundles;
  // A drafted bundle of that name, placed as the doc places it.
  const draft = parseToml(draftCluster(importFacts(state(service(name))), { env: "prod" }).toml);
  draft.bundles[0].placements = placements;
  const cluster = await parseTomlToCluster(stringifyToml(draft));
  const staging = (...names) => placementFindings(buildReport(importFacts(state(...names.map((n) => service(n)))), cluster, { env: "staging" }));
  assert.deepEqual(staging(`${name}-staging`), []);
  assert.deepEqual(staging("billing").map((f) => f.placement), [{ bundle: name, env: "staging", name: `${name}-staging` }]);
});

// ── Drafted under the operator's names (ADR-0074 §4, amendment of 2026-12-04) ──
//
// What a workload is called differs by environment, and the draft can name a
// bundle as the operator says: `--bundle <workload>=<name>`. The workload's
// name is then what the bundle is called in --env, on that placement row,
// and everything else the draft writes speaks the bundle's name.

const PROD = state(service("orders-prod", "payments-prod"), service("payments-prod"));
const AS = new Map([["orders-prod", "orders"], ["payments-prod", "payments"]]);

/** Draft `doc` for env "prod", with a second placement "dev", as `bundles` names them. */
const draftAs = (doc, bundles, extra = {}) => draftCluster(importFacts(doc), { env: "prod", local: "dev", bundles, ...extra });

/** The message a draft is refused with: one the operator called wrongly (exit 2). */
function refusal(doc, bundles, containers = new Map()) {
  try {
    draftAs(doc, bundles, { containers });
  } catch (error) {
    assert.ok(error instanceof DraftChoiceError, error.stack);
    return error.message;
  }
  return assert.fail("the draft was not refused");
}

test("--bundle drafts a workload as the bundle it names, and the workload's name is what that bundle is called in --env", async () => {
  const cluster = await parseTomlToCluster(draftAs(PROD, AS).toml);
  assert.deepEqual(
    cluster.bundles.map((b) => [b.name, b.placements.map((p) => [p.env, p.kind, p.name, p.manifest])]),
    [
      ["orders", [["prod", "cloudRun", "orders-prod", ""], ["dev", "kubernetes", "", "orders.yaml"]]],
      ["payments", [["prod", "cloudRun", "payments-prod", ""], ["dev", "kubernetes", "", "payments.yaml"]]],
    ],
  );
  // The edge is between bundles, in both environments.
  assert.deepEqual(cluster.connections.map((c) => [c.from, c.name, c.targets.map((t) => [t.env, t.bundle])]), [
    ["orders", "payments", [["prod", "payments"], ["dev", "payments"]]],
  ]);
});

test("a draft named with --bundle checks clean against the plan it came from: each resource joins by its name there", async () => {
  const report = buildReport(importFacts(PROD), await parseTomlToCluster(draftAs(PROD, AS).toml), { env: "prod" });
  assert.deepEqual(report.unlisted, []);
  // These services state no identity, so who may call payments is unknown,
  // and said in bundle names.
  assert.deepEqual(report.findings.filter((f) => f.kind !== "evidenced").map((f) => [f.kind, f.access?.from, f.access?.to, f.reason]), [
    ["unknown", "orders", "payments", `these inputs do not state who "orders" runs as`],
  ]);
  assert.deepEqual(report.findings.filter((f) => f.connection).map((f) => [f.connection.from, f.connection.to]), [["orders", "payments"]]);
  assert.deepEqual(report.findings.filter((f) => f.exposure).map((f) => f.exposure.bundle).sort(), ["orders", "payments"]);
});

test("a workload whose own name is not a DNS label is drafted under one the operator gives", async () => {
  const odd = service("odd");
  odd.values.name = "Orders_API";
  const doc = state(odd);
  assert.ok(draftCluster(importFacts(doc), { env: "prod" }).notes.includes(
    `"Orders_API" (Cloud Run services) is not drafted: a bundle name must be a DNS label, and it ${dnsLabelProblem("Orders_API")}. Name its bundle with --bundle Orders_API=<name>`,
  ));
  const [bundle] = (await parseTomlToCluster(draftAs(doc, new Map([["Orders_API", "orders"]])).toml)).bundles;
  assert.deepEqual([bundle.name, bundle.placements[0].name], ["orders", "Orders_API"]);
});

test("names may be swapped: a name means one thing in one environment, not the same thing in every one", async () => {
  const cluster = await parseTomlToCluster(draftAs(PROD, new Map([["orders-prod", "payments-prod"], ["payments-prod", "orders-prod"]])).toml);
  const report = buildReport(importFacts(PROD), cluster, { env: "prod" });
  assert.deepEqual(report.findings.filter((f) => f.kind !== "evidenced" && !f.access), []);
  assert.deepEqual(report.findings.filter((f) => f.connection).map((f) => [f.connection.from, f.connection.to]), [["payments-prod", "orders-prod"]]);
});

test("a --name the drafted cluster could not have is refused: the parser reads what a draft writes", async () => {
  for (const [name, why] of [["My Shop", 'contains "M" (allowed: a-z, 0-9, hyphen, underscore)'], ["", "is empty"]]) {
    assert.throws(() => draftCluster(importFacts(PROD), { env: "prod", name }), (error) => {
      assert.ok(error instanceof DraftChoiceError, error.stack);
      assert.equal(error.message, `--name ${name}: a cluster's name must be one compose takes, and ${JSON.stringify(name)} ${why}`);
      return true;
    });
  }
  assert.equal((await parseTomlToCluster(draftCluster(importFacts(PROD), { env: "prod", name: "my_shop" }).toml)).metadata.name, "my_shop");
});

test("a --bundle that cannot be used is refused, never ignored, and every refusal is named at once", () => {
  assert.equal(refusal(PROD, new Map([["ghost", "x"]])), `--bundle ghost=x: these inputs have no workload "ghost"`);
  assert.equal(refusal(PROD, new Map([["orders-prod", "Orders"]])), `--bundle orders-prod=Orders: a bundle name must be a DNS label, and "Orders" ${dnsLabelProblem("Orders")}`);
  assert.equal(
    refusal(PROD, new Map([["orders-prod", "payments-prod"]])),
    `--bundle orders-prod=payments-prod: "payments-prod" is also what "payments-prod" is drafted as; a bundle name must mean one thing`,
  );
  assert.equal(
    refusal(PROD, new Map([["orders-prod", "shop"], ["payments-prod", "shop"]])),
    `--bundle orders-prod=shop: "shop" is also what "payments-prod" is drafted as; a bundle name must mean one thing; ` +
      `--bundle payments-prod=shop: "shop" is also what "orders-prod" is drafted as; a bundle name must mean one thing`,
  );
  // A --container refusal is said once, and the --bundle beside it is not refused for it.
  assert.equal(
    refusal(PROD, new Map([["orders-prod", "orders"], ["ghost", "y"]]), new Map([["orders-prod", "nope"]])),
    `--container orders-prod=nope: "orders-prod" runs no container "nope"; it runs "app"; --bundle ghost=y: these inputs have no workload "ghost"`,
  );
});

test("a --bundle for a workload that is not drafted is refused with the reason it is not", () => {
  // Two containers, and neither has the port that would say which serves.
  const two = service("orders-prod");
  two.values.template[0].containers = [{ name: "app", image: IMAGE }, { name: "proxy", image: IMAGE }];
  const several = `"orders-prod" (Cloud Run services) is not drafted: it runs 2 containers ("app", "proxy"), and these inputs do not say which is its main one. A bundle is one container: name it with --container orders-prod=<container>`;
  assert.ok(draftCluster(importFacts(state(two)), { env: "prod" }).notes.includes(several));
  assert.equal(refusal(state(two), new Map([["orders-prod", "orders"]])), `--bundle orders-prod=orders: ${several}`);
  // Named by its container as well, it is drafted as the bundle named.
  assert.equal(draftAs(state(two), new Map([["orders-prod", "orders"]]), { containers: new Map([["orders-prod", "app"]]) }).bundles, 1);
  // Two workloads of one name are neither.
  const twin = { ...service("orders-prod"), address: "google_cloud_run_v2_service.orders_prod_2", name: "orders_prod_2" };
  assert.equal(
    refusal(state(service("orders-prod"), twin), new Map([["orders-prod", "orders"]])),
    `--bundle orders-prod=orders: "orders-prod" is the name of 2 workloads (Cloud Run services, Cloud Run services); none is drafted, because a bundle name must mean one thing`,
  );
});

test("inspect --bundle: only with --draft, as <workload>=<name>, once per workload; a refusal exits 2 and prints no draft", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-bundle-"));
  try {
    const plan = join(dir, "state.json");
    writeFileSync(plan, JSON.stringify(PROD));
    const run = async (args) => {
      const out = [];
      const err = [];
      const code = await inspectMain(args, { log: (l) => out.push(l), errLog: (l) => err.push(l), isGitTracked: () => false });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    const draftArgs = ["--terraform", plan, "--draft", "--env", "prod"];
    const ok = await run([...draftArgs, "--bundle", "orders-prod=orders", "--bundle", "payments-prod=payments"]);
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual((await parseTomlToCluster(ok.out)).bundles.map((b) => [b.name, b.placements[0].name]), [["orders", "orders-prod"], ["payments", "payments-prod"]]);
    for (const [args, message] of [
      [["--terraform", plan, "--bundle", "orders-prod=orders"], /--bundle is only used with --draft/],
      [[...draftArgs, "--bundle", "orders-prod"], /--bundle "orders-prod" is not <workload>=<name>/],
      [[...draftArgs, "--bundle", "=orders"], /--bundle "=orders" is not <workload>=<name>/],
      [[...draftArgs, "--bundle", "orders-prod="], /--bundle "orders-prod=" is not <workload>=<name>/],
      [[...draftArgs, "--bundle", "orders-prod=orders", "--bundle", "orders-prod=shop"], /--bundle names a bundle for "orders-prod" twice; a workload is one bundle/],
      [[...draftArgs, "--bundle", "ghost=orders"], /--bundle ghost=orders: these inputs have no workload "ghost"/],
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

test("a resource called what a bundle is called elsewhere is not that bundle: in this environment it goes by another name", async () => {
  // Drafted from prod, then checked against a prod that also runs a service
  // literally named "orders", which payments calls. The bundle "orders" is
  // orders-prod there, so that service is not it.
  const cluster = await parseTomlToCluster(draftAs(PROD, AS).toml);
  const report = buildReport(importFacts(state(service("orders-prod", "payments-prod"), service("payments-prod", "orders"), service("orders"))), cluster, { env: "prod" });
  assert.deepEqual(report.unlisted.map((r) => r.name), ["orders"]);
  const connection = report.findings.find((f) => f.connection);
  assert.equal(connection.kind, "evidenced");
  const undeclared = report.findings.filter((f) => f.kind === "undeclared");
  assert.deepEqual(undeclared.filter((f) => f.dial).map((f) => [f.from, f.dial.to, f.reason]), [
    ["payments", "orders", `has no bundle called "orders" in "prod": the bundle "orders" goes by "orders-prod" there`],
  ]);
  // And the variable that holds that address is one the bundle does not declare.
  assert.deepEqual(undeclared.filter((f) => f.value).map((f) => [f.value.bundle, f.value.workload, f.value.field, f.value.name]), [
    ["payments", "payments-prod", "env", "PEER_URL"],
  ]);
  assert.equal(undeclared.length, 2);
  // Each bundle's exposure is checked against its one resource.
  assert.deepEqual(report.findings.filter((f) => f.exposure).map((f) => [f.kind, f.exposure.bundle]).sort(), [["evidenced", "orders"], ["evidenced", "payments"]]);
});

test("a connection end no workload is named for says the name it was looked for by there", async () => {
  const cluster = await parseTomlToCluster(draftAs(PROD, AS).toml);
  for (const [there, missing] of [["orders", "payments"], ["payments", "orders"]]) {
    const report = buildReport(importFacts(state(service(`${there}-prod`))), cluster, { env: "prod" });
    assert.equal(report.findings.find((f) => f.connection).reason, `no workload named "${missing}-prod" (what "${missing}" is called in "prod") in these inputs`);
  }
});
