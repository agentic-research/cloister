// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `inspect` and a connection whose target is a Service cloister does not
// place (`kubernetesService`, ADR-0069 §1, amendment of 2026-12-08). A dial
// names the Service by its cluster DNS name, and is held to the declared
// port; a variable bound to the connection is held to the whole URL. A dial
// to a Service no connection names is not judged: it may be a bundle's, by a
// name these inputs do not join.
//
//   node --test cli/test/facts/service-targets.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const plan = () => JSON.parse(readFileSync(here("../../../test/fixtures/terraform/kubernetes-plan.show.json"), "utf8"));
const podOf = (block) => block.spec[0].template[0].spec[0].container[0];
const byAddress = (list, address) => list.find((r) => r.address === address);

/**
 * `address`'s container started with `name` set to the literal `value`, in
 * every place the plan records a variable: its value, its sensitivity, what
 * is known only after apply, and the configuration's expression.
 */
function withEnv(doc, address, name, value) {
  const planned = byAddress(doc.planned_values.root_module.resources, address);
  podOf(planned.values).env.push({ name, value, value_from: [] });
  podOf(planned.sensitive_values).env.push({ value_from: [] });
  podOf(byAddress(doc.resource_changes, address).change.after_unknown).env.push({ value_from: [] });
  podOf(byAddress(doc.configuration.root_module.resources, address).expressions).env.push({ name: { constant_value: name }, value: { constant_value: value } });
  return doc;
}
const callerWith = (value) => withEnv(plan(), "kubernetes_deployment_v1.caller", "LEDGER_URL", value);

const CONNECTION = `
[[connections]]
from = "caller"
name = "ledger"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"

[connections.targets.kubernetesService]
name = "ledger"
namespace = "ops"
port = 8080
`;
const ROW = '[[bundles.external.env]]\nname = "LEDGER_URL"\nconnection = "ledger"\n\n';

/** The draft of the unedited plan, with caller's connection to Service ledger and the row that reads it. */
async function declared({ connection = true } = {}) {
  const toml = draftCluster(importFacts(plan()), { env: "prod" }).toml;
  if (!connection) return parseTomlToCluster(toml);
  const rowAt = '[[bundles.external.env]]\nname = "LOG_LEVEL"';
  assert.ok(toml.includes(rowAt), "the draft no longer writes caller's LOG_LEVEL row");
  return parseTomlToCluster(toml.replace(rowAt, () => ROW + rowAt) + CONNECTION);
}

const reportOf = async (doc, cluster) => buildReport(importFacts(doc), cluster ?? (await declared()), { env: "prod" });
/** The findings about connections and dials, and about the variable that carries ledger's address. */
const about = (report) => report.findings.filter((f) => !f.value || f.value.name === "LEDGER_URL").filter((f) => !(f.kind === "evidenced" && f.connection?.name === "server"));

const LEDGER = { name: "ledger", namespace: "ops", port: 8080 };
/** What the JSON output has beside `service`, empty where the target is nothing that Google Cloud runs. */
const NOT_GOOGLES = { cloudSql: { instance: "", port: 0 }, cloudRun: { name: "", region: "", projectNumber: "", project: "" } };
const SERVICE_LABEL = 'Service "ledger" in namespace "ops"';
const VARIABLE = { bundle: "caller", workload: "caller", env: "prod", field: "env", name: "LEDGER_URL", section: "Kubernetes deployments" };

test("a dial to the Service a connection names is evidenced, and so is the variable that carries it", async () => {
  for (const host of ["ledger.ops.svc.cluster.local", "ledger.ops.svc.cluster.local.", "ledger.ops.svc"]) {
    assert.deepEqual(about(await reportOf(callerWith(`http://${host}:8080`))), [
      { kind: "evidenced", connection: { from: "caller", name: "ledger", to: "", env: "prod", service: LEDGER }, dial: { section: "", by: "address", where: "env LEDGER_URL" } },
      { kind: "evidenced", value: VARIABLE, matched: `the address of ${SERVICE_LABEL} at port 8080, the target of connection "ledger", with the same path` },
    ], host);
  }
});

