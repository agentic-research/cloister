// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister inspect --env` beside a bundle whose image runs workerd with a
// Worker of its own: a host (ADR-0089 §1). Each env row of such a bundle is
// a binding of that Worker, and every placement gives a binding whose
// connection leaves the workerd its address on workerd's command line, after
// the bundle's args: `--external-addr=<worker>.<binding>=<address>`
// (ADR-0075 §14). So the workload is held to the bundle's args followed by
// those flags alone, and each binding to the flag that gives its external
// service an address, which workerd takes last. A variable of a binding's
// name is no binding: workerd gives a binding from its config.
//
// The plan is the trimmed Kubernetes one, with its caller made a host, and
// then what `cluster lower` writes for a host, read back.
//
//   node --test cli/test/facts/host-flags.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parseAllDocuments } from "yaml";

import { lowerDir } from "../../commands/cluster.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { addressFlags } from "../../lib/cluster/worker-connections.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { declaredReport } from "../../lib/facts/report-json.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const plan = () => JSON.parse(readFileSync(here("../../../test/fixtures/terraform/kubernetes-plan.show.json"), "utf8"));
const CALLER = "kubernetes_deployment_v1.caller";
const podOf = (block) => block.spec[0].template[0].spec[0].container[0];
const byAddress = (list, address) => list.find((r) => r.address === address);

/**
 * The plan with caller's container started with `args`, in every place the
 * plan records them, and with no variables unless `env` keeps them.
 */
function callerStarted(args, { env = false, sensitive = false } = {}) {
  const doc = plan();
  const planned = byAddress(doc.planned_values.root_module.resources, CALLER);
  const unknown = byAddress(doc.resource_changes, CALLER).change.after_unknown;
  const written = byAddress(doc.configuration.root_module.resources, CALLER).expressions;
  podOf(planned.values).args = args;
  podOf(planned.sensitive_values).args = sensitive ? true : args.map(() => false);
  podOf(unknown).args = args.map(() => false);
  podOf(written).args = { constant_value: args };
  if (!env) {
    for (const block of [planned.values, planned.sensitive_values, unknown]) podOf(block).env = [];
    podOf(written).env = [];
  }
  return doc;
}

/**
 * The draft of the unedited plan, with caller made a host: it names its own
 * Worker, and keeps only the row bound to a connection, since a Worker's
 * bundle has no other kind (the parser refuses it). `edit` changes the file
 * as an operator would.
 */
async function declared(edit = () => {}) {
  const file = parseToml(draftCluster(importFacts(plan()), { env: "prod" }).toml);
  const caller = file.bundles.find((b) => b.name === "caller");
  caller.workerdServiceName = "caller";
  caller.external.env = caller.external.env.filter((row) => row.connection);
  edit(file);
  return parseTomlToCluster(stringifyToml(file));
}

const reportOf = async (doc, cluster) => buildReport(importFacts(doc), cluster ?? (await declared()), { env: "prod" });
/** caller's findings about its start and its bindings, as [kind, field, name, what matched or why]. */
const startOf = (report) => report.findings
  .filter((f) => f.value?.bundle === "caller" && ["command", "binding"].includes(f.value.field))
  .map((f) => [f.kind, f.value.field, f.value.name, f.matched ?? f.reason]);

const FLAG = "--external-addr=caller.SERVER_URL=server.shop.svc.cluster.local:8080";
const COMMAND = ["evidenced", "command", "", "the same command and arguments"];
const REACHED = ["evidenced", "binding", "SERVER_URL", 'the address of "server", the target of connection "server"'];

test("workerd's address flags are read in each spelling it documents, split at the first \"=\"", () => {
  assert.deepEqual(addressFlags([
    "serve", "--external-addr=a.B=h:1", "--external-addr", "a.C=h:2", "-ea.D=[::1]:3", "-e", "a.E=unix:/s=x", "--experimental", "/c.capnp",
  ]), [
    { at: 1, length: 1, service: "a.B", address: "h:1" },
    { at: 2, length: 2, service: "a.C", address: "h:2" },
    { at: 4, length: 1, service: "a.D", address: "[::1]:3" },
    { at: 5, length: 2, service: "a.E", address: "unix:/s=x" },
  ]);
  // A value with no "=" before the address names no service, and a flag with
  // no value is none. Neither is skipped past: what follows is read.
  assert.deepEqual(addressFlags(["-e", "nothing", "--external-addr=", "-e=x", "--external-addr"]), []);
  assert.deepEqual(addressFlags(["--verbose", "-e"]), []);
  // An argument the plan does not give as text is none.
  assert.deepEqual(addressFlags([null, "-e", null, 7]), []);
  // workerd reads no option after a `--` of its own.
  assert.deepEqual(addressFlags(["serve", "-ea.B=h:1", "--", "--external-addr=a.C=h:2", "-ea.D=h:3"]), [{ at: 1, length: 1, service: "a.B", address: "h:1" }]);
});

