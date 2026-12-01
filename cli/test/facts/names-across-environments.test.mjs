// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One system in two environments that name its workloads differently (#389).
// A name matches only exactly (ADR-0074 §4), and a bundle says what it is
// called in an environment with `name` on that environment's placement row.
// Checking an environment whose names cluster.toml does not know joined
// nothing: every workload was listed as having no bundle, and the report had
// no findings, so a clean report said nothing. Now each bundle placed there
// that no resource is named for is reported, with the name it was looked for
// by, and an environment cluster.toml places nothing in is said to be
// unchecked.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import fc from "fast-check";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { declaredOutput } from "../../lib/output-format.mjs";

const IMAGE = `registry.example.com/app@sha256:${"1".repeat(64)}`;
const uri = (name) => `https://${name}-1111111111-uc.a.run.app`;

/** A Cloud Run v2 service in a state document; `dials` names the service it calls by its URL. */
function service(name, dials) {
  const env = dials ? [{ name: "PEER_URL", value: uri(dials) }] : [];
  return {
    address: `google_cloud_run_v2_service.${name.replaceAll("-", "_")}`, mode: "managed", type: "google_cloud_run_v2_service",
    name: name.replaceAll("-", "_"), provider_name: "registry.opentofu.org/hashicorp/google",
    values: {
      name, location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", uri: uri(name),
      template: [{ containers: [{ name: "app", image: IMAGE, env, ports: [{ name: "http1", container_port: 8080 }] }] }],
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
    b.placements.find((p) => p.env === env).name = b.name.replace(/-a$/, `-${env}`);
  }
  return cluster;
}

test("a bundle placed in the environment checked, that no resource is named for, is reported with the name it was looked for by", async () => {
  const report = check(await drafted({ env: "a", local: "b" }), "b");
  assert.deepEqual(report.unlisted.map((r) => r.name), ["orders-b", "payments-b"]);
  assert.deepEqual(placementFindings(report).map((f) => [f.kind, f.placement]), [
    ["unknown", { bundle: "orders-a", env: "b", name: "orders-a" }],
    ["unknown", { bundle: "payments-a", env: "b", name: "payments-a" }],
  ]);
  assert.match(placementFindings(report)[0].reason, /^it is placed kubernetes in "b", and no resource in these inputs is named "orders-a"\. If it goes by another name there, its "b" placement row says so: name = "<that name>"$/);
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