test("where nothing the caller is started with names the Service, the edge is unknown, and says by what it was looked for", async () => {
  const edge = about(await reportOf(plan())).find((f) => f.connection);
  assert.equal(edge.kind, "unknown");
  assert.equal(edge.reason, `nothing "caller" is started with names ${SERVICE_LABEL} (ledger.ops.svc.cluster.local) in these inputs`);
});

test("at another port the edge is unknown, the dial undeclared, and the variable contradicted", async () => {
  const report = await reportOf(callerWith("http://ledger.ops.svc.cluster.local:9090"));
  assert.deepEqual(about(report), [
    { kind: "unknown", connection: { from: "caller", name: "ledger", to: "", env: "prod", service: LEDGER }, reason: `"caller" names ${SERVICE_LABEL} at port 9090 (env LEDGER_URL), and the connection reaches port 8080` },
    { kind: "undeclared", from: "caller", dial: { to: "", section: "", by: "address", where: "env LEDGER_URL", service: { ...LEDGER, port: 9090 } }, reason: 'declares no connection to it at port 9090: connection "ledger" reaches port 8080' },
    { kind: "contradicted", value: VARIABLE, reason: `it reaches port 9090 of ${SERVICE_LABEL}, and connection "ledger" reaches port 8080` },
  ]);
  // In words, each names the Service where a bundle edge names the bundle.
  assert.deepEqual(renderReport(report).split("\n").filter((l) => /^ {2}(unknown|undeclared) /.test(l) && l.includes("ledger")), [
    `  unknown     caller → ${SERVICE_LABEL}, port 8080 (connection "ledger", env prod): "caller" names ${SERVICE_LABEL} at port 9090 (env LEDGER_URL), and the connection reaches port 8080`,
    `  undeclared  caller dials ${SERVICE_LABEL}, port 9090 (env LEDGER_URL), and cluster.toml declares no connection to it at port 9090: connection "ledger" reaches port 8080`,
  ]);
  // And as JSON: `to` is empty, and `service` names it.
  const json = (await declaredReport(report)).findings;
  assert.deepEqual(json.find((f) => f.kind === "undeclared").subject, {
    dial: { from: "caller", to: "", section: "", by: "address", where: "env LEDGER_URL", service: { ...LEDGER, port: 9090 }, ...NOT_GOOGLES },
  });
  assert.deepEqual(json.find((f) => f.subject.connection?.name === "ledger").subject.connection, { from: "caller", to: "", name: "ledger", env: "prod", service: LEDGER, ...NOT_GOOGLES });
  // A bundle edge's service is empty, so every consumer reads one shape.
  assert.deepEqual(json.find((f) => f.subject.connection?.name === "server").subject.connection.service, { name: "", namespace: "", port: 0 });
});

test("the variable is held to the Service by its whole URL, and what it cannot show is unknown", async () => {
  const valueOf = async (text) => (await reportOf(callerWith(text))).findings.find((f) => f.value?.name === "LEDGER_URL");
  for (const [text, kind, words] of [
    ["http://other.ops.svc:8080", "contradicted", `it is the address of Service "other" in namespace "ops", and the bundle binds it to connection "ledger", which reaches ${SERVICE_LABEL} in "prod"`],
    ["http://ledger.ops.svc:8080/v2", "contradicted", "the path after the address differs"],
    ["http://ledger.ops.svc", "contradicted", `it reaches port 80 of ${SERVICE_LABEL}, and connection "ledger" reaches port 8080`],
    ["http://ledger:8080", "unknown", `its text is not one URL whose host is a cluster DNS name, so whether it reaches ${SERVICE_LABEL}, which connection "ledger" reaches in "prod", is not shown`],
    // With the root's dot nothing completes it, and no Service has that name.
    ["http://ledger.ops.svc.:8080", "unknown", `its text is not one URL whose host is a cluster DNS name, so whether it reaches ${SERVICE_LABEL}, which connection "ledger" reaches in "prod", is not shown`],
    ["foo://ledger.ops.svc", "unknown", 'it states no port, and its scheme implies none, so whether it reaches port 8080, which connection "ledger" reaches, is not shown'],
  ]) {
    const finding = await valueOf(text);
    assert.deepEqual([finding.kind, finding.reason ?? finding.matched], [kind, words], text);
  }
});

