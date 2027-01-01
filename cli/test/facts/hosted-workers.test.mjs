// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister inspect` beside a cluster with Workers inside another bundle's
// workerd (ADR-0089). A hosted Worker is no workload of its own, an edge
// inside one workerd is a service binding no input here shows, and a Worker
// in the inputs is joined to a bundle only when exactly one matches.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { importFacts } from "../../lib/facts/import.mjs";
import { declaredFinding } from "../../lib/facts/report-json.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";

const GOOGLE_PLAN_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
const googlePlan = () => JSON.parse(readFileSync(GOOGLE_PLAN_FIXTURE, "utf8"));

const zeros = "0".repeat(32);

/** A Terraform document that holds these Worker scripts, each with its service bindings. */
function scripts(...workers) {
  return {
    format_version: "1.0",
    values: {
      root_module: {
        resources: workers.map(([name, bindings = []], i) => ({
          address: `cloudflare_workers_script.w${i}`,
          mode: "managed",
          type: "cloudflare_workers_script",
          name: `w${i}`,
          provider_name: "registry.opentofu.org/cloudflare/cloudflare",
          values: {
            account_id: zeros,
            script_name: name,
            bindings: bindings.map(([binding, service]) => ({ name: binding, type: "service", service })),
          },
          sensitive_values: {},
        })),
      },
    },
  };
}

/** A bundle whose image runs workerd, with its own Worker. */
const host = (name, worker, env = []) => ({ name, workerdServiceName: worker, kind: { external: { env } }, ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }] });
/** A Worker inside `inside`'s workerd. */
const hosted = (name, worker, inside, env = []) => ({ name, workerdServiceName: worker, kind: { workerd: { entryPoint: "", host: inside, env } }, ports: [{ name: "fetch", port: 0, socket: "", appProtocol: "art.http", expose: "cluster" }] });
const connection = (from, name, to, port, env = "prod") => ({ from, name, appProtocol: "art.http", targets: [{ env, bundle: to, port }] });

test("an edge inside one workerd is unknown, as the service binding it is, when no Worker is in the inputs", () => {
  // The plan holds workloads. The host is one of them; the Worker it hosts is none.
  const cluster = {
    bundles: [
      host("workqueue", "wq", [{ name: "TOOL", connection: "tool" }]),
      hosted("tool", "tool", "workqueue"),
    ],
    connections: [connection("workqueue", "tool", "tool", "fetch")],
  };
  const report = buildReport(importFacts(googlePlan()), cluster);
  const reason = '"workqueue" and "tool" run in one workerd, "workqueue"\'s, so this edge is a service binding in that bundle\'s workerd config, ' +
    'and no input here is a workerd config. A Worker "wq" in the inputs is checked by its bindings (pass --wrangler <file>)';
  assert.deepEqual(report.findings.filter((f) => f.connection), [
    { kind: "unknown", connection: { from: "workqueue", name: "tool", to: "tool", env: "prod" }, reason },
  ]);
  assert.ok(renderReport(report).includes(`  unknown     workqueue → tool (connection "tool", env prod): ${reason}\n`));
});

test("an edge out of a hosted Worker is its host's to dial, and where neither is in the inputs both are named", () => {
  const cluster = {
    bundles: [host("edge", "edge"), hosted("tool", "tool-worker", "edge"), host("workqueue", "")],
    connections: [connection("tool", "queue", "workqueue", "http")],
  };
  const report = buildReport(importFacts(googlePlan()), cluster);
  assert.deepEqual(report.findings.filter((f) => f.connection).map((f) => [f.kind, f.reason]), [
    ["unknown", 'no workload named "edge" in these inputs, the workload the Worker "tool" runs inside, and no Worker "tool-worker", the one "tool" runs as (pass --wrangler <file>)'],
  ]);
});

test("a hosted Worker's env rows are read where its kind keeps them, and held to its Worker's bindings", () => {
  const cluster = {
    bundles: [
      host("edge", "edge", [{ name: "TOOL", connection: "tool" }]),
      hosted("edge-tool", "tool", "edge", [{ name: "HOST", connection: "host" }]),
    ],
    connections: [connection("edge", "tool", "edge-tool", "fetch"), connection("edge-tool", "host", "edge", "http")],
  };
  const inputs = scripts(["edge", [["TOOL", "tool"]]], ["tool", [["HOST", "edge"], ["OTHER", "billing"]]]);
  const report = buildReport(importFacts(inputs), cluster);
  assert.deepEqual(report.workloads.map((w) => [w.name, w.bundle]), [["edge", "edge"], ["tool", "edge-tool"]]);
  assert.deepEqual(report.declared, [
    { from: "edge", to: "edge-tool", binding: "TOOL" },
    { from: "edge-tool", to: "edge", binding: "HOST" },
  ]);
  assert.deepEqual(report.findings, [
    { kind: "evidenced", wire: { from: "edge", to: "edge-tool", binding: "TOOL" }, binding: { type: "service", target: "tool" } },
    { kind: "evidenced", wire: { from: "edge-tool", to: "edge", binding: "HOST" }, binding: { type: "service", target: "edge" } },
    // A binding the hosted Worker has and its bundle declares no row for.
    { kind: "undeclared", from: "edge-tool", binding: { name: "OTHER", type: "service", target: "billing" }, reason: "declares no connection bound to it" },
  ]);
});