test("a host started with its args and then an address for each binding that leaves its workerd is evidenced, binding by binding", async () => {
  const report = await reportOf(callerStarted(["pause", FLAG]));
  assert.deepEqual(startOf(report), [COMMAND, REACHED]);
  // It is not the gateway's host, so it reads no variable (ADR-0090 §5), and
  // none is compared or reported.
  assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "caller" && f.value.field === "env"), []);
  // Each spelling workerd reads is the same start.
  for (const spelling of [["--external-addr", FLAG.slice("--external-addr=".length)], ["-e", FLAG.slice("--external-addr=".length)], [`-e${FLAG.slice("--external-addr=".length)}`]]) {
    assert.deepEqual(startOf(await reportOf(callerStarted(["pause", ...spelling]))), [COMMAND, REACHED], spelling.join(" "));
  }
});

test("a binding given no address keeps the image's, where nothing answers: contradicted", async () => {
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause"]))), [
    COMMAND,
    ["contradicted", "binding", "SERVER_URL", 'the workload gives workerd no address for its external service "caller.SERVER_URL", which keeps the image\'s 127.0.0.1:0, where nothing answers'],
  ]);
});

test("workerd takes the last address given for a service, and so does the comparison", async () => {
  const elsewhere = "--external-addr=caller.SERVER_URL=unix:/run/server.sock";
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", elsewhere, FLAG]))), [COMMAND, REACHED]);
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", FLAG, elsewhere]))), [
    COMMAND,
    ["unknown", "binding", "SERVER_URL", "its address is not a host and a port, so what it reaches is not shown"],
  ]);
});

test("an address that is not one workload's in these inputs is unknown, and a host's own args are not a placement's", async () => {
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", "--external-addr=caller.SERVER_URL=server:8080"]))), [
    COMMAND,
    ["unknown", "binding", "SERVER_URL", 'its address is not one workload\'s address in these inputs, so whether it reaches "server" is not shown'],
  ]);
});

test("an argument after the bundle's args that is no address is contradicted, and each binding is still held", async () => {
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", FLAG, "--verbose"]))), [
    ["contradicted", "command", "", "after the bundle's args it passes an argument that is no address workerd gives an external service, and a placement appends only those (ADR-0075 §14)"],
    REACHED,
  ]);
});

test("an address in the bundle's own args is not one its placement appends", async () => {
  const cluster = await declared((file) => { file.bundles.find((b) => b.name === "caller").external.args = ["pause", FLAG]; });
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", FLAG]), cluster)), [COMMAND, REACHED]);
  assert.deepEqual(startOf(await reportOf(callerStarted(["pause", FLAG, "--verbose"]), cluster)), [
    ["contradicted", "command", "", "after the bundle's args it passes an argument that is no address workerd gives an external service, and a placement appends only those (ADR-0075 §14)"],
    REACHED,
  ]);
});

test("arguments that do not begin with the bundle's leave each binding unknown", async () => {
  assert.deepEqual(startOf(await reportOf(callerStarted(["netexec", FLAG]))), [
    ["contradicted", "command", "", "its command and arguments differ"],
    ["unknown", "binding", "SERVER_URL", "its arguments do not begin with the bundle's args, so which of them give workerd the addresses is not read"],
  ]);
});

test("arguments the plan withholds leave the start and each binding unknown", async () => {
  const [command, binding] = startOf(await reportOf(callerStarted(["pause", FLAG], { sensitive: true })));
  assert.deepEqual([command[0], binding[0], binding[1], binding[2]], ["unknown", "unknown", "binding", "SERVER_URL"]);
  assert.match(binding[3], /^its arguments are .+, so the addresses they give are not known$/);
});

test("an address for a service no binding declares is undeclared, by that service: what a flag written before the service was named for its Worker gives", async () => {
  // Before ADR-0075's amendment of 2026-12-08 the service was the binding's
  // name alone. workerd stops at such a flag before it serves, since the
  // config no longer defines that service.
  const old = "--external-addr=SERVER_URL=server.shop.svc.cluster.local:8080";
  const report = await reportOf(callerStarted(["pause", old]));
  assert.deepEqual(startOf(report), [
    COMMAND,
    ["contradicted", "binding", "SERVER_URL", 'the workload gives workerd no address for its external service "caller.SERVER_URL", which keeps the image\'s 127.0.0.1:0, where nothing answers'],
    ["undeclared", "binding", "SERVER_URL", 'it gives an address to the external service "SERVER_URL", which no binding of the bundle\'s Workers declares. A config generated from cluster.toml defines no service of that name, and workerd stops at such a flag before it serves (ADR-0075 §14)'],
  ]);
  // In words, and as the JSON declares a value finding, with the new field.
  assert.ok(renderReport(report).includes('caller binding "SERVER_URL" in env prod'), renderReport(report));
  const json = (await declaredReport(report)).findings.filter((f) => f.subject.value?.field === "binding");
  assert.deepEqual(json.map((f) => [f.kind, f.subject.value.name]), [["contradicted", "SERVER_URL"], ["undeclared", "SERVER_URL"]]);
});