test("a text that names the connection's address holds the Service's cluster DNS name and its port, and what it cannot show is unknown (ADR-0078 §5)", async () => {
  const at = (form) => `\${CLOISTER_CONNECTION_${form}_ledger}`;
  const reaches = `for connection "ledger", which reaches`;
  for (const [declares, text, kind, words] of [
    [at("HOST"), "ledger.ops.svc", "evidenced", `the same text, and the host of ${SERVICE_LABEL} for connection "ledger"`],
    [at("PORT"), "8080", "evidenced", `the same text, and port 8080 of ${SERVICE_LABEL} for connection "ledger"`],
    [`tcp(${at("ADDR")})/`, "tcp(ledger.ops.svc.cluster.local:8080)/", "evidenced", `the same text, and the address of ${SERVICE_LABEL} for connection "ledger"`],
    [`tcp(${at("ADDR")})/`, "tcp(ledger.ops.svc.cluster.local.:8080)/", "evidenced", `the same text, and the address of ${SERVICE_LABEL} for connection "ledger"`],
    [`${at("URL")}/v2`, "http://ledger.ops.svc:8080/v2", "evidenced", `the same text, and the address of ${SERVICE_LABEL} for connection "ledger"`],
    [at("HOST"), "other.ops.svc", "contradicted", `it is given the address of Service "other" in namespace "ops" ${reaches} ${SERVICE_LABEL} in "prod"`],
    [at("HOST"), "ledger.other.svc", "contradicted", `it is given the address of Service "ledger" in namespace "other" ${reaches} ${SERVICE_LABEL} in "prod"`],
    [at("PORT"), "80", "contradicted", `it is given port 80 ${reaches} port 8080 of ${SERVICE_LABEL} in "prod"`],
    [`tcp(${at("ADDR")})/`, "tcp(ledger.ops.svc:9090)/", "contradicted", `it is given port 9090 ${reaches} port 8080 of ${SERVICE_LABEL} in "prod"`],
    [`${at("URL")}/v2`, "http://ledger.ops.svc/v2", "contradicted", `it reaches port 80 of ${SERVICE_LABEL}, and connection "ledger" reaches port 8080`],
    [`${at("URL")}/v2`, "http://ledger.ops.svc:8080", "contradicted", "its text differs"],
    [at("HOST"), "ledger", "unknown", `what it is given for connection "ledger" is not the name of a Service, so whether it reaches ${SERVICE_LABEL}, which connection "ledger" reaches in "prod", is not shown`],
  ]) {
    const cluster = structuredClone(await declared());
    const row = cluster.bundles.find((b) => b.name === "caller").kind.external.env.find((e) => e.name === "LEDGER_URL");
    Object.assign(row, { connection: "", value: declares });
    const finding = (await reportOf(callerWith(text), cluster)).findings.find((f) => f.value?.name === "LEDGER_URL");
    assert.deepEqual([finding.kind, finding.reason ?? finding.matched], [kind, words], `${declares} ${text}`);
  }
});

// kubelet expands a reference in an env value from the rows before it
// (ADR-0074 §4, amendment of 2026-12-09). So an address whose port an earlier
// row gives is read at that port. One whose port no row these inputs show
// gives is a dial at no known port, which evidences the connection, and what
// the variable holds is not known.
test("a port given through a variable is the one kubelet expands it to, and one these inputs do not show is no known port", async () => {
  const withPort = (port) => {
    const doc = plan();
    if (port !== null) withEnv(doc, "kubernetes_deployment_v1.caller", "LEDGER_PORT", port);
    return withEnv(doc, "kubernetes_deployment_v1.caller", "LEDGER_URL", "http://ledger.ops.svc:$(LEDGER_PORT)");
  };
  for (const port of ["8080", "9090"]) {
    assert.deepEqual(about(await reportOf(withPort(port))), about(await reportOf(callerWith(`http://ledger.ops.svc:${port}`))), port);
  }
  assert.deepEqual(about(await reportOf(withPort(null))), [
    { kind: "evidenced", connection: { from: "caller", name: "ledger", to: "", env: "prod", service: LEDGER }, dial: { section: "", by: "address", where: "env LEDGER_URL" } },
    {
      kind: "unknown",
      value: VARIABLE,
      reason: "kubelet expands $(LEDGER_PORT) in it, and no row before it in its env list sets LEDGER_PORT: kubelet takes it from a ConfigMap or a Secret read as a whole, or from a variable it sets for a Service, which these inputs do not read, or else leaves it as written",
    },
  ]);
});