test("a Worker two bundles match is joined to neither, and each is told why", () => {
  // A Worker's name is private to its host (ADR-0089 §2): "edge-a" has a
  // Worker "api" of its own, and "edge-b" hosts one called "api" too.
  const cluster = {
    bundles: [
      host("edge-a", "api", [{ name: "PEER", connection: "peer" }]),
      host("edge-b", "edge-b"),
      hosted("edge-b-api", "api", "edge-b"),
      host("peer", ""),
    ],
    connections: [connection("edge-a", "peer", "peer", "http")],
  };
  const report = buildReport(importFacts(scripts(["api", [["PEER", "peer"], ["OTHER", "billing"]]])), cluster);
  assert.deepEqual(report.workloads.map((w) => [w.name, w.bundle]), [["api", ""]]);
  const why = 'the Worker "api" in these inputs is matched by 2 bundles';
  assert.deepEqual(report.findings, [
    {
      kind: "unknown",
      unchecked: true,
      reason: `${why}: "edge-a" names it in workerdServiceName, and "edge-b-api" names it in workerdServiceName. A Worker's name is its own only within its host, ` +
        "and these inputs do not say whose workerd it is in, so it is joined to none of them and their bindings are not checked",
    },
    { kind: "unknown", connection: { from: "edge-a", name: "peer", to: "peer", env: "prod" }, reason: `"edge-a" is joined to no Worker: ${why}, so no Worker's bindings were read for it` },
  ]);
  // Its bindings are no bundle's, so none is reported as that bundle's undeclared edge.
  assert.ok(!report.findings.some((f) => f.kind === "undeclared"));
  assert.ok(renderReport(report).includes(`  unknown: ${why}: "edge-a" names it`));
  // Each has a declared form (manifest/cli.capnp).
  for (const f of report.findings) declaredFinding(f);
});

test("a Worker matched by one bundle's Worker name and another's own name is joined to neither", () => {
  const cluster = { bundles: [host("edge", "api"), host("api", "")], connections: [] };
  const report = buildReport(importFacts(scripts(["api"])), cluster);
  assert.deepEqual(report.workloads.map((w) => [w.name, w.bundle]), [["api", ""]]);
  assert.equal(report.findings.length, 1);
  assert.match(report.findings[0].reason, /^the Worker "api" in these inputs is matched by 2 bundles: "edge" names it in workerdServiceName, and "api" is named as it\./);
});

test("a bundle two Workers match is joined to neither", () => {
  // One Worker by the name the bundle declares, and one by the bundle's own.
  const cluster = {
    bundles: [host("router", "cloister", [{ name: "PEER", connection: "peer" }]), host("peer", "")],
    connections: [connection("router", "peer", "peer", "http")],
  };
  const report = buildReport(importFacts(scripts(["cloister", [["PEER", "peer"]]], ["router", [["PEER", "peer"]]])), cluster);
  assert.deepEqual(report.workloads.map((w) => [w.name, w.bundle]), [["cloister", ""], ["router", ""]]);
  assert.deepEqual(report.findings, [
    {
      kind: "unknown",
      unchecked: true,
      reason: 'the bundle "router" matches 2 Workers in these inputs: "cloister", which it names in workerdServiceName, and "router", by its own name. ' +
        "Which one it runs as is not known from these inputs, so it is joined to neither and its bindings are not checked",
    },
    {
      kind: "unknown",
      connection: { from: "router", name: "peer", to: "peer", env: "prod" },
      reason: '"router" is joined to no Worker: it matches 2 Workers in these inputs, "cloister" and "router", so no Worker\'s bindings were read for it',
    },
  ]);
});

test("one Worker and one bundle that match are joined, by the declared Worker name or by the bundle's own", () => {
  const byWorkerName = buildReport(importFacts(scripts(["cloister"])), { bundles: [host("router", "cloister")], connections: [] });
  assert.deepEqual(byWorkerName.workloads.map((w) => [w.name, w.bundle]), [["cloister", "router"]]);
  const byOwnName = buildReport(importFacts(scripts(["router"])), { bundles: [host("router", "")], connections: [] });
  assert.deepEqual(byOwnName.workloads.map((w) => [w.name, w.bundle]), [["router", "router"]]);
  assert.deepEqual([...byWorkerName.findings, ...byOwnName.findings], []);
});

test("a workload named as a hosted Worker is not that bundle: it is unlisted, and a dial to it is undeclared", () => {
  // The plan's "reconciler" is a Cloud Run service. The bundle "reconciler"
  // is a Worker inside workqueue's workerd, and runs in that process.
  const cluster = {
    bundles: [host("workqueue", "wq"), hosted("reconciler", "reconciler", "workqueue")],
    connections: [],
  };
  const report = buildReport(importFacts(googlePlan()), cluster);
  assert.ok(report.unlisted.some((r) => r.name === "reconciler" && r.section === "Cloud Run services"), JSON.stringify(report.unlisted));
  const dial = report.findings.find((f) => f.kind === "undeclared" && f.from === "workqueue" && f.dial?.to === "reconciler");
  assert.ok(dial, JSON.stringify(report.findings));
  assert.equal(dial.reason, 'has no workload named "reconciler": the bundle "reconciler" is a Worker inside "workqueue"\'s workerd, and runs in that bundle\'s process');
  assert.ok(renderReport(report).includes('and cluster.toml has no workload named "reconciler": the bundle "reconciler" is a Worker inside "workqueue"\'s workerd'));
});