test("a variable of a binding's name is undeclared: workerd gives a Worker its bindings from its config, never from a variable", async () => {
  const report = await reportOf(callerStarted(["pause", FLAG], { env: true }));
  assert.deepEqual(startOf(report), [COMMAND, REACHED]);
  assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "caller" && f.value.field === "env").map((f) => [f.kind, f.value.name, f.reason]), [
    ["undeclared", "SERVER_URL", 'the bundle reads it as a service binding of the Worker "caller", which workerd gives it from its config and not from a variable: a binding\'s address is on workerd\'s command line (ADR-0075 §14)'],
    ["undeclared", "LOG_LEVEL", "the workload sets it, and the bundle declares no such variable"],
    ["undeclared", "DB_PASSWORD", "the workload sets it, and the bundle declares no such variable"],
  ]);
});

test("a binding to a Service cloister does not place is held to that Service's cluster DNS name and port", async () => {
  // caller reads connection "ledger" as LEDGER_URL, to Service ledger in
  // namespace ops at 8080 (ADR-0069 §1), and no longer reads "server".
  const cluster = await declared((file) => {
    file.bundles.find((b) => b.name === "caller").external.env = [{ name: "LEDGER_URL", connection: "ledger" }];
    file.connections.push({ from: "caller", name: "ledger", appProtocol: "art.http", targets: [{ env: "prod", kubernetesService: { name: "ledger", namespace: "ops", port: 8080 } }] });
  });
  const flag = (address) => `--external-addr=caller.LEDGER_URL=${address}`;
  const LEDGER = 'Service "ledger" in namespace "ops"';
  for (const [address, kind, words] of [
    ["ledger.ops.svc.cluster.local:8080", "evidenced", `the address of ${LEDGER} at port 8080, the target of connection "ledger"`],
    ["ledger.ops.svc:8080", "evidenced", `the address of ${LEDGER} at port 8080, the target of connection "ledger"`],
    ["ledger.ops.svc:9090", "contradicted", `it reaches port 9090 of ${LEDGER}, and connection "ledger" reaches port 8080`],
    ["server.shop.svc.cluster.local:8080", "contradicted", `it is the address of Service "server" in namespace "shop", and the bundle binds it to connection "ledger", which reaches ${LEDGER} in "prod"`],
    ["ledger:8080", "unknown", `its host is not a cluster DNS name, so whether it reaches ${LEDGER}, which connection "ledger" reaches in "prod", is not shown`],
  ]) {
    assert.deepEqual(startOf(await reportOf(callerStarted(["pause", flag(address)]), cluster)), [COMMAND, [kind, "binding", "LEDGER_URL", words]], address);
  }
});

// ── What `cluster lower` writes for a host, read back ───────────────────────

const LOWERED = `
[metadata]
name = "host-flags"
version = "0.0.1"

[[bundles]]
name = "edge"
kind = "external"
tier = "cluster"
workerdServiceName = "edge"

[bundles.external]
image = "example.com/edge:1"
entryPoint = "/usr/local/bin/workerd"
args = ["serve", "--experimental", "/etc/workerd/config.capnp"]

[[bundles.external.env]]
name = "API"
connection = "api"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "edge.yaml"

[[bundles]]
name = "api"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/api:1"
entryPoint = "/bin/api"

[[bundles.ports]]
name = "http"
port = 9000
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "prod"
kind = "kubernetes"
manifest = "api.yaml"

[[connections]]
from = "edge"
name = "api"
appProtocol = "art.http"

[[connections.targets]]
env = "prod"
bundle = "api"
port = "http"
`;

/** A plan that applies `objects` as kubernetes_manifest resources, knowing every value. */
const manifestPlan = (objects) => withChanges({
  format_version: "1.2",
  planned_values: { root_module: { resources: objects.map((object, i) => ({
    address: `kubernetes_manifest.m${i}`, mode: "managed", type: "kubernetes_manifest", name: `m${i}`,
    values: { manifest: object }, sensitive_values: { manifest: {} },
  })) } },
  configuration: { root_module: { resources: [] } },
});