test("a dial to a Service no connection names is not judged: it may be a bundle's by a name these inputs do not join", async () => {
  const report = await reportOf(callerWith("http://ledger.ops.svc.cluster.local:8080"), await declared({ connection: false }));
  assert.deepEqual(report.findings.filter((f) => f.dial || f.connection?.name === "ledger"), report.findings.filter((f) => f.kind === "evidenced" && f.dial));
  // What the workload is started with is still held to the bundle, field by field.
  assert.deepEqual(report.findings.find((f) => f.value?.name === "LEDGER_URL"), { kind: "undeclared", value: VARIABLE, reason: "the workload sets it, and the bundle declares no such variable" });
});

test("another source's dial to a Service a connection names is undeclared", async () => {
  const doc = withEnv(callerWith("http://ledger.ops.svc:8080"), "kubernetes_job_v1.probe", "LEDGER_URL", "http://ledger.ops.svc:8080");
  const report = await reportOf(doc);
  assert.deepEqual(report.findings.filter((f) => f.kind === "undeclared" && f.dial), [
    { kind: "undeclared", from: "probe", dial: { to: "", section: "", by: "address", where: "env LEDGER_URL", service: LEDGER }, reason: "declares no such connection" },
  ]);
});

/**
 * The plan with a Deployment and a Service named ledger in namespace ops,
 * copied from server's: what the operator runs, which no bundle declares.
 * caller reads the Service's name from the Service resource, as it reads
 * server's.
 */
function withLedgerWorkload() {
  const doc = plan();
  const swap = (resource) => JSON.parse(JSON.stringify(resource).replaceAll('"server"', '"ledger"').replaceAll('"shop"', '"ops"').replaceAll(".server", ".ledger"));
  for (const address of ["kubernetes_deployment_v1.server", "kubernetes_service_v1.server"]) {
    for (const list of [doc.planned_values.root_module.resources, doc.resource_changes, doc.configuration.root_module.resources]) list.push(swap(byAddress(list, address)));
  }
  withEnv(doc, "kubernetes_deployment_v1.caller", "LEDGER_URL", "http://ledger.ops.svc.cluster.local:8080");
  const server = podOf(byAddress(doc.configuration.root_module.resources, "kubernetes_deployment_v1.caller").expressions).env[0].value;
  podOf(byAddress(doc.configuration.root_module.resources, "kubernetes_deployment_v1.caller").expressions).env.at(-1).value = swap(server);
  return doc;
}

test("a dial through a Service a connection names is judged as that Service, and not as the workload behind it", async () => {
  const report = await reportOf(withLedgerWorkload());
  // The ledger Deployment is no bundle. Reached only through the Service
  // cluster.toml names, the dial is that connection's, and nothing else.
  assert.deepEqual(about(report), [
    { kind: "evidenced", connection: { from: "caller", name: "ledger", to: "", env: "prod", service: LEDGER }, dial: { section: "", by: "address", where: "env LEDGER_URL" } },
    { kind: "evidenced", value: VARIABLE, matched: `the address of ${SERVICE_LABEL} at port 8080, the target of connection "ledger", with the same path` },
  ]);
  // Without the connection, the same dial is one to a workload no bundle declares.
  const bare = await reportOf(withLedgerWorkload(), await declared({ connection: false }));
  assert.deepEqual(bare.findings.filter((f) => f.kind === "undeclared" && f.dial).map((f) => [f.from, f.dial.to, f.dial.section]), [["caller", "ledger", "Kubernetes deployments"]]);
});