test("what `cluster lower` writes for a host is what inspect holds it to: its args, then its binding's address, evidenced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-flags-"));
  try {
    writeFileSync(join(dir, "cluster.toml"), LOWERED);
    const { written } = await lowerDir({ root: dir, env: "prod" });
    const objects = written.flatMap((file) => parseAllDocuments(readFileSync(join(dir, file), "utf8")).map((d) => d.toJS()));
    const [edge] = objects.filter((o) => o.kind === "Deployment" && o.metadata.name === "edge");
    assert.deepEqual(edge.spec.template.spec.containers[0].args, ["serve", "--experimental", "/etc/workerd/config.capnp", "--external-addr=edge.API=api.api.svc.cluster.local:9000"]);
    const report = buildReport(importFacts(manifestPlan(objects)), await parseTomlToCluster(LOWERED), { env: "prod" });
    assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "edge" && f.kind !== "evidenced"), []);
    assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "edge" && ["command", "binding"].includes(f.value.field)).map((f) => [f.value.field, f.value.name, f.matched]), [
      ["command", "", "the same command and arguments"],
      ["binding", "API", 'the address of "api", the target of connection "api"'],
    ]);
    // And the edge itself: the one dial the host's container makes is the declared connection.
    assert.deepEqual(report.findings.filter((f) => f.kind !== "evidenced" && (f.connection || f.dial)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Worker inside the host that dials out is held as the host's own binding is: by its flag, named for the Worker, on the host's command line", async () => {
  // LOWERED, with the connection to api declared by a Worker inside "edge"
  // (ADR-0089 §4, "Ends in two hosts"): the host's process dials it.
  const file = parseToml(LOWERED);
  delete file.bundles.find((b) => b.name === "edge").external.env;
  file.bundles.push({ name: "tool", kind: "workerd", tier: "cluster", workerdServiceName: "tool", workerd: { host: "edge", env: [{ name: "API", connection: "api" }] } });
  file.connections[0].from = "tool";
  // A third workload, whose address the Worker's flag is given below.
  file.bundles.push({
    name: "ledger", kind: "external", tier: "cluster",
    external: { image: "example.com/ledger:1", entryPoint: "/bin/ledger" },
    ports: [{ name: "http", port: 7000, appProtocol: "art.http", expose: "cluster" }],
    placements: [{ env: "prod", kind: "kubernetes", manifest: "ledger.yaml" }],
  });
  const toml = stringifyToml(file);
  const dir = mkdtempSync(join(tmpdir(), "host-flags-"));
  try {
    writeFileSync(join(dir, "cluster.toml"), toml);
    const { written } = await lowerDir({ root: dir, env: "prod" });
    assert.deepEqual(written, ["edge.yaml", "api.yaml", "ledger.yaml"]);
    const objects = written.flatMap((f) => parseAllDocuments(readFileSync(join(dir, f), "utf8")).map((d) => d.toJS()));
    const [edge] = objects.filter((o) => o.kind === "Deployment" && o.metadata.name === "edge");
    assert.deepEqual(edge.spec.template.spec.containers[0].args, ["serve", "--experimental", "/etc/workerd/config.capnp", "--external-addr=tool.API=api.api.svc.cluster.local:9000"]);
    const report = buildReport(importFacts(manifestPlan(objects)), await parseTomlToCluster(toml), { env: "prod" });
    assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "edge" && f.kind !== "evidenced"), []);
    // Named by its external service: the host may read a binding of that name too.
    assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "edge" && ["command", "binding"].includes(f.value.field)).map((f) => [f.value.field, f.value.name, f.matched]), [
      ["command", "", "the same command and arguments"],
      ["binding", "tool.API", 'the address of "api", the target of connection "api"'],
    ]);
    // The edge itself is dialled by the host's container, which these inputs show.
    assert.deepEqual(report.findings.filter((f) => f.kind !== "evidenced" && (f.connection || f.dial)), []);
    // Given another workload's address, it says which Worker binds it.
    const elsewhere = objects.map((o) => (o === edge ? structuredClone(o) : o));
    elsewhere.find((o) => o.kind === "Deployment" && o.metadata.name === "edge").spec.template.spec.containers[0].args[3] = "--external-addr=tool.API=ledger.ledger.svc.cluster.local:7000";
    const wrong = buildReport(importFacts(manifestPlan(elsewhere)), await parseTomlToCluster(toml), { env: "prod" });
    assert.deepEqual(wrong.findings.filter((f) => f.value?.field === "binding").map((f) => [f.kind, f.value.name, f.reason]), [
      ["contradicted", "tool.API", 'it is the address of "ledger" (the bundle "ledger"), and the Worker "tool" inside it binds it to connection "api", which reaches "api" in "prod"'],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
