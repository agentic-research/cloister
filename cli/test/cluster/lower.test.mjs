// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `cloister cluster lower`: a bundle, as cluster.toml declares it, lowered to
// the workload of one placement (ADR-0074 §7). cluster.toml is the only
// input: the same emitter serves a hand-written file and a drafted one.

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { emitK8sDir, FindingsRefusal, lowerDir, main as clusterMain } from "../../commands/cluster.mjs";
import { FAIL_ON_KINDS } from "../../commands/inspect.mjs";
import { guestAddresses, lowerEnvironment } from "../../commands/runtime-plan.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { connectionKey, envSource, secretBorne, secretIn, secretReads, toLabel } from "../../lib/cluster/connections.mjs";
import { ADDRESS_FAIL_ON } from "../../lib/cluster/emit-k8s.mjs";
import { podsIn } from "../../lib/cluster/manifest-pods.mjs";
import { clusterGraph } from "../../lib/cluster/graph.mjs";
import { KIND_SMOKE_NODE_PORTS, asTheKindSmokeEdits, declareLess } from "../../../dev/lowered-kind-edits.mjs";
import { declaredProcess, processFindings } from "../../../dev/process-values.mjs";
import { EXIT_FINDINGS } from "../../lib/fail-on.mjs";
import { CPU_PERIOD_US, cpuQuotaUs, limitValue } from "../../lib/cluster/limits.mjs";
import { DraftChoiceError, draftCluster } from "../../lib/facts/draft.mjs";
import { kubeletExpand } from "../../lib/cluster/kubelet-values.mjs";
import { YAML_VERSIONS, readYamlDocuments } from "../../lib/yaml-text.mjs";
import { AWKWARD } from "../fixtures/awkward-strings.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { admittedFrom, bundleIn, callerRulesIn, editToml, editYaml, headerOf, named, namespacesIn, objectIn, objectsIn, peersIn, stringsIn, wordsOf, writtenYaml } from "../fixtures/parsed.mjs";
import { buildReport } from "../../lib/facts/report.mjs";

// Written by hand: no plan is involved in lowering.
const HAND = `
[metadata]
name = "shop"
version = "0.1.0"

[[bundles]]
name = "orders"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/orders:1"
entryPoint = "/bin/orders"
args = ["serve"]

[[bundles.external.env]]
name = "PAYMENTS_URL"
connection = "payments"
path = "/v1"

[[bundles.external.env]]
name = "LOG_LEVEL"
value = "debug"

[[bundles.external.env]]
name = "DB_PASSWORD"
secret = "orders-db"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "orders.yaml"

[[bundles]]
name = "payments"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/payments:1"

[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "payments.yaml"

[[bundles]]
name = "nightly"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/nightly:1"
runs = "job"

[[bundles.external.env]]
name = "TARGET"
connection = "payments"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "jobs/nightly.yaml"

[[connections]]
from = "orders"
name = "payments"
appProtocol = "art.http"
minStrength = "policy"

[[connections.targets]]
env = "local"
bundle = "payments"
port = "http"

[[connections]]
from = "nightly"
name = "payments"
appProtocol = "art.http"

[[connections.targets]]
env = "local"
bundle = "payments"
port = "http"
`;

const containerOf = (yaml) => objectsIn(yaml).find((o) => o.spec?.template).spec.template.spec.containers[0];
// What a lowered manifest's header says, its lines joined (headerOf).
const header = (yaml) => headerOf(yaml).join("\n");
// A container's command and args as kubelet starts it. A reference it would
// expand reads as "<NAME from the environment>", so an item matches only when
// nothing in it is expanded.
const startedWith = (c) => [c.command, c.args].map((items) => items?.map((v) => kubeletExpand(v, (name) => `<${name} from the environment>`)));

function inDir(toml, run) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-lower-"));
  writeFileSync(join(dir, "cluster.toml"), toml);
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// A copy of a whole cluster directory of this repository: its cluster.toml and
// every file a placement row lists beside the manifest lowering writes.
function inCopyOf(path, run) {
  const dir = mkdtempSync(join(tmpdir(), "cluster-lower-"));
  cpSync(fileURLToPath(new URL(`../../../${path}/`, import.meta.url)), dir, { recursive: true });
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// Every kind `cluster k8s --fail-on` may name, as the kind smoke passes them
// (dev/lowered-kind.sh): what lowering writes leaves nothing for a note.
const STRICT = [...ADDRESS_FAIL_ON];
const SMOKE_K8S_FLAGS = `--locked --fail-on ${STRICT.join(",")}`;
const smokeScript = () => readFileSync(fileURLToPath(new URL("../../../dev/lowered-kind.sh", import.meta.url)), "utf8");
// The cluster directory of the kind smoke's `kubernetes` scenario.
const KIND_SMOKE = "test/e2e/lowered-kind";
// And of its `knative` one.
const KNATIVE_SMOKE = "test/e2e/lowered-knative";
// The smoke's edits to what lowering writes, as an operator would make them
// (dev/lowered-kind-edits.mjs). The smoke makes them with the same function.
const SMOKE_NODE_PORT_LINES = Object.values(KIND_SMOKE_NODE_PORTS).map(({ file, port, nodePort }) => `node "$ROOT/dev/publish-node-port.mjs" "$WORK/${file}" ${port} ${nodePort}`);
/** Hold `dev/lowered-kind.sh` to each of `lines`, which it must run. */
const smokeRuns = (...lines) => { for (const line of lines) assert.ok(smokeScript().includes(line), `dev/lowered-kind.sh does not run: ${line}`); };

test("a hand-written bundle is lowered: Deployment and Service, or a Job, at the path its placement names", async () => {
  await inDir(HAND, async (dir) => {
    const { written, kept } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual([written, kept], [["orders.yaml", "payments.yaml", "jobs/nightly.yaml"], []]);
    assert.deepEqual(objectsIn(readFileSync(join(dir, "payments.yaml"), "utf8")).map((o) => o.kind), ["Deployment", "Service"]);
    // orders exposes no port, so it has no Service; nightly runs to completion.
    assert.deepEqual(objectsIn(readFileSync(join(dir, "orders.yaml"), "utf8")).map((o) => o.kind), ["Deployment"]);
    assert.deepEqual(objectsIn(readFileSync(join(dir, "jobs/nightly.yaml"), "utf8")).map((o) => o.kind), ["Job"]);
    const service = objectsIn(readFileSync(join(dir, "payments.yaml"), "utf8"))[1];
    assert.deepEqual(service.spec.ports, [{ name: "http", port: 8080, targetPort: 8080, appProtocol: "art.http" }]);
  });
});

test("an env row is written by what it is: a literal, an address for this placement, a secret reference", async () => {
  await inDir(HAND, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const orders = readFileSync(join(dir, "orders.yaml"), "utf8");
    assert.deepEqual(containerOf(orders), {
      name: "orders",
      image: "example.com/orders:1",
      command: ["/bin/orders"],
      args: ["serve"],
      env: [
        { name: "PAYMENTS_URL", value: "http://payments.payments.svc.cluster.local:8080/v1" },
        { name: "LOG_LEVEL", value: "debug" },
        { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "orders-db", key: "latest" } } },
      ],
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, seccompProfile: { type: "RuntimeDefault" } },
    });
    assert.match(header(orders), /^Written for this placement:\n {2}- env PAYMENTS_URL: the address of connection "payments", with "\/v1" appended$/m);
    assert.match(header(orders), /^For you to provide:\n {2}- env DB_PASSWORD: create Secret "orders-db" with key "latest" in namespace "orders"/m);
    assert.match(header(readFileSync(join(dir, "payments.yaml"), "utf8")), /admits only its declared callers: orders, nightly\./);
  });
});

test("what lower writes is accepted by cluster k8s, which ties each written address to its connection", async () => {
  await inDir(HAND, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(written.references.map((r) => [r.bundle, r.where, r.to, r.connections]), [
      ["orders", "env PAYMENTS_URL", "payments", ["payments"]],
      ["nightly", "env TARGET", "payments", ["payments"]],
    ]);
    assert.deepEqual(written.unreferenced, []);
    assert.ok(written.files.includes("payments/20-networkpolicy.yaml"));
  });
});

// A secret's value is not in a manifest that is safe to keep, so a reference
// to one resolves to nothing. That is not something the check failed to read
// when cluster.toml says the variable reads exactly that secret: it is the
// declaration, lowered. Anything else that resolves to nothing is unknown.
test("a variable that reads the secret cluster.toml declares for it is declared, and --fail-on unknown accepts it", async () => {
  await inDir(HAND, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    assert.deepEqual(written.unread, [
      { bundle: "orders", container: "orders", where: "env DB_PASSWORD", kind: "Secret", name: "orders-db", variable: "DB_PASSWORD", key: "latest", namespace: "orders", declared: true },
    ]);
    assert.deepEqual(written.notes.filter((n) => n.kind !== "evidenced"), [
      { kind: "declared", text: '"orders" container "orders" env DB_PASSWORD comes from key "latest" of Secret "orders-db", as cluster.toml declares. No manifest read here defines it, so its value is not read' },
    ]);
  });
});

// Of the bundle's own container such a reference is refused (manifest-starts.test.mjs).
test("in a container that is not the bundle's, a secret reference that is not the declared one is unknown: another name, another key, a whole Secret", async () => {
  // What cluster.toml declares for the variable, said under a reference that is not it.
  const pointer = 'cluster.toml declares key "latest" of secret "orders-db" for DB_PASSWORD';
  // The variable's row in the container's env.
  const row = (container) => named(container.env, "DB_PASSWORD", "env rows");
  const toml = editToml(HAND, (doc) => { bundleIn(doc, "orders").placements[0].container = "orders"; });
  for (const [what, change, note, more] of [
    ["another Secret", (container) => { row(container).valueFrom.secretKeyRef.name = "other-db"; }, '"orders" container "proxy" env DB_PASSWORD comes from key "latest" of Secret "other-db", which no manifest read here defines in namespace "orders"; not read', pointer],
    ["another key", (container) => { row(container).valueFrom.secretKeyRef.key = "previous"; }, '"orders" container "proxy" env DB_PASSWORD comes from key "previous" of Secret "orders-db", which no manifest read here defines in namespace "orders"; not read', pointer],
    ["a ConfigMap of that name", (container) => { row(container).valueFrom = { configMapKeyRef: row(container).valueFrom.secretKeyRef }; }, '"orders" container "proxy" env DB_PASSWORD comes from key "latest" of ConfigMap "orders-db", which no manifest read here defines in namespace "orders"; not read', pointer],
    ["a whole Secret", (container) => { container.envFrom = [{ secretRef: { name: "orders-db" } }]; }, '"orders" container "proxy" envFrom comes from Secret "orders-db", which no manifest read here defines in namespace "orders"; not read', undefined],
  ]) {
    await inDir(toml, async (dir) => {
      await lowerDir({ root: dir, env: "local" });
      const after = editYaml(readFileSync(join(dir, "orders.yaml"), "utf8"), (docs) => {
        const { containers } = objectIn(docs, "Deployment", "orders").spec.template.spec;
        const beside = { ...structuredClone(named(containers, "orders", "containers")), name: "proxy" };
        change(beside);
        containers.push(beside);
      });
      writeFileSync(join(dir, "orders.yaml"), after);
      const lenient = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
      const expected = { kind: "unknown", text: note, ...(more ? { more } : {}) };
      assert.deepEqual(lenient.notes.filter((n) => n.text === note), [expected], `${what}: ${JSON.stringify(lenient.notes)}`);
      await assert.rejects(emitK8sDir({ root: dir, env: "local", out: join(dir, "strict"), failOn: ["unknown"] }), (error) => {
        assert.ok(error instanceof FindingsRefusal, what);
        assert.deepEqual(error.findings.filter((f) => f.text === note), [expected], what);
        return true;
      });
      // And the command says the same two lines, the pointer under its note.
      const err = [];
      assert.equal(await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", join(dir, "cli"), "--fail-on", "unknown"], { log: () => {}, errLog: (l) => err.push(l) }), EXIT_FINDINGS, what);
      const at = err.indexOf(`cloister cluster k8s: unknown: ${note}`);
      assert.notEqual(at, -1, `${what}: ${err.join("\n")}`);
      if (more) assert.equal(err[at + 1], `  ${more}`, what);
    });
  }
});

test("a manifest that exists is never overwritten", async () => {
  await inDir(HAND, async (dir) => {
    writeFileSync(join(dir, "orders.yaml"), "# mine\n");
    const { written, kept } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual([written, kept], [["payments.yaml", "jobs/nightly.yaml"], ["orders.yaml"]]);
    assert.equal(readFileSync(join(dir, "orders.yaml"), "utf8"), "# mine\n");
    // Running again writes nothing.
    assert.deepEqual((await lowerDir({ root: dir, env: "local" })).written, []);
  });
});

test("two bundles that name one manifest file are refused by name, and neither is written", async () => {
  const one = editToml(HAND, (doc) => { named(bundleIn(doc, "payments").placements.map((p) => ({ name: p.env, p })), "local").p.manifest = "orders.yaml"; });
  await inDir(one, async (dir) => {
    const before = readdirSync(dir);
    await assert.rejects(lowerDir({ root: dir, env: "local" }), new Error(
      'bundle "payments" names orders.yaml as its manifest for env "local", and so does bundle "orders". ' +
        "`cloister cluster lower` writes one bundle's manifest to a file. Name another file in one of the two placement rows",
    ));
    assert.deepEqual(readdirSync(dir), before);
    // A file that is there is its operator's, whoever names it.
    writeFileSync(join(dir, "orders.yaml"), "# mine\n");
    assert.deepEqual((await lowerDir({ root: dir, env: "local" })).written, ["jobs/nightly.yaml"]);
    assert.equal(readFileSync(join(dir, "orders.yaml"), "utf8"), "# mine\n");
  });
});

const refusals = [
  ["an env row with a value and a connection", (t) => t.replace('name = "PAYMENTS_URL"\n', 'name = "PAYMENTS_URL"\nvalue = "x"\n'),
    /bundle "orders" env "PAYMENTS_URL" sets value and connection: a variable's value comes from exactly one of value, connection or secret/],
  ["a binding to a connection the bundle does not declare", (t) => t.replace('connection = "payments"\npath', 'connection = "ledger"\npath'),
    /bundle "orders" env "PAYMENTS_URL" is bound to connection "ledger", but bundle "orders" declares no connection of that name \(it declares: payments\)/],
  ["a path without a connection", (t) => t.replace('name = "LOG_LEVEL"\n', 'name = "LOG_LEVEL"\npath = "/x"\n'),
    /bundle "orders" env "LOG_LEVEL" sets path without connection/],
  ["a secretKey without a secret", (t) => t.replace('name = "LOG_LEVEL"\n', 'name = "LOG_LEVEL"\nsecretKey = "k"\n'),
    /bundle "orders" env "LOG_LEVEL" sets secretKey without secret/],
  ["a run mode that is not one", (t) => t.replace('runs = "job"', 'runs = "cron"'), /bundle "nightly": runs "cron" is not one of service, job/],
  ["a job that exposes a port", (t) => t.replace('image = "example.com/payments:1"', 'image = "example.com/payments:1"\nruns = "job"'),
    /bundle "payments" runs = "job" but exposes port "http": a job runs to completion/],
  ["a non-string connection", (t) => t.replace('connection = "payments"\npath', 'connection = 1\npath'), /env "PAYMENTS_URL": connection must be a string/],
];
for (const [label, edit, pattern] of refusals) {
  test(`cluster.toml refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(edit(HAND)), pattern);
  });
}

test("the new fields survive the canonical round trip, and unused ones are not written", async () => {
  const cluster = await parseTomlToCluster(HAND);
  const canonical = clusterToToml(cluster);
  assert.deepEqual(await parseTomlToCluster(canonical), cluster);
  assert.match(canonical, /connection = "payments"\nname = "PAYMENTS_URL"\npath = "\/v1"\n/);
  assert.match(canonical, /name = "LOG_LEVEL"\nvalue = "debug"\n/);
  assert.ok(!/(connection|path|secret|secretKey|runs) = ""/.test(canonical), canonical);
  assert.match(canonical, /runs = "job"/);
});

test("lowering refuses what it cannot write, by name", async () => {
  // An address across placements: payments is not on Kubernetes in this env.
  const split = HAND.replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements]]\nenv = "edge"\nkind = "cloudRun"')
    .replace('[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"', '[[bundles.placements]]\nenv = "edge"\nkind = "kubernetes"\nmanifest = "orders.yaml"')
    .replace('minStrength = "policy"\n\n[[connections.targets]]\nenv = "local"', '\n[[connections.targets]]\nenv = "edge"');
  await inDir(split, async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "edge" }), /bundle "orders" env "PAYMENTS_URL": connection "payments" reaches "payments", which is placed "cloudRun" for env "edge"/);
  });
  await inDir(HAND.replace('secret = "orders-db"', 'secret = "Orders_DB"'), async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "local" }), /secret "Orders_DB" key "latest" cannot name a Kubernetes Secret and key/);
  });
  await inDir(HAND, async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "prod" }), /no bundle is placed "kubernetes", "knative" or "cloudRun" for env "prod"/);
  });
});

test("a bundle lowered with a Service has a name Kubernetes creates a Service under: a letter first", async () => {
  // payments exposes a port, so it is lowered with a Service of its name.
  const service = HAND.replace('name = "payments"\nkind = "external"', 'name = "9payments"\nkind = "external"').replaceAll('bundle = "payments"', 'bundle = "9payments"');
  await inDir(service, async (dir) => {
    await assert.rejects(
      lowerDir({ root: dir, env: "local" }),
      /bundle "9payments" exposes a port, so it is lowered with a Service named after it, which a peer dials, and Kubernetes creates a Service only under a DNS-1035 label \(a-z, 0-9 and hyphen, starting with a letter; ValidateServiceName in Kubernetes 1\.37\), but "9payments" starts with "9", not a letter\. Rename the bundle/,
    );
    assert.deepEqual(readdirSync(dir), ["cluster.toml"]);
  });
  // A job that exposes no port has no Service: its name is a namespace's and
  // a Job's, which a digit may start.
  const job = HAND.replace('name = "nightly"\nkind = "external"', 'name = "9nightly"\nkind = "external"').replace('from = "nightly"', 'from = "9nightly"');
  await inDir(job, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const objects = objectsIn(readFileSync(join(dir, "jobs/nightly.yaml"), "utf8"));
    assert.deepEqual(objects.map((o) => [o.kind, o.metadata.name, o.metadata.namespace]), [["Job", "9nightly", "9nightly"]]);
  });
  // A Knative Service is served at a Kubernetes Service of its name.
  const knative = KNATIVE.replace('name = "orders"\nkind = "external"', 'name = "9orders"\nkind = "external"').replace('from = "orders"', 'from = "9orders"');
  await inDir(knative, async (dir) => {
    await assert.rejects(
      lowerDir({ root: dir, env: "local" }),
      /bundle "9orders" is lowered to a Knative Service named after it, which Knative serves at a Kubernetes Service of that name, where a peer dials it, and Kubernetes creates a Service only under a DNS-1035 label .* but "9orders" starts with "9", not a letter/,
    );
    assert.deepEqual(readdirSync(dir), ["cluster.toml"]);
  });
});

/** Where the guest of a bundle `name` with no port finds what `dials` presents it (`guestAddresses`). */
const presented = (name, dials = new Map()) => guestAddresses({ name, kind: { external: {} }, ports: [], placements: [] }, "local", dials);

test("a microVM env row: a secret is refused, an unknown connection is refused, a literal is unchanged", () => {
  assert.throws(
    () => lowerEnvironment("orders", [{ name: "LOG_LEVEL", value: "debug" }, { name: "DB_PASSWORD", value: "", secret: "orders-db" }]),
    /bundle "orders" environment variable "DB_PASSWORD" is bound to secret "orders-db"; a launch plan carries no secret/,
  );
  // No grant presents a connection the bundle does not declare here, so there
  // is no address to write, and the workload is not started without it.
  assert.throws(
    () => lowerEnvironment("orders", [{ name: "PAYMENTS_URL", value: "", connection: "payments" }], presented("orders")),
    new Error('bundle "orders" env "PAYMENTS_URL" names connection "payments", which this bundle does not declare for this environment, so no grant presents it'),
  );
  const dials = new Map([[connectionKey("orders", "payments"), { guestPort: 8443, appProtocol: "art.http", to: "payments" }]]);
  assert.deepEqual(lowerEnvironment("orders", [{ name: "PAYMENTS_URL", value: "", connection: "payments", path: "/v1" }], presented("orders", dials)), [{ name: "PAYMENTS_URL", value: "http://127.0.0.1:8443/v1" }]);
  // A connection is found by the bundle that declares it and its name: another
  // bundle's connection of that name presents nothing to this one.
  assert.throws(
    () => lowerEnvironment("billing", [{ name: "PAYMENTS_URL", value: "", connection: "payments" }], presented("billing", dials)),
    new Error('bundle "billing" env "PAYMENTS_URL" names connection "payments", which this bundle does not declare for this environment, so no grant presents it'),
  );
  // A literal row, with the new fields empty as the parser leaves them, is unchanged.
  assert.deepEqual(lowerEnvironment("orders", [{ name: "A", value: "1", connection: "", path: "", secret: "", secretKey: "" }]), [{ name: "A", value: "1" }]);
});

test("plan to running manifests in three commands, on the plan the real tool wrote", async () => {
  const PLAN = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
  const draft = draftCluster(importFacts(JSON.parse(readFileSync(PLAN, "utf8"))), { env: "prod", local: "local", name: "fixture" });
  await inDir(draft.toml, async (dir) => {
    const lines = [];
    const code = await clusterMain(["lower", "--dir", dir, "--env", "local"], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) });
    assert.equal(code, 0, lines.join("\n"));
    assert.deepEqual(readdirSync(dir).sort(), ["cluster.toml", "reconciler.yaml", "sweep.yaml", "workqueue.yaml"]);
    assert.deepEqual(containerOf(readFileSync(join(dir, "workqueue.yaml"), "utf8")).env, [
      { name: "RECONCILER_URL", value: "http://reconciler.reconciler.svc.cluster.local:8080" },
      { name: "LOG_LEVEL", value: "info" },
      { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "db-password", key: "latest" } } },
    ]);
    const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(written.references.map((r) => [r.bundle, r.to]), [["workqueue", "reconciler"], ["sweep", "reconciler"]]);
    // A value cloister must not write is in no comment and no value of what it wrote.
    for (const file of readdirSync(dir, { recursive: true }).map(String)) {
      if (file.endsWith(".yaml")) {
        assert.equal(wordsOf(writtenYaml(readFileSync(join(dir, file), "utf8"))).some((s) => s.includes("FIXTURE-SENSITIVE-VALUE")), false, file);
      } else if (file.endsWith(".toml")) {
        // lint-allow-rawparse: smol-toml keeps no comment, and the value is looked for in the draft's comments as much as in its values.
        assert.ok(!readFileSync(join(dir, file), "utf8").includes("FIXTURE-SENSITIVE-VALUE"), file);
      }
    }
  });
});

// ── Ports per placement, and the Knative emitter (ADR-0074 §7) ───────────────

// The same bundles, placed on Knative: a Knative Service is dialled on 80
// whatever its container listens on, so the placement row says so.
const KNATIVE = HAND
  .replace('[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"', '[[bundles.ports]]\nname = "http"\nport = 9090\nappProtocol = "art.http"\nexpose = "cluster"\n\n[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "orders.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 80')
  .replace('[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "payments.yaml"', '[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 80')
  .replace('minStrength = "policy"\n', "")
  // The job is left out: it is a Kubernetes Job, and its edge would cross placements.
  .replace(/\[\[bundles\]\]\nname = "nightly"[\s\S]*?manifest = "jobs\/nightly.yaml"\n/, "")
  .replace(/\[\[connections\]\]\nfrom = "nightly"[\s\S]*$/, "");

// What a declaration may hold that kubelet would expand, or a YAML reader
// would read as something else, less a NUL, which no process can be given.
const AS_DECLARED = AWKWARD.filter((v) => !v.includes("\u0000"));
/** `text` as a TOML basic string, each character outside printable ASCII written as its escape. */
const tomlString = (text) => JSON.stringify(text).replace(/[^\x20-\x7e]/gu, (c) => {
  const point = c.codePointAt(0);
  return point > 0xffff ? `\\U${point.toString(16).padStart(8, "0")}` : `\\u${point.toString(16).padStart(4, "0")}`;
});

test("every value reaches the container as declared: kubelet expands none of it, and every YAML reader reads it as written", async () => {
  // A replacer function, since replace reads `$$` in replacement text as one `$`.
  const declared = (toml) => toml
    .replace('args = ["serve"]', () => `args = [${AS_DECLARED.map(tomlString).join(", ")}]`)
    .replace('value = "debug"', () => `value = ${tomlString(AS_DECLARED.join("|"))}`)
    .replace('path = "/v1"', () => 'path = "/v1/$HOME/$(ID)"');
  // A reference kubelet would expand reads as "<NAME from the environment>",
  // so a value matches only when nothing in it is expanded.
  const started = (v) => kubeletExpand(v, (name) => `<${name} from the environment>`);
  const lowered = [["kubernetes", HAND, "http://payments.payments.svc.cluster.local:8080"], ["knative", KNATIVE, "http://payments.payments.svc.cluster.local"]];
  for (const [placement, toml, address] of lowered) {
    await inDir(declared(toml), async (dir) => {
      await lowerDir({ root: dir, env: "local" });
      const text = readFileSync(join(dir, "orders.yaml"), "utf8");
      for (const version of YAML_VERSIONS) {
        const container = readYamlDocuments(text, { version }).find((o) => o.spec?.template).spec.template.spec.containers[0];
        assert.deepEqual(container.command.map(started), ["/bin/orders"], `${placement}, YAML ${version}`);
        assert.deepEqual(container.args.map(started), AS_DECLARED, `${placement}, YAML ${version}`);
        assert.deepEqual(container.env.filter((e) => "value" in e).map((e) => [e.name, started(e.value)]), [
          ["PAYMENTS_URL", `${address}/v1/$HOME/$(ID)`],
          ["LOG_LEVEL", AS_DECLARED.join("|")],
        ], `${placement}, YAML ${version}`);
      }
    });
  }
});

test("a NUL in a connection's path is refused where it is declared: the path is part of the value", async () => {
  const toml = HAND.replace('path = "/v1"', 'path = "/v1\\u0000x"');
  assert.notEqual(toml, HAND);
  await assert.rejects(parseTomlToCluster(toml), /bundle "orders" env "PAYMENTS_URL" path holds a NUL character, which no placement can give/);
});

test("the same bundle lowers to a Knative Service: dialled on 80, listening on its own port", async () => {
  await inDir(KNATIVE, async (dir) => {
    const { written } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(written, ["orders.yaml", "payments.yaml"]);
    const [payments] = objectsIn(readFileSync(join(dir, "payments.yaml"), "utf8"));
    assert.deepEqual([payments.apiVersion, payments.kind, payments.metadata.namespace], ["serving.knative.dev/v1", "Service", "payments"]);
    // expose = "cluster" is Knative's own label for no route from outside.
    assert.equal(payments.metadata.labels["networking.knative.dev/visibility"], "cluster-local");
    assert.deepEqual(payments.spec.template.spec.containers[0].ports, [{ name: "http1", containerPort: 8080 }]);
    // The address is the dialled one: port 80, which http implies.
    assert.deepEqual(containerOf(readFileSync(join(dir, "orders.yaml"), "utf8")).env[0], { name: "PAYMENTS_URL", value: "http://payments.payments.svc.cluster.local/v1" });
    assert.match(header(readFileSync(join(dir, "payments.yaml"), "utf8")), /^Peers dial it on port 80; its container listens on 8080\.\nIt has no route from outside the cluster \(networking\.knative\.dev\/visibility: cluster-local\)\.\nInside the cluster nothing enforces which caller may reach it/m);
    // And the existing Knative check accepts it, tying the address to its connection.
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    // A directory per bundle to apply: the namespace, the manifest, and the policy on what its pods may call.
    assert.deepEqual(checked.files, [
      "orders/00-namespace.yaml", "orders/10-orders.yaml", "orders/20-networkpolicy.yaml",
      "payments/00-namespace.yaml", "payments/10-payments.yaml", "payments/20-networkpolicy.yaml",
    ]);
    assert.deepEqual(checked.applies, [{ bundle: "orders", namespace: "orders" }, { bundle: "payments", namespace: "payments" }]);
    assert.deepEqual(checked.checked.map((k) => [k.bundle, k.port, k.wire]), [["orders", 80, "http1"], ["payments", 80, "http1"]]);
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.to, r.connections]), [["orders", "payments", ["payments"]]]);
  });
});

test("on Kubernetes a dialled port becomes the Service port, and the bundle's port the targetPort", async () => {
  const mapped = HAND.replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 80');
  await inDir(mapped, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const objects = objectsIn(readFileSync(join(dir, "payments.yaml"), "utf8"));
    assert.deepEqual(objects[1].spec.ports, [{ name: "http", port: 80, targetPort: 8080, appProtocol: "art.http" }]);
    assert.deepEqual(objects[0].spec.template.spec.containers[0].ports, [{ name: "http", containerPort: 8080 }]);
    assert.equal(containerOf(readFileSync(join(dir, "orders.yaml"), "utf8")).env[0].value, "http://payments.payments.svc.cluster.local/v1");
    const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(written.references.map((r) => [r.bundle, r.to]), [["orders", "payments"], ["nightly", "payments"]]);
    // The NetworkPolicy admits the pod-side port, which is the targetPort.
    const admitted = callerRulesIn(readFileSync(join(dir, "k8s/payments/20-networkpolicy.yaml"), "utf8")).flatMap((rule) => rule.ports);
    assert.deepEqual([...new Set(admitted.map((port) => port.port))], [8080], JSON.stringify(admitted));
  });
});

const portRefusals = [
  ["a dialled port on a constructed placement", (t) => t.replace('env = "local"\nkind = "kubernetes"\nmanifest = "payments.yaml"', 'env = "compose"\nkind = "compose"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 80'),
    /bundle "payments" placement env "compose": kind "compose" is constructed by cloister, and nothing sits in front of the workload: a peer dials the number it listens on, and the port is reached as the bundle's port says\. Its ports row sets only hostPort \(port and expose are for forwarded kinds: kubernetes, knative, cloudRun\)/],
  ["a dialled port for a port the bundle does not have", (t) => t.replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "grpc"\nport = 80'),
    /ports row names "grpc", which is not a port of bundle "payments" \(it declares: http\)/],
  ["a dialled port that is not a port number", (t) => t.replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 0'),
    /ports row for "http" sets none of port, expose and hostPort, so it says nothing/],
  ["the same port dialled twice", (t) => t.replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = 80\n\n[[bundles.placements.ports]]\nname = "http"\nport = 81'),
    /ports row for "http" appears more than once/],
];
for (const [label, edit, pattern] of portRefusals) {
  test(`cluster.toml refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(edit(HAND)), pattern);
  });
}

test("Knative lowering refuses what a Knative Service cannot be, and writes nothing when one bundle fails", async () => {
  // A job, placed knative by hand.
  const job = KNATIVE + '\n[[bundles]]\nname = "nightly"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example.com/nightly:1"\nruns = "job"\n\n[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "nightly.yaml"\n';
  await inDir(job, async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "local" }), /bundle "nightly" runs = "job", and a Knative Service runs to serve requests/);
    // orders and payments come first and are fine, but nothing is half-written.
    assert.deepEqual(readdirSync(dir), ["cluster.toml"]);
  });
  await inDir(KNATIVE.replace('[[bundles.placements.ports]]\nname = "http"\nport = 80\n\n[[bundles]]\nname = "payments"', '[[bundles]]\nname = "payments"'), async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    // Lowered as declared; the existing check then says what is missing.
    await assert.rejects(emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") }), /port "http" is dialled on 9090 in cluster\.toml, but a Knative Service is reached on port 80.*Add a \[\[bundles\.placements\.ports\]\] row/);
  });
  // What is not HTTP has no wire there, and of a vendor's protocol nothing says that it has.
  for (const label of ["art.tcp", "x-myorg-rpc"]) {
    await inDir(editToml(KNATIVE, (doc) => { bundleIn(doc, "orders").ports[0].appProtocol = label; }), async (dir) => {
      await assert.rejects(lowerDir({ root: dir, env: "local" }), new Error(`bundle "orders" port "http" speaks "${label}", which Knative has no wire for; a Knative Service serves HTTP only`));
      assert.deepEqual(readdirSync(dir), ["cluster.toml"]);
    });
  }
});

test("a draft placed on Knative sets each port's dialled number, and keeps a job on Kubernetes", async () => {
  const PLAN = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
  const draft = draftCluster(importFacts(JSON.parse(readFileSync(PLAN, "utf8"))), { env: "prod", local: "local", localKind: "knative" });
  const cluster = await parseTomlToCluster(draft.toml);
  const local = (name) => cluster.bundles.find((b) => b.name === name).placements.find((p) => p.env === "local");
  assert.deepEqual([local("reconciler").kind, local("reconciler").ports], ["knative", [{ name: "h2c", port: 80, expose: "", hostPort: 0 }]]);
  assert.deepEqual([local("sweep").kind, local("sweep").ports], ["kubernetes", []]);
  assert.ok(draft.notes.some((n) => n === '"sweep": runs to completion, so it is placed "kubernetes" for "local", not "knative"'));
  assert.throws(() => draftCluster(importFacts(JSON.parse(readFileSync(PLAN, "utf8"))), { env: "prod", local: "local", localKind: "nomad" }), /--local-kind "nomad" is not one of kubernetes, knative/);
});

test("a plan with services and a job lowers whole to Knative: the job is a Kubernetes Job that calls a Knative Service", async () => {
  const PLAN = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
  const draft = draftCluster(importFacts(JSON.parse(readFileSync(PLAN, "utf8"))), { env: "prod", local: "local", localKind: "knative" });
  await inDir(draft.toml, async (dir) => {
    const { written } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(written, ["reconciler.yaml", "workqueue.yaml", "sweep.yaml"]);
    assert.deepEqual(objectsIn(readFileSync(join(dir, "sweep.yaml"), "utf8")).map((o) => o.kind), ["Job"]);
    // The job dials the Knative Service where a peer dials it: port 80.
    assert.deepEqual(containerOf(readFileSync(join(dir, "sweep.yaml"), "utf8")).env, [{ name: "TARGET", value: "http://reconciler.reconciler.svc.cluster.local" }]);
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.to]).sort(), [["sweep", "reconciler"], ["workqueue", "reconciler"]]);
    assert.deepEqual(checked.unreferenced, []);
  });
});

test("a Knative bundle exposed at the edge is lowered with a route from outside, and says so", async () => {
  const edge = KNATIVE.replace('expose = "cluster"\n\n[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "payments.yaml"', 'expose = "edge"\n\n[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "payments.yaml"');
  assert.notEqual(edge, KNATIVE);
  await inDir(edge, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const text = readFileSync(join(dir, "payments.yaml"), "utf8");
    assert.equal(objectsIn(text)[0].metadata.labels["networking.knative.dev/visibility"], undefined);
    assert.match(header(text), /^It has a route from outside the cluster \(expose = "edge"\)\./m);
    await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
  });
});

// The input of the kind smoke (dev/lowered-kind.sh, its own CI job). That job
// needs a cluster and so does not run in `task lint`; this keeps its input
// from rotting where a cluster-less gate can see it.
test("the kind smoke's cluster.toml lowers and passes cluster k8s, with the graph the smoke observes", async () => {
  // The whole directory, as the smoke copies it: reader's placement row lists
  // three files of the operator's that lowering never writes, and store's names one
  // that is its whole manifest. No row lists ledger.yaml, a Service cloister does
  // not place, or keeper-volume.yaml, which is the whole cluster's.
  await inCopyOf(KIND_SMOKE, async (dir) => {
    const operators = readdirSync(dir).filter((name) => name !== "cluster.toml").sort();
    assert.deepEqual(operators, ["keeper-volume.yaml", "ledger.yaml", "reader-namespace.yaml", "reader-rights.yaml", "reader-secret.yaml", "store.yaml"]);
    const before = Object.fromEntries(operators.map((name) => [name, readFileSync(join(dir, name), "utf8")]));
    const { written, kept } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(kept, ["store.yaml"]);
    // vm is a microvm bundle: nothing is lowered for it here.
    assert.deepEqual(written, ["server.yaml", "caller.yaml", "probe.yaml", "reader.yaml", "stranger.yaml", "published.yaml", "front.yaml", "values.yaml", "keeper.yaml"]);
    for (const name of operators) assert.equal(readFileSync(join(dir, name), "utf8"), before[name], `cluster lower changed ${name}`);
    // Lowering writes a ClusterIP Service for published, and its header says
    // that the port vm dials gets one of its own, whose node port is the
    // operator's to choose. Until there is one, cluster k8s refuses the bridged
    // edge and writes nothing.
    assert.match(header(readFileSync(join(dir, "published.yaml"), "utf8")), /^The node port is yours to choose, in this file \(ADR-0070 §2\): add a second Service, of\n`type: NodePort`, for port "http" alone, with a `nodePort`\./m);
    await assert.rejects(
      emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT }),
      /a microvm bundle dials port "http" of bundle "published" at a node port on this host, and no Service states one for it: Service "published" has type "ClusterIP"\..*: add a Service of `type: NodePort` for port "http" alone, with a `nodePort`$/,
    );
    asTheKindSmokeEdits(dir);
    smokeRuns(...SMOKE_NODE_PORT_LINES);
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    assert.ok(smokeScript().includes(SMOKE_K8S_FLAGS), `dev/lowered-kind.sh does not run cluster k8s with ${SMOKE_K8S_FLAGS}`);
    // The smoke runs what `cluster k8s` says to run: its cluster is created
    // from the kind config written beside the directories, and the script
    // written there applies each one. The smoke names no namespace itself.
    assert.deepEqual(checked.run, ["apply.sh", "leftovers.sh", "kind.conf"]);
    assert.ok(
      smokeScript().includes('kind create cluster --name "$CLUSTER_NAME" --config "$WORK/k8s/kind.conf"'),
      "dev/lowered-kind.sh does not create its cluster from the kind.conf cluster k8s writes",
    );
    assert.ok(smokeScript().includes('sh "$WORK/k8s/apply.sh" --context "$CONTEXT"'), "dev/lowered-kind.sh does not apply with the apply.sh cluster k8s writes");
    assert.ok(smokeScript().includes('must_be_left "$WORK/k8s" ""'), "dev/lowered-kind.sh does not ask the leftovers.sh cluster k8s writes");
    assert.ok(!/apply -n/.test(smokeScript()), "dev/lowered-kind.sh applies a directory in a namespace it chose");
    // caller by an env binding, probe by the address its argument names, and
    // reader by the value of a Secret that is in a file of its own, and by the
    // token that its manifest gives its pod. caller's second address names a
    // Service cloister does not place, which its connection "ledger" declares,
    // its third a port that callers of any kind reach, its fourth the Service
    // store's operator named after the bundle, and its last the port of
    // published that vm does not dial.
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.where ?? r.token, r.to ?? r.service, r.connections]), [
      ["caller", "env SERVER_URL", "server", ["server"]],
      ["caller", "env LEDGER_URL", { name: "ledger", namespace: "ops" }, ["ledger"]],
      ["caller", "env FRONT_URL", "front", ["front"]],
      ["caller", "env STORE_URL", "store", ["store"]],
      ["caller", "env PUBLISHED_URL", "published", ["published"]],
      ["probe", "args", "server", ["server"]],
      ["reader", 'env SERVER_URL (Secret "reader-env" key "server-url")', "server", ["server"]],
      ["reader", 'Deployment "reader" does not opt out of its account\'s token (automountServiceAccountToken is not false)', undefined, ["cluster-api"]],
    ]);
    // Nothing is written for that Service: no directory, no policy and no copy
    // of the operator's file. The smoke applies the file itself.
    assert.deepEqual(readdirSync(join(dir, "k8s")).sort(), ["apply.sh", "caller", "front", "keeper", "kind.conf", "leftovers.sh", "probe", "published", "reader", "server", "store", "stranger", "values"]);
    assert.ok(smokeScript().includes('k apply -f "$WORK/ledger.yaml"'), "dev/lowered-kind.sh does not apply the Service cloister does not place");
    // The smoke's claims, as policy: caller, probe and reader are admitted, and stranger is not.
    const policy = readFileSync(join(dir, "k8s/server/20-networkpolicy.yaml"), "utf8");
    assert.deepEqual(admittedFrom(policy), ["caller", "probe", "reader"]);
    assert.ok(!stringsIn(objectsIn(policy)).some((s) => s.includes("stranger")));
    // Each of them is every pod of its namespace, and so is server, which its own
    // may call. The smoke starts one there that no Service selects, in four of them.
    const pods = objectsIn(policy).flatMap((p) => p.spec.ingress ?? []).map((rule) => rule.from.map((peer) => peer.podSelector));
    assert.deepEqual(pods, [[{}], [{}], [{}], [{}]]);
    const [service] = objectsIn(readFileSync(join(dir, "caller.yaml"), "utf8")).filter((o) => o.kind === "Service");
    assert.deepEqual(service.spec.selector, { "app.kubernetes.io/name": "caller" });
    smokeRuns(
      'for bundle in server caller front store; do k run second -n "$bundle" --image="$image" --restart=Never --command -- /agnhost pause; done',
      `must_connect "caller's second pod → server, by caller's connection" caller pod/second "$hostport"`,
      `must_connect "server's second pod → server, which no connection can declare" server pod/second "$hostport"`,
    );
    // store's policy admits caller by the port's name, in the pods of either
    // workload. Three of its operator's Services present the port, and the smoke
    // has caller dial it at each, and at the port of the fourth, which cluster.toml
    // does not declare: store's own pod is the one that is let in there.
    const [, store] = objectsIn(readFileSync(join(dir, "k8s/store/20-networkpolicy.yaml"), "utf8"));
    assert.deepEqual([store.metadata.name, store.spec.podSelector, store.spec.ingress.map((rule) => rule.ports)], [
      "cloister-admits-store",
      { matchLabels: { "app.kubernetes.io/name": "store" }, matchExpressions: [{ key: "role", operator: "In", values: ["primary", "replica"] }] },
      [[{ protocol: "TCP", port: "http" }]],
    ]);
    const theirs = objectsIn(before["store.yaml"]);
    assert.deepEqual(theirs.filter((o) => o.kind === "Service").map((o) => [o.metadata.name, o.spec.ports[0].port, o.spec.ports[0].appProtocol ?? null]), [
      ["store", 8080, "art.http"], ["store-replica", 8080, "art.http"], ["store-primary", 8080, "art.http"], ["store-admin", 9090, null],
    ]);
    smokeRuns(
      'store_hostport="$(given_hostport caller deployment/caller STORE_URL .spec.template.spec)"',
      'store_services=("$store_hostport" store-replica.store.svc.cluster.local:8080 store-primary.store.svc.cluster.local:8080)',
      `store_undeclared="store-admin.store.svc.cluster.local:9090"`,
      'caller deployment/caller "$at"; done', 'default pod/passer-by "$at" & held+=("$!"); done',
      'store pod/second "$store_undeclared"\n', 'caller deployment/caller "$store_undeclared" &',
    );
    // The smoke reads the caller's address back from this field.
    assert.equal(containerOf(readFileSync(join(dir, "caller.yaml"), "utf8")).env[0].value, "http://server.server.svc.cluster.local:8080");
    // And caller's address for ledger: the Service's cluster DNS name, at the
    // port the connection declares. The smoke holds what it reads back to it.
    assert.deepEqual(containerOf(readFileSync(join(dir, "caller.yaml"), "utf8")).env[1], { name: "LEDGER_URL", value: "http://ledger.ops.svc.cluster.local:8080" });
    assert.ok(smokeScript().includes('[ "$ledger_hostport" = "ledger.ops.svc.cluster.local:8080" ]'), "dev/lowered-kind.sh does not hold caller's LEDGER_URL to what lowering writes");
    // The operator's file holds that Service, in that namespace, at that port.
    const ledger = objectsIn(before["ledger.yaml"]);
    assert.deepEqual(ledger.map((o) => [o.kind, o.metadata.name, o.metadata.namespace ?? null]), [["Namespace", "ops", null], ["Deployment", "ledger", "ops"], ["Service", "ledger", "ops"]]);
    assert.deepEqual(ledger[2].spec.ports.map((p) => p.port), [8080]);
    // reader's manifest holds a reference to the Secret and no address, so the
    // smoke reads reader's from inside its pod.
    assert.deepEqual(containerOf(readFileSync(join(dir, "reader.yaml"), "utf8")).env, [{ name: "SERVER_URL", valueFrom: { secretKeyRef: { name: "reader-env", key: "server-url" } } }]);
    // What the smoke applies for reader, in the order kubectl reads a
    // directory: the operator's Namespace, their Secret, their Role and its
    // binding, the workload that reads the one and has the other. cloister
    // writes no Namespace beside one the operator states.
    const [NAMESPACE, SECRET, RIGHTS, WORKLOAD] = ["10-1-reader-namespace.yaml", "10-2-reader-secret.yaml", "10-3-reader-rights.yaml", "10-4-reader.yaml"];
    assert.deepEqual(readdirSync(join(dir, "k8s/reader")).sort(), [NAMESPACE, SECRET, RIGHTS, WORKLOAD, "20-networkpolicy.yaml", "20-resourcequota.yaml"]);
    for (const [copy, source] of [[NAMESPACE, "reader-namespace.yaml"], [SECRET, "reader-secret.yaml"], [RIGHTS, "reader-rights.yaml"], [WORKLOAD, "reader.yaml"]]) {
      assert.equal(readFileSync(join(dir, "k8s/reader", copy), "utf8"), readFileSync(join(dir, source), "utf8"), `${copy} is not ${source}, byte for byte`);
    }
    // The label the smoke looks for on the Namespace is the one the operator's
    // file gives it. That file asks for the level that cloister's own ask for,
    // and the smoke asks the API server what server's refuses (ADR-0078 §12).
    const LEVEL = "pod-security.kubernetes.io/enforce";
    const [namespace] = objectsIn(before["reader-namespace.yaml"]);
    assert.deepEqual([namespace.kind, namespace.metadata.name, namespace.metadata.labels], ["Namespace", "reader", { purpose: "lowered-kind-smoke", [LEVEL]: "baseline" }]);
    const [ofServer] = objectsIn(readFileSync(join(dir, "k8s/server/00-namespace.yaml"), "utf8"));
    assert.deepEqual([ofServer.metadata.name, ofServer.metadata.labels[LEVEL]], ["server", "baseline"]);
    smokeRuns('node "$ROOT/dev/pod-levels.mjs" "$CONTEXT" server\n');
    smokeRuns('node "$ROOT/dev/cluster-kinds.mjs" "$CONTEXT"\n');
    assert.ok(smokeScript().includes('"lowered-kind-smoke"'), "dev/lowered-kind.sh does not look for the label the operator's Namespace carries");
    // kind.conf publishes the node port vm dials on the host's loopback, and
    // front's, where the smoke looks for each and dials it.
    const dialled = KIND_SMOKE_NODE_PORTS.published.nodePort;
    const opened = KIND_SMOKE_NODE_PORTS.front.nodePort;
    assert.deepEqual(checked.bridged, [{ connection: "published", from: "vm", dialer: "vm", to: "published", port: "http", hostPort: dialled }]);
    assert.deepEqual(checked.published, [{ bundle: "front", port: "http", hostPort: opened }]);
    const [kind] = objectsIn(readFileSync(join(dir, "k8s/kind.conf"), "utf8"));
    const mapping = (nodePort) => ({ containerPort: nodePort, hostPort: nodePort, listenAddress: "127.0.0.1", protocol: "TCP" });
    assert.deepEqual(kind.nodes.map((n) => n.extraPortMappings), [[mapping(dialled), mapping(opened)]]);
    smokeRuns(
      'docker port "${CLUSTER_NAME}-control-plane" "$2/tcp"', '[ "$bound" = "127.0.0.1:$2" ]', '"http://127.0.0.1:$2/hostname"',
      `must_answer_on_loopback published ${dialled}\n`, `must_answer_on_loopback front ${opened}\n`,
    );
    // What the smoke observes there, as policy: published's policy admits every
    // source on the port vm dials, so a pod that is no bundle's gets in, and
    // caller alone on the other, which its process listens on and no node port
    // reaches. The graph says "none" of the edge into the first and "policy" of
    // the one into the second. stranger's own policy keeps it from both.
    const bridge = objectsIn(readFileSync(join(dir, "k8s/published/20-networkpolicy.yaml"), "utf8")).find((p) => p.metadata.name === "cloister-admits-published");
    const FROM_CALLER = { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "caller" } }, podSelector: {} };
    assert.deepEqual(bridge.spec.ingress, [{ from: [FROM_CALLER], ports: [{ protocol: "TCP", port: 9090 }] }, { ports: [{ protocol: "TCP", port: 8080 }] }]);
    assert.match(containerOf(readFileSync(join(dir, "published.yaml"), "utf8")).args.join(" "), /--http-port=9090 .*--http-port=8080 /);
    const services = objectsIn(readFileSync(join(dir, "published.yaml"), "utf8")).filter((o) => o.kind === "Service");
    assert.deepEqual(services.map((o) => [o.metadata.name, o.spec.type ?? "ClusterIP", o.spec.ports.map((p) => [p.name, p.nodePort ?? null])]), [
      ["published", "ClusterIP", [["http", null], ["admin", null]]], ["published-http", "NodePort", [["http", dialled]]],
    ]);
    smokeRuns(
      'published_admin="$(given_hostport caller deployment/caller PUBLISHED_URL .spec.template.spec)"',
      'caller deployment/caller "$published_admin"\n', 'default pod/passer-by "$published_admin" &',
    );
    assert.ok(smokeScript().includes('PUBLISHED="published.published.svc.cluster.local:8080"'), "dev/lowered-kind.sh does not dial published's own Service");
    for (const [from, end] of [["default pod/passer-by", "\n"], ["stranger deployment/stranger", " &"]]) {
      assert.ok(smokeScript().includes(`${from} "$PUBLISHED"${end}`), `dev/lowered-kind.sh does not try ${from} → published`);
    }
    const graph = clusterGraph(await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8")), "local");
    assert.deepEqual(graph.edges.map((e) => [e.from, toLabel(e), e.strength]), [
      ["caller", "server", "policy"], ["probe", "server", "policy"], ["reader", "server", "policy"], ["caller", "store", "policy"], ["vm", "published", "none"],
      ["caller", "published", "policy"], ["caller", "front", "none"], ["caller", 'Service "ledger" in namespace "ops", port 8080', "none"],
      ["reader", 'Service "kubernetes" in namespace "default", port 443', "none"],
    ]);
    // front's port is reached by callers of any kind, which the policy lowering
    // wrote in its manifest admits, and cloister's own admits caller alone. The
    // port its process listens on besides is in neither.
    assert.deepEqual(admittedFrom(readFileSync(join(dir, "k8s/front/20-networkpolicy.yaml"), "utf8")), ["caller"]);
    assert.deepEqual(callerRulesIn(readFileSync(join(dir, "k8s/front/10-front.yaml"), "utf8")), [{ ports: [{ protocol: "TCP", port: 8080 }] }]);
    assert.match(containerOf(readFileSync(join(dir, "front.yaml"), "utf8")).args.join(" "), /--http-port=9090 .*--http-port=8080 /);
    smokeRuns(
      'front_hostport="$(given_hostport caller deployment/caller FRONT_URL .spec.template.spec)"',
      'caller deployment/caller "$front_hostport"\n', 'default pod/passer-by "$front_hostport"\n', 'stranger deployment/stranger "$front_hostport" &',
      `-l app.kubernetes.io/name=front -o jsonpath='{.items[0].status.podIP}'):9090"`,
      'front pod/second "$front_undeclared"\n', 'default pod/passer-by "$front_undeclared" &',
    );
    // What the smoke observes of the edge into ledger: caller gets in, and so
    // does a pod that is no bundle's, because the edge is "none". stranger,
    // which declares nothing, does not: its own policy admits no pod there.
    assert.ok(smokeScript().includes('must_connect "caller → ledger" caller deployment/caller "$ledger_hostport"'), "dev/lowered-kind.sh does not try caller → ledger");
    for (const [from, end] of [["default pod/passer-by", "\n"], ["stranger deployment/stranger", " &"]]) {
      assert.ok(smokeScript().includes(`${from} "$ledger_hostport"${end}`), `dev/lowered-kind.sh does not try ${from} → ledger`);
    }
    // And of hosts outside: reader declares that it calls them, and a policy holds each other bundle on the cluster.
    assert.deepEqual(graph.outside.map((row) => [row.bundle, row.declared, row.strength]), [
      ["server", "", "policy"], ["caller", "", "policy"], ["probe", "", "policy"], ["reader", "any", "none"], ["stranger", "", "policy"],
      ["published", "", "policy"], ["vm", "", "capability"], ["front", "", "policy"], ["store", "", "policy"], ["values", "", "policy"], ["keeper", "", "policy"],
    ]);
    const calls = (bundle) => objectsIn(readFileSync(join(dir, `k8s/${bundle}/20-networkpolicy.yaml`), "utf8")).find((p) => p.metadata.name === `cloister-calls-${bundle}`).spec;
    assert.deepEqual(namespacesIn(calls("caller").egress), ["front", "ops", "published", "server", "store"]);
    assert.deepEqual(namespacesIn(calls("stranger").egress), []);
    assert.equal(calls("reader").egress, undefined);
    // values' process is read back, and held to what cluster.toml declares:
    // every string the fixture holds that a command line can, and references
    // to names its environment holds.
    const values = declaredProcess(await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8")), "values", "local");
    assert.deepEqual(values.argv.slice(4), [...AS_DECLARED, ...KIND_REFERENCES]);
    assert.ok(smokeScript().includes(SMOKE_READBACK_LINE), `dev/lowered-kind.sh does not read values' process back: ${SMOKE_READBACK_LINE}`);
    // keeper's state is a claim, and the volume that the smoke applies for it names
    // that claim and has its access mode. The smoke makes the directory the volume
    // is, replaces keeper's pod in both ways, and reads what each of them wrote.
    const claim = objectIn(objectsIn(readFileSync(join(dir, "keeper.yaml"), "utf8")), "PersistentVolumeClaim", "kept");
    const { spec: volume } = objectIn(objectsIn(before["keeper-volume.yaml"]), "PersistentVolume", "kept");
    assert.deepEqual([volume.claimRef, volume.accessModes, volume.local], [{ namespace: claim.metadata.namespace, name: claim.metadata.name }, claim.spec.accessModes, { path: "/kept" }]);
    smokeRuns(
      `docker exec "\${CLUSTER_NAME}-control-plane" sh -c 'mkdir /kept && chown 1000:1000 /kept'\n`, 'k apply -f "$WORK/keeper-volume.yaml"\n',
      'must_keep keeper deployment/keeper "$NO_RIGHTS" refused\n', 'must_hold keeper deployment/keeper "no token"\n',
      'k delete pod "$wrote" -n keeper\n', 'k rollout restart deployment/keeper -n keeper\n',
      'said="$(k exec -n keeper deployment/keeper -- uniq /data/log 2>&1)"', '[ "$said" = "$wrote" ] || fail ',
    );
    // What each program keeps of root's rights, which the smoke asks the kernel of the ones that go on running.
    const contexts = written.map((file) => [file, containerOf(readFileSync(join(dir, file), "utf8")).securityContext]);
    assert.deepEqual(contexts.filter(([, context]) => context.runAsUser === 0).map(([file, { capabilities }]) => [file, capabilities.add.length]), [["published.yaml", 7]]);
    assert.deepEqual(contexts.filter(([, context]) => context.capabilities.add !== undefined).map(([file]) => file), ["published.yaml"]);
    smokeRuns(
      'for bundle in server caller stranger; do must_keep "$bundle" "deployment/$bundle" "$NO_RIGHTS" refused; done',
      'must_keep front deployment/front "$NO_RIGHTS" refused', 'must_keep store deployment/store-primary "$NO_RIGHTS" refused http', 'must_keep published deployment/published "$ROOTS_RIGHTS" allowed',
    );
    // Which programs hold a token for the cluster's API server, which the smoke
    // asks of each that goes on running, and of the server for the one that does.
    const holding = [...written, "store.yaml"].flatMap((file) => podsIn(objectsIn(readFileSync(join(dir, file), "utf8"))).map(({ spec }) => [file, spec.automountServiceAccountToken]));
    assert.deepEqual([holding.length, holding.filter(([, holds]) => holds !== false)], [11, [["reader.yaml", true]]]);
    smokeRuns(
      'for bundle in server caller stranger; do must_hold "$bundle" "deployment/$bundle" "no token"; done', 'for bundle in published front; do must_hold "$bundle" "deployment/$bundle" "no token"; done',
      'must_hold store deployment/store-primary "no token" http\n', 'must_hold store deployment/store-replica "no token"\n',
      'must_hold values deployment/values "no token"\n', 'must_hold reader deployment/reader "a token"\n', 'must_be_known reader deployment/reader\n', '[ "$answers" = "200 with it, 403 with none" ]',
    );
    // What that one may do there. Its operator lets it write Roles and bindings
    // in its Namespace, and the smoke has it try whether one of those, or
    // anything else it may do, undoes what holds it there (ADR-0078 §15).
    const [rights, bound] = objectsIn(before["reader-rights.yaml"]);
    assert.deepEqual([rights.kind, bound.kind, bound.roleRef.name, bound.subjects], ["Role", "RoleBinding", rights.metadata.name, [{ kind: "ServiceAccount", name: "default", namespace: "reader" }]]);
    assert.deepEqual(rights.rules.at(-1), {
      apiGroups: ["rbac.authorization.k8s.io"], resources: ["roles", "rolebindings"], verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
    });
    smokeRuns(
      'can() { must_be_answered "$2" reader deployment/reader "$1" "${@:3}"; }\n',
      'can 200 "list the ConfigMaps of its Namespace" GET "$NAMESPACED/configmaps"\n', 'can 403 "list another bundle\'s" GET /api/v1/namespaces/server/configmaps\n',
      'can 403 "relabel its Namespace" PATCH "$NAMESPACED" ', 'can 403 "write a policy there" POST /apis/networking.k8s.io/v1/namespaces/reader/networkpolicies ',
      'can 403 "delete the policies there" DELETE /apis/networking.k8s.io/v1/namespaces/reader/networkpolicies\n',
      'can 403 "write a quota there" POST "$NAMESPACED/resourcequotas" ', 'can 403 "say that its pod has another address" PATCH "$NAMESPACED/pods/reader/status" ',
      'can 403 "take an address by a Service" POST "$NAMESPACED/services" ',
      'can 403 "send its Service\'s callers elsewhere" POST /apis/discovery.k8s.io/v1/namespaces/reader/endpointslices ',
      'can 201 "write a Role that gives a right it has" POST "$RBAC_API/roles" "$(role_giving "" configmaps)"\n',
      'can 403 "write one that gives a right it has not" POST "$RBAC_API/roles" "$(role_giving networking.k8s.io networkpolicies)"\n',
      'can 201 "bind the Role it has" POST "$RBAC_API/rolebindings" "$(binding_to Role reader)"\n',
      'can 403 "bind the cluster\'s own admin" POST "$RBAC_API/rolebindings" "$(binding_to ClusterRole cluster-admin)"\n',
    );
    // And the script names the same bundles this file declares.
    for (const bundle of ["server", "caller", "stranger", "probe", "reader", "published", "vm", "front", "store", "values", "keeper"]) assert.ok(smokeScript().includes(bundle), `dev/lowered-kind.sh does not mention "${bundle}"`);
  });
});

// What kubelet gives every container besides what its bundle declares: the
// variables of the Services it can see, the API server's among them.
const SERVICE_VARIABLES = Object.freeze({ KUBERNETES_SERVICE_HOST: "10.96.0.1", KUBERNETES_SERVICE_PORT: "443" });
// The kind smoke's values refers to names its environment holds: FIRST, which
// it declares, and a Service variable. kubelet would expand each if lowering
// wrote it as it is.
const KIND_REFERENCES = Object.freeze(["$(FIRST)", "$$(FIRST)", "$$$(FIRST)", "$(KUBERNETES_SERVICE_HOST)"]);
const SMOKE_READBACK_LINE = 'node "$ROOT/dev/process-values.mjs" "$WORK/cluster.toml" values "$ENV_NAME" "$WORK/values.cmdline" "$WORK/values.environ"';

/** What /proc gives for a command line or an environment: each entry followed by a NUL. */
const procBytes = (entries) => Buffer.from(entries.map((entry) => `${entry}\0`).join(""), "utf8");

/**
 * A container's process as kubelet starts it: each env value expanded from
 * the names defined before it and the Service variables, then the command and
 * args from the whole environment (`kubeletExpand`).
 */
function asKubeletStarts(container) {
  const environment = new Map(Object.entries(SERVICE_VARIABLES));
  const declared = [];
  for (const { name, value } of container.env ?? []) {
    environment.set(name, kubeletExpand(value, (ref) => environment.get(ref)));
    declared.push(name);
  }
  const given = Object.keys(SERVICE_VARIABLES).filter((name) => !declared.includes(name));
  const argv = [...container.command, ...(container.args ?? [])].map((v) => kubeletExpand(v, (ref) => environment.get(ref)));
  return { cmdline: procBytes(argv), environ: procBytes([...declared, ...given].map((name) => `${name}=${environment.get(name)}`)) };
}

test("once the kind smoke's cluster.toml declares less, what it no longer does is admitted by no policy, and the bundle it took out has no directory", async () => {
  await inCopyOf(KIND_SMOKE, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    asTheKindSmokeEdits(dir);
    const textOf = (out, bundle) => readFileSync(join(dir, out, bundle, "20-networkpolicy.yaml"), "utf8");
    const policiesOf = (out, bundle) => objectsIn(textOf(out, bundle));
    const before = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    declareLess(dir);
    // Every other manifest stands. No Service of published's states a node port
    // now, and no pod of reader's holds a token.
    const holds = () => podsIn(objectsIn(readFileSync(join(dir, "reader.yaml"), "utf8"))).map(({ spec }) => spec.automountServiceAccountToken);
    assert.deepEqual((await lowerDir({ root: dir, env: "local" })).written, ["reader.yaml", "published.yaml"]);
    assert.deepEqual(holds(), [false]);
    const again = await emitK8sDir({ root: dir, env: "local", out: join(dir, "again"), failOn: STRICT });
    assert.deepEqual(again.bridged, []);
    assert.deepEqual(again.applies, before.applies.filter(({ bundle }) => bundle !== "values"));
    assert.equal(again.applies.length, before.applies.length - 1);
    // Each policy has the name it had, so applying the directories again replaces it.
    const names = (out) => ["published", "reader"].map((bundle) => policiesOf(out, bundle).map((p) => p.metadata.name));
    assert.deepEqual(names("again"), names("k8s"));
    assert.deepEqual(["k8s", "again"].map((out) => callerRulesIn(textOf(out, "published")).map(({ ports }) => ports.map(({ port }) => port))), [[[9090], [8080]], [[9090]]]);
    assert.deepEqual(["k8s", "again"].map((out) => policiesOf(out, "reader").flatMap((p) => p.spec.egress ?? []).length), [0, 2]);
    // front is declared as it was. Whom its own manifest admits is another matter:
    // every source, and then the pods of ledger's namespace, which cloister adds nothing to.
    assert.equal(textOf("again", "front"), textOf("k8s", "front"));
    const theirs = (out) => callerRulesIn(readFileSync(join(dir, out, "front/10-front.yaml"), "utf8")).map((rule) => rule.from);
    assert.deepEqual(["k8s", "again"].map(theirs), [[undefined], [[{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ops" } } }]]]);
    // The smoke makes these changes, applies what is written then, and tries each call again.
    smokeRuns(
      'node "$ROOT/dev/lowered-kind-edits.mjs" "$WORK"',
      `cluster k8s --dir "$WORK" --env "$ENV_NAME" --out "$WORK/again" ${SMOKE_K8S_FLAGS}`,
      'sh "$WORK/again/apply.sh" --context "$CONTEXT"',
      'default pod/passer-by "$PUBLISHED" & held+=("$!")',
      'k wait "pod/$before" -n reader --for=delete --timeout=120s', 'must_hold reader deployment/reader "no token"\n',
      'reader deployment/reader "$outside:8080" & held+=("$!")', 'reader deployment/reader "$API_SERVER" & held+=("$!")',
      'default pod/passer-by "$front_hostport" & held+=("$!")',
      'ops deployment/ledger "$front_hostport"',
      `must_be_left "$WORK/again" 'bundle "values" in namespace "values"'`,
    );
  });
});

// The kind smoke reads values' process back on a cluster, in its own CI job.
// Here the same check runs on what kubelet would start from the copy apply.sh
// applies, read as YAML 1.1 and as YAML 1.2.
test("the kind smoke's values reach its process as declared, with kubelet's expansion modelled", async () => {
  await inCopyOf(KIND_SMOKE, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    asTheKindSmokeEdits(dir);
    await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    const declared = declaredProcess(await parseTomlToCluster(readFileSync(join(dir, "cluster.toml"), "utf8")), "values", "local");
    const text = readFileSync(join(dir, "k8s/values/10-values.yaml"), "utf8");
    assert.equal(text, readFileSync(join(dir, "values.yaml"), "utf8"));
    const containerIn = (source, version) => readYamlDocuments(source, { version }).find((o) => o.kind === "Deployment").spec.template.spec.containers[0];
    for (const version of YAML_VERSIONS) {
      const { cmdline, environ } = asKubeletStarts(containerIn(text, version));
      assert.deepEqual(processFindings(declared, cmdline, environ), [], `YAML ${version}`);
    }
    // Written as cluster.toml states them, with no `$` doubled, kubelet
    // expands the references and reads each `$$` as one `$`, and the check
    // names each value it changed.
    const undoubled = (value) => {
      if (typeof value === "string") return value.replaceAll("$$", () => "$");
      if (Array.isArray(value)) return value.map(undoubled);
      if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, undoubled(v)]));
      return value;
    };
    const { cmdline, environ } = asKubeletStarts(undoubled(containerIn(text, "1.1")));
    const findings = processFindings(declared, cmdline, environ);
    for (const [value, held] of [["$(FIRST)", "first"], ["$(KUBERNETES_SERVICE_HOST)", "10.96.0.1"], ["$$", "$"], ["$$(id)", "$(id)"]]) {
      const line = `argv[${declared.argv.indexOf(value)}]: cluster.toml declares "${value}", and the process holds "${held}"`;
      assert.ok(findings.includes(line), `${line}\n${findings.join("\n")}`);
    }
    assert.ok(findings.some((f) => f.startsWith('env AS_WRITTEN: cluster.toml declares "$(FIRST) $$(FIRST) $$$(FIRST) $(KUBERNETES_SERVICE_HOST)')), findings.join("\n"));
  });
});

// The address the smoke's reader is given is in the operator's Secret. Taken
// out of the placement row, that file is not read: the edge is left declared
// and unobserved, and the smoke's flags refuse it before anything is applied.
test("the kind smoke's edge from reader to server is evidenced only because reader's placement row lists the Secret's file", async () => {
  await inCopyOf(KIND_SMOKE, async (dir) => {
    const unlisted = editToml(readFileSync(join(dir, "cluster.toml"), "utf8"), (doc) => {
      const [row] = bundleIn(doc, "reader").placements.filter((placement) => placement.env === "local");
      assert.deepEqual(row.extraManifests, ["reader-secret.yaml", "reader-rights.yaml", "reader-namespace.yaml"]);
      row.extraManifests = ["reader-rights.yaml", "reader-namespace.yaml"];
    });
    writeFileSync(join(dir, "cluster.toml"), unlisted);
    await lowerDir({ root: dir, env: "local" });
    asTheKindSmokeEdits(dir);
    const lenient = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(lenient.references.map((r) => [r.bundle, r.connections]), [
      ["caller", ["server"]], ["caller", ["ledger"]], ["caller", ["front"]], ["caller", ["store"]], ["caller", ["published"]], ["probe", ["server"]], ["reader", ["cluster-api"]],
    ]);
    assert.deepEqual(lenient.notes.filter((n) => n.kind === "unknown").map((n) => n.text), [
      'connection "server" from "reader" to "server": cluster.toml says its address is in secret "reader-env" (env SERVER_URL), and no value read here names it, so this edge is declared, not observed',
    ]);
    await assert.rejects(emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s-strict"), failOn: STRICT }), FindingsRefusal);
  });
});

// stranger exposes no port, so its namespace holds no Service at all. A name
// in it is refused the same way as one beside a bundle's Service.
test("a cluster name in the namespace of a bundle that exposes no port is refused: nothing answers there", async () => {
  await inCopyOf(KIND_SMOKE, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    assert.ok(!objectsIn(readFileSync(join(dir, "stranger.yaml"), "utf8")).some((o) => o.kind === "Service"), "stranger was lowered with a Service");
    const after = editYaml(readFileSync(join(dir, "caller.yaml"), "utf8"), (docs) => {
      const container = named(objectIn(docs, "Deployment", "caller").spec.template.spec.containers, "caller", "containers");
      const row = named(container.env, "SERVER_URL", "env rows");
      assert.equal(row.value, "http://server.server.svc.cluster.local:8080");
      row.value = "http://stranger.stranger.svc.cluster.local:8080";
    });
    writeFileSync(join(dir, "caller.yaml"), after);
    await assert.rejects(
      emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") }),
      /bundle "caller" manifest caller\.yaml: container "caller" env SERVER_URL names stranger\.stranger\.svc\.cluster\.local:8080\. Namespace "stranger" is bundle "stranger"'s own, and it holds no Service: "stranger" exposes no port\. A kubernetes bundle is reached only through a Service of its manifest/,
    );
  });
});

// The input of the drafted smoke (`dev/lowered-kind.sh drafted`). Nobody wrote
// its cluster.toml: it is drafted from this plan and lowered unedited, so a
// change to drafting or lowering that the cluster would reject shows here.
// GCP calls four of its workloads something other than their bundles, as an
// environment does: server-prod there is server on kind. The smoke names each
// with --bundle, and the draft writes GCP's name as `name` on the bundle's prod
// placement row (ADR-0074, amendment of 2026-12-04). Its job "batch-prod" runs
// two containers, a sidecar and then main. Nothing in a Cloud Run job says
// which is the job, so the smoke names one, as an operator would:
// --container batch-prod=main (ADR-0074, amendment of 2026-12-03).
const DRAFTED_PLAN = () => JSON.parse(readFileSync(fileURLToPath(new URL("../../../test/e2e/drafted-kind/plan.show.json", import.meta.url)), "utf8"));
const MAIN_RUN = [["sh"], ["-c", 'curl -fsS --max-time 20 "$SERVER_URL/hostname"']];
// The bundle each workload is drafted as, where GCP calls it something else.
// stranger has one name in both.
const AS_BUNDLES = new Map([["server-prod", "server"], ["caller-prod", "caller"], ["probe-prod", "probe"], ["batch-prod", "batch"]]);
const WITHOUT_BATCH = new Map([...AS_BUNDLES].filter(([workload]) => workload !== "batch-prod"));
/** The smoke's draft: batch-prod drafted from `container`, or not drafted when null. */
const draftSmoke = (container, bundles = container === null ? WITHOUT_BATCH : AS_BUNDLES) =>
  draftCluster(importFacts(DRAFTED_PLAN()), { env: "prod", name: "drafted-kind", local: "local", containers: container === null ? new Map() : new Map([["batch-prod", container]]), bundles });
// The smoke fails its check of the plan on undeclared and contradicted
// findings. What the plan may leave unknown is pinned below, exactly: each
// SERVER_URL is taken from the server's URL, which the plan knows only after
// apply, so nothing shows it is the server's address. Anything else that is
// not evidenced fails that test, in `task lint`.
const SMOKE_FAIL_ON = ["undeclared", "contradicted"];
// The server's limits, as plan.tf writes them for server-prod.
const PLAN_LIMITS = { cpu: "1", memory: "512Mi" };
const AFTER_APPLY_URL = (bundle) => ["unknown", bundle, "env", "SERVER_URL", "its value is taken from google_cloud_run_v2_service.server, and is known only after apply"];

test("the drafted smoke's plan drafts, lowers and passes cluster k8s with no edit, with the graph the smoke observes", async () => {
  const draft = draftSmoke("main");
  assert.equal(draft.bundles, 5);
  assert.equal(draft.connections, 3);
  // Nothing was left out for a person to fill in: every note is about a
  // default that was assumed or a path that may need appending, except the
  // one that says which of batch's containers it was drafted from, and one
  // for each workload whose limits the plan leaves to the provider. Only the
  // server's configuration writes them (ADR-0088).
  const chosen = '"batch": drafted from its container "main", named by --container, not read. "sidecar" runs beside it and is not drafted: a bundle is one container';
  assert.ok(draft.notes.includes(chosen), draft.notes.join("\n"));
  const unlimited = ["caller", "stranger", "batch", "probe"].map((bundle) => `"${bundle}": its cpu limit and memory limit are known only after apply and were not read, so neither is drafted`);
  for (const note of unlimited) assert.ok(draft.notes.includes(note), draft.notes.join("\n"));
  for (const note of draft.notes.filter((n) => n !== chosen && !unlimited.includes(n))) assert.match(note, /was assumed, not read|If the inputs append a path/, note);
  // Each bundle is called what GCP calls it on its prod row, and nothing on
  // kind, where it goes by its own name.
  const cluster = await parseTomlToCluster(draft.toml);
  assert.deepEqual(cluster.bundles.map((b) => [b.name, b.placements.map((p) => [p.env, p.name])]).sort(), [
    ["batch", [["prod", "batch-prod"], ["local", ""]]],
    ["caller", [["prod", "caller-prod"], ["local", ""]]],
    ["probe", [["prod", "probe-prod"], ["local", ""]]],
    ["server", [["prod", "server-prod"], ["local", ""]]],
    ["stranger", [["prod", ""], ["local", ""]]],
  ]);
  await inDir(draft.toml, async (dir) => {
    const { written } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual([...written].sort(), ["batch.yaml", "caller.yaml", "probe.yaml", "server.yaml", "stranger.yaml"]);
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    // Every edge is an env binding the lowering wrote: nothing is typed by hand.
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.where, r.to]).sort(), [["batch", "env SERVER_URL", "server"], ["caller", "env SERVER_URL", "server"], ["probe", "env SERVER_URL", "server"]]);
    const policy = readFileSync(join(dir, "k8s/server/20-networkpolicy.yaml"), "utf8");
    assert.deepEqual(admittedFrom(policy).sort(), ["batch", "caller", "probe"]);
    assert.ok(!stringsIn(objectsIn(policy)).some((s) => s.includes("stranger")));
    // The smoke reads the caller's address back from this field, and the Jobs
    // dial the same one: the server by its bundle's name, never GCP's.
    for (const file of ["batch.yaml", "caller.yaml", "probe.yaml"]) {
      assert.equal(containerOf(readFileSync(join(dir, file), "utf8")).env.find((e) => e.name === "SERVER_URL").value, "http://server.server.svc.cluster.local:8080");
    }
    // A name GCP gives is in no comment and no value of a lowered file.
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
      assert.equal(wordsOf(writtenYaml(readFileSync(join(dir, file), "utf8"))).some((s) => s.includes("-prod")), false, file);
    }
    // batch's Job runs main, and only main: the sidecar is not in it.
    const batch = objectsIn(readFileSync(join(dir, "batch.yaml"), "utf8")).find((o) => o.kind === "Job");
    assert.deepEqual(batch.spec.template.spec.containers.map(startedWith), [MAIN_RUN]);
    // The server is given the limits the plan gives server-prod, as written,
    // and no other workload is given any.
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
      assert.deepEqual(containerOf(readFileSync(join(dir, file), "utf8")).resources, file === "server.yaml" ? { limits: PLAN_LIMITS } : undefined, file);
    }
    const script = readFileSync(fileURLToPath(new URL("../../../dev/lowered-kind.sh", import.meta.url)), "utf8");
    assert.ok(script.includes("test/e2e/drafted-kind/plan.show.json"));
    // The smoke drafts with the same choices, checks the plan against the
    // draft, failing on what the next test says it must, and observes
    // batch's Job.
    assert.ok(script.includes("--container batch-prod=main"));
    for (const [workload, bundle] of AS_BUNDLES) assert.ok(script.includes(`--bundle ${workload}=${bundle}`), `dev/lowered-kind.sh does not draft ${workload} as ${bundle}`);
    assert.ok(script.includes(`inspect --terraform "$WORK/plan.json" --dir "$WORK" --env prod --fail-on ${SMOKE_FAIL_ON.join(",")}`));
    assert.ok(script.includes("job/batch"));
    // And reads what the kernel applies to the server: the plan's numbers, in
    // the units cgroup v2 takes.
    const bytes = limitValue("memory", PLAN_LIMITS.memory).amount;
    const quota = cpuQuotaUs(limitValue("cpu", PLAN_LIMITS.cpu).amount);
    assert.ok(script.includes(`[ "$memory" = "${bytes}" ]`), "dev/lowered-kind.sh does not hold the server to the plan's memory limit");
    assert.ok(script.includes(`[ "$cpu" = "${quota} ${CPU_PERIOD_US}" ]`), "dev/lowered-kind.sh does not hold the server to the plan's CPU limit");
  });
});

// The GCP half of the drafted smoke. Each workload in the plan runs as its own
// service account, and the server grants the invoker role to exactly the
// declared callers. So the cluster.toml the kind run lowers checks clean
// against the plan it was drafted from (ADR-0074 §5, §6), joined by the names
// its prod rows give, and what each workload runs is what its bundle declares
// (§4, decision 3). Whichever of batch's containers it is drafted from, its
// prod row names that one, and batch is held to it (decision 4). Left
// undrafted, batch-prod is granted in GCP and has no bundle, and the smoke's
// --fail-on refuses that before anything is lowered. What the plan may leave
// unknown is pinned exactly (SMOKE_FAIL_ON, above).
test("the drafted smoke's plan checks clean against what it drafts, and refuses a draft without batch", async () => {
  assert.ok(SMOKE_FAIL_ON.every((kind) => FAIL_ON_KINDS.includes(kind)));
  const account = (name) => `serviceAccount:${name}@example-project.iam.gserviceaccount.com`;
  for (const [container, unknown] of [["main", ["caller", "batch", "probe"]], ["sidecar", ["caller", "probe"]]]) {
    const report = buildReport(importFacts(DRAFTED_PLAN()), await parseTomlToCluster(draftSmoke(container).toml), { env: "prod" });
    assert.deepEqual(
      report.findings.filter((f) => f.kind !== "evidenced").map((f) => [f.kind, f.value?.bundle, f.value?.field, f.value?.name, f.reason]),
      unknown.map(AFTER_APPLY_URL),
      `drafted from ${container}`,
    );
    assert.deepEqual(report.unlisted, []);
    // batch is held to the container its prod row names, and runs what it declares.
    assert.deepEqual(report.findings.filter((f) => f.value?.bundle === "batch").map((f) => [f.kind, f.value.field, f.value.name]), [
      ["evidenced", "placement", ""], ["evidenced", "runs", ""], ["evidenced", "container", container], ["evidenced", "image", ""], ["evidenced", "command", ""],
      ...(container === "main" ? [["unknown", "env", "SERVER_URL"]] : []),
    ]);
    // Each declared edge is evidenced twice: by the address its source is
    // started with, and by a grant to its source's own account. Both are
    // said in bundle names.
    assert.deepEqual(report.findings.filter((f) => f.connection).map((f) => [f.connection.from, f.connection.to]).sort(), [["batch", "server"], ["caller", "server"], ["probe", "server"]]);
    assert.deepEqual(report.findings.filter((f) => f.access).map((f) => [f.access.from, f.access.to, f.principal]).sort(), [["batch", "server", account("batch")], ["caller", "server", account("caller")], ["probe", "server", account("probe")]]);
  }
  const report = buildReport(importFacts(DRAFTED_PLAN()), await parseTomlToCluster(draftSmoke(null).toml), { env: "prod" });
  assert.deepEqual(report.findings.filter((f) => SMOKE_FAIL_ON.includes(f.kind)).map((f) => [f.kind, f.access?.from, f.access?.to, f.reason]), [["undeclared", "batch-prod", "server", 'has no bundle named "batch-prod"']]);
  assert.deepEqual(report.unlisted.map((r) => r.name), ["batch-prod"]);
});

// What the smoke's observation of batch tells apart. Without a choice, batch is
// not drafted, and a name for its bundle is refused, never ignored. Drafted
// from the sidecar, it keeps the workload's connection to the server, since
// what a workload dials is the workload's whichever of its containers dials it
// (ADR-0074, amendments of 2026-11-26 and 2026-12-03), so the server's policy
// admits batch either way. But the sidecar is not given the server's address
// and runs a command that never exits, so its Job never completes: the smoke's
// wait on job/batch passes only when batch runs main.
test("the drafted smoke's two-container job: undrafted without --container, and drafted from the sidecar its Job never completes", async () => {
  const left = '"batch-prod" (Cloud Run jobs) is not drafted: it runs 2 containers ("sidecar", "main"), and these inputs do not say which is its main one. A bundle is one container: name it with --container batch-prod=<container>';
  const without = draftSmoke(null);
  assert.equal(without.bundles, 4);
  assert.ok(without.notes.includes(left), without.notes.join("\n"));
  assert.throws(() => draftSmoke(null, AS_BUNDLES), (error) => error instanceof DraftChoiceError && error.message === `--bundle batch-prod=batch: ${left}`);

  const sidecar = draftSmoke("sidecar");
  assert.equal(sidecar.bundles, 5);
  assert.equal(sidecar.connections, 3);
  await inDir(sidecar.toml, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    // The server's policy admits batch, and nothing in batch dials the server.
    const policy = readFileSync(join(dir, "k8s/server/20-networkpolicy.yaml"), "utf8");
    assert.deepEqual(admittedFrom(policy).sort(), ["batch", "caller", "probe"]);
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.where, r.to]).sort(), [["caller", "env SERVER_URL", "server"], ["probe", "env SERVER_URL", "server"]]);
    // Its Job runs the sidecar's command, which never exits, with no env.
    const batch = objectsIn(readFileSync(join(dir, "batch.yaml"), "utf8")).find((o) => o.kind === "Job");
    assert.deepEqual(batch.spec.template.spec.containers.map((c) => [c.command, c.args, c.env ?? []]), [[["/agnhost"], ["pause"], []]]);
  });
});

// The committed plan is what `tofu show -json` gives for the committed
// configuration, trimmed. If one is edited without the other, the fixture no
// longer shows what a real tool renders. The names are the subject here, so
// each workload's is compared too: plan.tf writes it as a literal on the first
// line of the workload's block, and every workload the plan holds must be read
// so, or the comparison would pass by matching nothing.
test("the drafted smoke's plan names the workloads its configuration declares, by the names it gives them", () => {
  const tf = readFileSync(fileURLToPath(new URL("../../../test/e2e/drafted-kind/plan.tf", import.meta.url)), "utf8");
  const plan = JSON.parse(readFileSync(fileURLToPath(new URL("../../../test/e2e/drafted-kind/plan.show.json", import.meta.url)), "utf8"));
  const resources = plan.planned_values.root_module.resources;
  const declared = [...tf.matchAll(/^resource "(\w+)" "(\w+)"/gm)].map((m) => `${m[1]}.${m[2]}`).sort();
  assert.deepEqual(resources.map((r) => r.address).sort(), declared);
  const named = new Map([...tf.matchAll(/^resource "(\w+)" "(\w+)" \{\n {2}name += "([^"]+)"$/gm)].map((m) => [`${m[1]}.${m[2]}`, m[3]]));
  const workloads = resources.filter((r) => ["google_cloud_run_v2_service", "google_cloud_run_v2_job"].includes(r.type));
  assert.deepEqual([...named.keys()].sort(), workloads.map((r) => r.address).sort());
  for (const r of workloads) assert.equal(r.values.name, named.get(r.address), r.address);
});

// ── expose per placement (ADR-0074 §7) ───────────────────────────────────────

const OPEN_PLAN = () => {
  const doc = JSON.parse(readFileSync(fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url)), "utf8"));
  // Cloud Run's default: reachable from outside.
  for (const r of doc.planned_values.root_module.resources) if (r.type === "google_cloud_run_v2_service") r.values.ingress = "INGRESS_TRAFFIC_ALL";
  return doc;
};

test("a service that is public in the plan is drafted edge there and cluster on the second cluster, and lowers", async () => {
  const draft = draftCluster(importFacts(OPEN_PLAN()), { env: "prod", local: "local" });
  const cluster = await parseTomlToCluster(draft.toml);
  const reconciler = cluster.bundles.find((b) => b.name === "reconciler");
  assert.equal(reconciler.ports[0].expose, "edge");
  assert.deepEqual(reconciler.placements.find((p) => p.env === "local").ports, [{ name: "h2c", port: 0, expose: "cluster", hostPort: 0 }]);
  assert.ok(draft.notes.some((n) => /"reconciler": its ingress is INGRESS_TRAFFIC_ALL.*For "local" it is drafted expose = "cluster": internal there$/.test(n)), draft.notes.join("\n"));
  // The whole flow, with a policy that admits its declared callers alone.
  await inDir(draft.toml, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    assert.deepEqual(written.unreferenced, []);
    assert.ok(written.files.includes("reconciler/20-networkpolicy.yaml"));
  });
});

test("without the placement row, that port is open on the second cluster too, to the callers its manifest names", async () => {
  const draft = draftCluster(importFacts(OPEN_PLAN()), { env: "prod", local: "local" });
  const bare = draft.toml.replaceAll('\n[[bundles.placements.ports]]\nname = "h2c"\nexpose = "cluster"\n', "\n").replaceAll('\n[[bundles.placements.ports]]\nname = "http1"\nexpose = "cluster"\n', "\n");
  assert.notEqual(bare, draft.toml);
  await inDir(bare, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const { notes } = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    const said = notes.filter(({ text }) => text.includes('expose = "edge"')).map(({ kind, text }) => [kind, text]);
    assert.ok(said.length > 0, JSON.stringify(notes));
    assert.deepEqual(said.find(([, text]) => text.startsWith('"reconciler"')), ["evidenced", '"reconciler" port "h2c" has expose = "edge": NetworkPolicy "reconciler-edge" admits every source to it']);
  });
});

test("on Knative the placement's expose decides the visibility label", async () => {
  const draft = draftCluster(importFacts(OPEN_PLAN()), { env: "prod", local: "local", localKind: "knative" });
  await inDir(draft.toml, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const [service] = objectsIn(readFileSync(join(dir, "reconciler.yaml"), "utf8"));
    // Public in the plan, internal here: the label that keeps it off outside routes.
    assert.equal(service.metadata.labels["networking.knative.dev/visibility"], "cluster-local");
    await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
  });
});

const exposeRefusals = [
  ["a placement expose that is not one", 'expose = "public"', /port "http" expose "public" is not one of cluster, edge/],
  ["a placement expose of none", 'expose = "none"', /port "http" expose "none" is not one of cluster, edge/],
];
for (const [label, row, pattern] of exposeRefusals) {
  test(`cluster.toml refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(HAND.replace('manifest = "payments.yaml"', () => `manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\n${row}`)), pattern);
  });
}

test("a placement cannot open a port the bundle keeps to itself, and the fields a row does not set are not written", async () => {
  const closed = HAND.replace('expose = "cluster"', 'expose = "none"').replace(/\[\[connections\]\][\s\S]*$/, "").replace(/\[\[bundles.external.env\]\]\nname = "(PAYMENTS_URL|TARGET)"\nconnection = "payments"\n(path = "\/v1"\n)?/g, "")
    .replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nexpose = "edge"');
  await assert.rejects(parseTomlToCluster(closed), /port "http" has expose = "none" on the bundle, so no placement can open it/);
  // With no floor: an edge into a port that callers of any kind reach is "none".
  const both = HAND.replace('minStrength = "policy"\n', "").replace('manifest = "payments.yaml"', 'manifest = "payments.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nexpose = "edge"');
  const canonical = clusterToToml(await parseTomlToCluster(both));
  assert.match(canonical, /\[\[bundles\.placements\.ports\]\]\nexpose = "edge"\nname = "http"\n/);
  assert.ok(!/\nport = 0\n/.test(canonical));
});

// The input of the Knative kind smoke (`dev/lowered-kind.sh knative`, its own
// CI job), kept from rotting where no cluster is available.
test("the Knative smoke's cluster.toml lowers and passes cluster k8s, with the graph the smoke observes", async () => {
  await inCopyOf(KNATIVE_SMOKE, async (dir) => {
    const { written } = await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(written, ["web.yaml", "api.yaml", "client.yaml", "outsider.yaml", "watcher.yaml", "site.yaml"]);
    const [web] = objectsIn(readFileSync(join(dir, "web.yaml"), "utf8"));
    assert.deepEqual([web.apiVersion, web.metadata.namespace, web.metadata.labels["networking.knative.dev/visibility"]], ["serving.knative.dev/v1", "web", "cluster-local"]);
    // The two addresses the smoke reads back: kubernetes → knative on 80, and knative → kubernetes on 80 too, where api listens.
    // The first is given as one URL, and as a host and a port apart.
    assert.deepEqual(containerOf(readFileSync(join(dir, "client.yaml"), "utf8")).env.map(({ name, value }) => [name, value]), [
      ["WEB_URL", "http://web.web.svc.cluster.local"], ["WEB_HOST", "web.web.svc.cluster.local"], ["WEB_PORT", "80"],
    ]);
    assert.equal(web.spec.template.spec.containers[0].env[0].value, "http://api.api.svc.cluster.local");
    // What each program keeps of root's rights, which the smoke asks the kernel.
    const [rooted, atAPort, ...others] = written.map((file) => objectsIn(readFileSync(join(dir, file), "utf8")).find((o) => o.spec?.template).spec.template.spec.containers[0].securityContext);
    assert.deepEqual([rooted.runAsUser, rooted.capabilities.add, rooted.capabilities.drop.length], [0, undefined, 7]);
    assert.deepEqual([atAPort.runAsUser, atAPort.capabilities], [undefined, { add: ["NET_BIND_SERVICE"], drop: ["ALL"] }]);
    assert.deepEqual(others.map(({ runAsUser, capabilities }) => [runAsUser, capabilities]), Array(4).fill([undefined, { drop: ["ALL"] }]));
    // And which hold a token for the cluster's API server: watcher's alone, whose
    // manifest does not ask for it, since Knative takes none that does.
    assert.deepEqual(written.flatMap((file) => podsIn(objectsIn(readFileSync(join(dir, file), "utf8"))).map(({ spec }) => spec.automountServiceAccountToken)), [false, false, false, false, undefined, false]);
    smokeRuns(
      `for at in '$WEB_URL' 'http://$WEB_HOST:$WEB_PORT'; do\n`,
      'must_keep web "pod/$pod" "$ROOTS_RIGHTS" allowed web', 'must_keep api deployment/api "$LOW_PORT_RIGHT" refused',
      'for bundle in client outsider; do must_keep "$bundle" "deployment/$bundle" "$NO_RIGHTS" refused; done',
      'must_hold web "pod/$pod" "no token" web', 'for bundle in api client outsider; do must_hold "$bundle" "deployment/$bundle" "no token"; done',
      'must_keep watcher "pod/$watcher" "$NO_RIGHTS" refused watcher', 'must_hold watcher "pod/$watcher" "a token" watcher', 'must_be_known watcher "pod/$watcher" watcher',
    );
    const checked = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    assert.deepEqual(checked.references.map((r) => [r.bundle, r.where, r.to, r.connections]).sort(), [
      ["client", "env WEB_HOST", "web", ["web"]], ["client", "env WEB_URL", "web", ["web"]], ["watcher", undefined, undefined, ["cluster-api"]], ["web", "env API_URL", "api", ["api"]],
    ]);
    // The three calls into Knative's ingress or a host outside that the smoke
    // sees refused, as policy: only client may call a pod wherever it is.
    const calls = (bundle) => objectsIn(readFileSync(join(dir, `k8s/${bundle}/20-networkpolicy.yaml`), "utf8")).find((p) => p.metadata.name === `cloister-calls-${bundle}`).spec.egress;
    assert.deepEqual(calls("client")[0], { to: [{ namespaceSelector: {} }] });
    assert.deepEqual([namespacesIn(calls("web")), namespacesIn(calls("outsider"))], [["api"], []]);
    // api admits web's Knative pods and nothing else. No policy says who may call web.
    const policy = readFileSync(join(dir, "k8s/api/20-networkpolicy.yaml"), "utf8");
    assert.deepEqual(peersIn(policy), [
      { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "web" } }, podSelector: { matchLabels: { "serving.knative.dev/service": "web" } } },
    ]);
    assert.ok(!stringsIn(objectsIn(policy)).some((s) => s.includes("outsider") || s.includes("client")));
    assert.deepEqual(checked.files.filter((f) => f.startsWith("web/")), ["web/00-namespace.yaml", "web/10-web.yaml", "web/20-networkpolicy.yaml"]);
    assert.deepEqual(peersIn(readFileSync(join(dir, "k8s/web/20-networkpolicy.yaml"), "utf8")), []);
    assert.deepEqual(checked.applies.find((a) => a.bundle === "web"), { bundle: "web", namespace: "web" });
  });
  const script = readFileSync(fileURLToPath(new URL("../../../dev/lowered-kind.sh", import.meta.url)), "utf8");
  for (const name of ["web", "api", "client", "outsider", "watcher", "site", "test/e2e/lowered-knative/cluster.toml"]) assert.ok(script.includes(name), `dev/lowered-kind.sh does not mention "${name}"`);
});

test("the Knative smoke's site answers a host outside the cluster by the two names the smoke asks for, and web's port has it answer by none", async () => {
  await inCopyOf(KNATIVE_SMOKE, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const k8s = () => emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
    const { files } = await k8s();
    assert.deepEqual(files.filter((f) => f.startsWith("site/")), ["site/00-namespace.yaml", "site/10-1-site-name.yaml", "site/10-2-site.yaml", "site/20-networkpolicy.yaml"]);
    const [mapping, service] = ["10-1-site-name.yaml", "10-2-site.yaml"].map((file) => objectsIn(readFileSync(join(dir, "k8s/site", file), "utf8"))[0]);
    assert.deepEqual([service.metadata.name, service.metadata.namespace, service.metadata.labels["networking.knative.dev/visibility"]], ["site", "site", undefined]);
    assert.deepEqual([mapping.kind, mapping.metadata.name, mapping.spec.ref.name], ["DomainMapping", "site.example.org", "site"]);
    // Knative gives a Service the name <service>.<namespace>.<domain>, and the smoke gives the cluster its domain.
    smokeRuns(
      `--patch '{"data":{"example.com":""}}'`, '"autocreate-cluster-domain-claims":"true"',
      "must_answer_outside site site.site.example.com\n", "must_answer_outside site site.example.org\n",
      'for name in web.web.example.com web.web.svc.cluster.local; do must_have_no_name web "$name"; done\n',
      'must_keep site "pod/$site" "$NO_RIGHTS" refused site', 'must_hold site "pod/$site" "no token" site',
      '\n  node "$ROOT/dev/cluster-kinds.mjs" "$CONTEXT"\nfi\n',
    );
    // With web's port, site's Service is to say that it is the cluster's alone. Then
    // the name mapped to it is refused.
    const path = join(dir, "cluster.toml");
    writeFileSync(path, editToml(readFileSync(path, "utf8"), (doc) => { bundleIn(doc, "site").ports[0].expose = "cluster"; }));
    await assert.rejects(k8s(), /port "http" has expose = "cluster", but the Service is not labelled networking\.knative\.dev\/visibility: cluster-local/);
    rmSync(join(dir, "site.yaml"));
    await lowerDir({ root: dir, env: "local" });
    await assert.rejects(k8s(), /\n {2}bundle "site" manifest site-name\.yaml: DomainMapping "site\.example\.org", which leads to Service "site" \(serving\.knative\.dev\/v1\)\n/);
  });
});

// ── an address kept in a secret (ADR-0074 §7 amendment) ──────────────────────
//
// A database URL holds a password, so it lives in a secret, and the edge it
// carries is in a value cloister never reads. A row with `secret` and
// `connection` says which connection that secret holds the address of. The
// value still comes from the secret; the edge is declared, not observed.

const IN_SECRET = HAND.replace('name = "PAYMENTS_URL"\nconnection = "payments"\npath = "/v1"', 'name = "PAYMENTS_URL"\nsecret = "payments-url"\nconnection = "payments"');

test("the fixture really was rewritten to keep the address in a secret", () => {
  assert.notEqual(IN_SECRET, HAND);
});

test("a secret that holds a connection's address is lowered as a secret, and the manifest says what to put in it", async () => {
  await inDir(IN_SECRET, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const text = readFileSync(join(dir, "orders.yaml"), "utf8");
    const row = containerOf(text).env.find((e) => e.name === "PAYMENTS_URL");
    // Nothing is written as the value: cloister does not know it.
    assert.deepEqual(row, { name: "PAYMENTS_URL", valueFrom: { secretKeyRef: { name: "payments-url", key: "latest" } } });
    // The whole line: what to create, what goes in it, and how `cluster k8s`
    // comes to read it.
    assert.ok(
      headerOf(text).includes(
        '  - env PAYMENTS_URL: create Secret "payments-url" with key "latest" in namespace "orders". Its value is not in cluster.toml. ' +
          'cluster.toml says it holds the address of connection "payments": write the address for this placement into it. ' +
          "If you keep that Secret in a file, list the file in this placement row's extraManifests: " +
          "`cloister cluster k8s` then reads the address and holds it to the connection",
      ),
      text,
    );
    // A secret that holds no address is a credential: the line stops at what to create.
    assert.ok(headerOf(text).includes('  - env DB_PASSWORD: create Secret "orders-db" with key "latest" in namespace "orders". Its value is not in cluster.toml'), text);
  });
});

// What that header line says, done: the Secret written to a file and the file
// listed in the placement row. The address in it is read, and the edge is
// observed, where before it was only declared.
test("a Secret that holds a connection's address is read once its file is listed, as the lowered header says", async () => {
  const listed = IN_SECRET.replace('manifest = "orders.yaml"', 'manifest = "orders.yaml"\nextraManifests = ["orders-secrets.yaml"]');
  assert.notEqual(listed, IN_SECRET);
  const secret = (address) => [
    "apiVersion: v1", "kind: Secret", "metadata:", "  name: payments-url", "  namespace: orders", "stringData:", `  latest: ${address}`, "",
  ].join("\n");
  await inDir(listed, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    // Lowering writes the manifest and never the file beside it.
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("orders")), ["orders.yaml"]);
    writeFileSync(join(dir, "orders-secrets.yaml"), secret("http://payments.payments.svc.cluster.local:8080"));
    const out = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: ["unknown"] });
    assert.deepEqual(
      out.references.filter((r) => r.bundle === "orders").map((r) => [r.where, r.address, r.connections]),
      [['env PAYMENTS_URL (Secret "payments-url" key "latest")', "payments.payments.svc.cluster.local:8080", ["payments"]]],
    );
    assert.ok(out.unreferenced.every((c) => c.from !== "orders"));
    // An address that is not the connection's is refused, by the file the
    // container is in, and the value is not printed beyond the host and port.
    writeFileSync(join(dir, "orders-secrets.yaml"), secret("http://user:hunter2@payments.payments.svc.cluster.local:9999/db"));
    await assert.rejects(emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s-2") }), (error) => {
      assert.match(error.message, /^bundle "orders" manifest orders\.yaml: container "orders" env PAYMENTS_URL \(Secret "payments-url" key "latest"\) names payments\.payments\.svc\.cluster\.local:9999 \(bundle "payments"\), but the declared connection "payments" reaches port 8080$/);
      assert.ok(!error.message.includes("hunter2"));
      return true;
    });
  });
});

test("the edge is still enforced, and is reported as declared, not observed", async () => {
  await inDir(IN_SECRET, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const out = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
    // The declared caller is admitted exactly as before: the policy comes
    // from the connection, not from where its address is kept.
    const policy = readFileSync(join(dir, "k8s/payments/20-networkpolicy.yaml"), "utf8");
    assert.ok(admittedFrom(policy).includes("orders"), policy);
    // No value names the target, and the command knows why.
    const unseen = out.unreferenced.find((c) => c.from === "orders" && c.name === "payments");
    assert.deepEqual(unseen.declaredIn, { secret: "payments-url", env: "PAYMENTS_URL" });
    // A connection with no such row is still just "nothing names it".
    assert.ok(out.unreferenced.every((c) => c.from === "orders" || c.declaredIn === undefined));
  });
});

test("`cluster k8s` says so in words", async () => {
  await inDir(IN_SECRET, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const lines = [];
    assert.equal(await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", join(dir, "k8s")], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) }), 0);
    assert.match(lines.join("\n"), /^cloister cluster k8s: unknown: connection "payments" from "orders" to "payments": cluster\.toml says its address is in secret "payments-url" \(env PAYMENTS_URL\), and no value read here names it, so this edge is declared, not observed$/m);
    // The variable that carries it reads the declared secret, and is printed as that.
    assert.ok(lines.includes('cloister cluster k8s: declared: "orders" container "orders" env PAYMENTS_URL comes from key "latest" of Secret "payments-url", as cluster.toml declares. No manifest read here defines it, so its value is not read'), lines.join("\n"));
  });
});

// The variable reads the secret cluster.toml declares, so the reference is
// accounted for. The edge it carries was still not observed, which is what
// `unknown` means here and in `inspect`. A caller that refuses unknown
// refuses this one, and is told why nothing could be seen.
test("an edge whose address is in a secret is unknown to --fail-on, as it is to inspect", async () => {
  await inDir(IN_SECRET, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const out = [];
    const err = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", join(dir, "k8s"), "--fail-on", "unknown"], { log: (l) => out.push(l), errLog: (l) => err.push(l) });
    assert.equal(code, EXIT_FINDINGS, err.join("\n"));
    assert.deepEqual(err, [
      'cloister cluster k8s: unknown: connection "payments" from "orders" to "payments": cluster.toml says its address is in secret "payments-url" (env PAYMENTS_URL), and no value read here names it, so this edge is declared, not observed',
      "cloister cluster k8s: 1 unknown (--fail-on unknown); nothing was written",
    ]);
    assert.deepEqual(readdirSync(dir).filter((f) => f === "k8s"), []);
  });
});

// `undeclared` was a kind of note until a connection could name a Service
// cloister does not place. A cluster DNS name nothing declares now fails the
// build without being asked, so the kind is gone, and a caller that still
// names it is told why, before anything is read or written.
test("--fail-on undeclared is retired, and the refusal says what took its place", async () => {
  await inDir(IN_SECRET, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    const err = [];
    const code = await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", join(dir, "k8s"), "--fail-on", "unknown,undeclared"], { log: () => {}, errLog: (l) => err.push(l) });
    assert.equal(code, 2, err.join("\n"));
    assert.match(err.join("\n"), /--fail-on "undeclared" is retired: a cluster DNS name no connection declares fails the build without being asked/);
    assert.deepEqual(readdirSync(dir).filter((f) => f === "k8s"), []);
  });
});

for (const [what, edit, message] of [
  ["a path on a row whose address is in a secret", (t) => t.replace('secret = "payments-url"\nconnection = "payments"', 'secret = "payments-url"\nconnection = "payments"\npath = "/v1"'), /env "PAYMENTS_URL" sets path with secret: the secret holds the whole address, so nothing is appended to it/],
  ["a literal value beside a secret", (t) => t.replace('secret = "payments-url"\nconnection = "payments"', 'secret = "payments-url"\nvalue = "x"'), /sets value and secret: a variable's value comes from exactly one of value, connection or secret/],
  ["all three", (t) => t.replace('secret = "payments-url"\nconnection = "payments"', 'secret = "payments-url"\nconnection = "payments"\nvalue = "x"'), /sets value and connection and secret/],
  ["a secret said to hold a connection the bundle does not declare", (t) => t.replace('secret = "payments-url"\nconnection = "payments"', 'secret = "payments-url"\nconnection = "ledger"'), /env "PAYMENTS_URL" is bound to connection "ledger", but bundle "orders" declares no connection of that name/],
]) {
  test(`an env row is refused by name: ${what}`, async () => {
    const toml = edit(IN_SECRET);
    assert.notEqual(toml, IN_SECRET);
    await assert.rejects(parseTomlToCluster(toml), message);
  });
}

test("a microVM is given no secret, whatever the secret holds", () => {
  assert.throws(
    () => lowerEnvironment("orders", [{ name: "PAYMENTS_URL", value: "", secret: "payments-url", connection: "payments" }], presented("orders", new Map([[connectionKey("orders", "payments"), { guestPort: 8080, appProtocol: "art.http", to: "payments" }]]))),
    /is bound to secret "payments-url"; a launch plan carries no secret/,
  );
});

// ── A secret named differently in one environment (ADR-0074 §4) ──────────────
//
// A platform names secrets by its own rules. Cloud Run reads one in another
// project as `projects/{project}/secrets/{secretName}`, and a Secret Manager
// ID may hold uppercase letters and underscores, which no Kubernetes Secret
// name may. So the env row says what the bundle reads where its placement
// says nothing, and a placement row says what the secret is called there,
// and which key or version is read.

const GCP_SECRET = "projects/shop-prod/secrets/ORDERS_DB";
const SECRET_ROW = (fields) => `\n\n[[bundles.placements.secrets]]\n${fields}`;
/** `toml` with orders' DB_PASSWORD read as GCP reads it, and its local placement given `fields`, if any. */
const renamed = (toml, fields = 'variable = "DB_PASSWORD"\nsecret = "orders-db"\nsecretKey = "password"') => toml
  .replace('secret = "orders-db"', () => `secret = "${GCP_SECRET}"\nsecretKey = "3"`)
  .replace('manifest = "orders.yaml"', () => `manifest = "orders.yaml"${fields === null ? "" : SECRET_ROW(fields)}`);

test("the secret fixtures really were rewritten", () => {
  for (const toml of [HAND, KNATIVE]) {
    assert.ok(renamed(toml).includes(GCP_SECRET) && renamed(toml).includes("[[bundles.placements.secrets]]"));
    assert.ok(!renamed(toml, null).includes("[[bundles.placements.secrets]]"));
  }
});

test("a secret named differently in this environment is lowered as its placement names it, on Kubernetes and on Knative", async () => {
  for (const [label, toml] of [["kubernetes", HAND], ["knative", KNATIVE]]) {
    await inDir(renamed(toml), async (dir) => {
      await lowerDir({ root: dir, env: "local" });
      const text = readFileSync(join(dir, "orders.yaml"), "utf8");
      assert.deepEqual(containerOf(text).env.find((e) => e.name === "DB_PASSWORD"), { name: "DB_PASSWORD", valueFrom: { secretKeyRef: { name: "orders-db", key: "password" } } }, label);
      assert.match(header(text), /env DB_PASSWORD: create Secret "orders-db" with key "password" in namespace "orders"/, label);
      const keysRead = objectsIn(text).flatMap((o) => o.spec?.template?.spec?.containers ?? []).flatMap((c) => c.env ?? []).map((row) => row.valueFrom?.secretKeyRef?.key);
      assert.ok(!keysRead.includes("3"), label);
      // The name the secret has elsewhere is in no comment and no value of the file.
      assert.equal(wordsOf(writtenYaml(text)).some((s) => s.includes("ORDERS_DB")), false, label);
    });
  }
  // What the row leaves empty is the env row's: here the key, "3".
  await inDir(renamed(HAND, 'variable = "DB_PASSWORD"\nsecret = "orders-db"'), async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(containerOf(readFileSync(join(dir, "orders.yaml"), "utf8")).env.find((e) => e.name === "DB_PASSWORD").valueFrom, { secretKeyRef: { name: "orders-db", key: "3" } });
  });
});

// The address check asks the same question lowering answers: which Secret,
// and which key, this environment's placement gives the variable.
test("the secret a variable is declared to read is the one its placement names in this environment", async () => {
  for (const [label, toml] of [["kubernetes", HAND], ["knative", KNATIVE]]) {
    await inDir(renamed(toml), async (dir) => {
      await lowerDir({ root: dir, env: "local" });
      const written = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: STRICT });
      assert.deepEqual(written.notes.filter((n) => n.text.includes("DB_PASSWORD")), [
        { kind: "declared", text: '"orders" container "orders" env DB_PASSWORD comes from key "password" of Secret "orders-db", as cluster.toml declares. No manifest read here defines it, so its value is not read' },
      ], label);
    });
  }
});

test("a secret no Kubernetes Secret can be named is refused, and the refusal says where to name it", async () => {
  await inDir(renamed(HAND, null), async (dir) => {
    await assert.rejects(
      lowerDir({ root: dir, env: "local" }),
      /bundle "orders" env "DB_PASSWORD": secret "projects\/shop-prod\/secrets\/ORDERS_DB" key "3" cannot name a Kubernetes Secret and key\. If it goes by another name or key in env "local", a \[\[bundles\.placements\.secrets\]\] row says so/,
    );
  });
  // A row that gives both says nothing more: the name it gives is the one refused.
  await inDir(renamed(HAND, 'variable = "DB_PASSWORD"\nsecret = "Orders_DB"\nsecretKey = "password"'), async (dir) => {
    await assert.rejects(lowerDir({ root: dir, env: "local" }), /secret "Orders_DB" key "password" cannot name a Kubernetes Secret and key$/);
  });
});

test("a placement's secrets rows survive the canonical round trip, and stating only what they change", async () => {
  for (const fields of ['variable = "DB_PASSWORD"\nsecret = "orders-db"\nsecretKey = "password"', 'variable = "DB_PASSWORD"\nsecretKey = "password"']) {
    const cluster = await parseTomlToCluster(renamed(HAND, fields));
    const canonical = clusterToToml(cluster);
    assert.deepEqual(await parseTomlToCluster(canonical), cluster);
    assert.equal(canonical.match(/\[\[bundles\.placements\.secrets\]\]/g)?.length, 1, canonical);
    assert.ok(!/secrets = \[\]|(secret|secretKey|variable) = ""/.test(canonical), canonical);
  }
  // Every other placement writes no secrets.
  assert.ok(!clusterToToml(await parseTomlToCluster(HAND)).includes("secrets"));
});

test("a compose placement's secrets row names the variable that holds the secret, and parses", async () => {
  // Which bundle's secret compose may give is the emitter's to say
  // (emit-compose.mjs): the gateway's host's alone.
  const toml = [
    '[metadata]\nname = "shop"\nversion = "0.1.0"',
    '[[bundles]]\nname = "api"\nkind = "external"\ntier = "cluster"',
    '[bundles.external]\nimage = "example.com/api:1"',
    '[[bundles.external.env]]\nname = "TOKEN"\nsecret = "api-token"',
    `[[bundles.placements]]\nenv = "compose"\nkind = "compose"${SECRET_ROW('variable = "TOKEN"\nsecret = "API_TOKEN"')}`,
  ].join("\n\n");
  const api = (await parseTomlToCluster(toml)).bundles.find((b) => b.name === "api");
  assert.deepEqual(api.placements[0].secrets.map(({ variable, secret }) => ({ variable, secret })), [{ variable: "TOKEN", secret: "API_TOKEN" }]);
});

const secretRefusals = [
  ["a secrets row on a compose placement that names a key", (t) => t.replace('env = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"', () => `env = "compose"\nkind = "compose"${SECRET_ROW('variable = "DB_PASSWORD"\nsecret = "ORDERS_DB"\nsecretKey = "password"')}`),
    /bundle "orders" placement env "compose": secrets row for variable "DB_PASSWORD" sets secretKey, and compose reads a secret from a variable of the environment it runs in, which holds one value, with no key or version\. Set `secret` to the variable's name/],
  ["a secrets row on a microVM placement", (t) => t
    .replace('entryPoint = "/bin/orders"', () => 'entryPoint = "/bin/orders"\nexecutionMode = "microvm"')
    .replace('kind = "kubernetes"\nmanifest = "orders.yaml"', () => `kind = "microvm"${SECRET_ROW('variable = "DB_PASSWORD"\nsecret = "orders-db"')}`),
    /bundle "orders" placement env "local": kind "microvm" gives a guest no secret: a launch plan carries none, and the only credential path into a microVM is the vault \(confinement\/v1 §5\)\. It takes no `secrets`/],
  ["a secrets row that names no variable", (t) => renamed(t, 'secret = "orders-db"'), /bundle "orders" placement env "local": a secrets row names no variable/],
  ["a secrets row for a variable the bundle does not declare", (t) => renamed(t, 'variable = "DB_PASS"\nsecret = "orders-db"'),
    /bundle "orders" placement env "local": secrets row for variable "DB_PASS": bundle "orders" declares no env row of that name \(it declares: PAYMENTS_URL, LOG_LEVEL, DB_PASSWORD\)/],
  ["a secrets row that gives a variable set as text a key alone", (t) => renamed(t, 'variable = "LOG_LEVEL"\nsecretKey = "level"'),
    /^Error: bundle "orders" placement env "local": secrets row for variable "LOG_LEVEL": env LOG_LEVEL does not read a secret \(it is text\), so write in `secret` the name of the one it is read from here$/],
  ["a secrets row that gives a variable bound to a connection a key alone", (t) => renamed(t, 'variable = "PAYMENTS_URL"\nsecretKey = "url"'),
    /^Error: .*: env PAYMENTS_URL does not read a secret \(it is bound to connection "payments"\), so write in `secret` the name of the one it is read from here$/],
  // Compose gives a secret to the gateway's host alone, whose env row says that it is one.
  ...[["LOG_LEVEL", "it is text"], ["PAYMENTS_URL", 'it is bound to connection "payments"']].map(([variable, is]) => [
    `a secrets row on a compose placement for a variable that reads no secret: ${variable}`,
    (t) => t.replace('manifest = "orders.yaml"', () => `manifest = "orders.yaml"\n\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"${SECRET_ROW(`variable = "${variable}"\nsecret = "VALUE"`)}`),
    new RegExp(`^Error: bundle "orders" placement env "compose": secrets row for variable "${variable}": env ${variable} does not read a secret \\(${is}\\), so there is no secret to name here$`),
  ]),
  ["a secrets row that changes nothing", (t) => renamed(t, 'variable = "DB_PASSWORD"'), /secrets row for variable "DB_PASSWORD" changes nothing: set secret, secretKey, or both/],
  ["two secrets rows for one variable", (t) => renamed(t, `variable = "DB_PASSWORD"\nsecret = "orders-db"${SECRET_ROW('variable = "DB_PASSWORD"\nsecretKey = "password"')}`),
    /secrets row for variable "DB_PASSWORD" is declared more than once: a variable reads one secret in a placement/],
  ["a secrets row holding a control character", (t) => renamed(t, 'variable = "DB_PASSWORD"\nsecret = "orders\\u0007db"'), /secrets row for variable "DB_PASSWORD": secret holds a control character/],
];
for (const [label, edit, pattern] of secretRefusals) {
  test(`cluster.toml refuses by name: ${label}`, async () => {
    const toml = edit(HAND);
    assert.notEqual(toml, HAND);
    await assert.rejects(parseTomlToCluster(toml), pattern);
  });
}

test("a placement's name for a secret holds in its own environment and no other", async () => {
  // prod's row comes first, so a reading that took any placement's row would take prod's.
  const LOCAL = '[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"';
  const PROD = `[[bundles.placements]]\nenv = "prod"\nkind = "cloudRun"\nname = "orders-prod"${SECRET_ROW(`variable = "DB_PASSWORD"\nsecret = "${GCP_SECRET}"\nsecretKey = "3"`)}`;
  const toml = HAND.replace(LOCAL, () => `${PROD}\n\n${LOCAL}`);
  assert.notEqual(toml, HAND);
  const orders = (await parseTomlToCluster(toml)).bundles.find((b) => b.name === "orders");
  assert.deepEqual(orders.placements.map((p) => p.env), ["prod", "local"]);
  const row = orders.kind.external.env.find((r) => r.name === "DB_PASSWORD");
  assert.deepEqual(secretIn(row, orders, "prod"), { secret: GCP_SECRET, key: "3", placed: { secret: true, key: true } });
  for (const env of ["local", "staging", undefined]) {
    assert.deepEqual(secretIn(row, orders, env), { secret: "orders-db", key: "latest", placed: { secret: false, key: false } }, String(env));
  }
  await inDir(toml, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(containerOf(readFileSync(join(dir, "orders.yaml"), "utf8")).env.find((e) => e.name === "DB_PASSWORD").valueFrom, { secretKeyRef: { name: "orders-db", key: "latest" } });
  });
});

// A password that is text on a developer's machine is a secret in the cloud.
// So a placement's row may name a variable whose env row reads no secret, and
// the variable is read from one there (ADR-0074 §4, amendment of 2026-12-31).
const HERE = 'secret = "orders-here"\nsecretKey = "value"';
const readHere = (toml, variable) => toml.replace('manifest = "orders.yaml"', () => `manifest = "orders.yaml"${SECRET_ROW(`variable = "${variable}"\n${HERE}`)}`);

test("a variable that is text, or a connection's address, elsewhere is read from the secret its placement names, on Kubernetes and on Knative", async () => {
  const create = (variable) => `env ${variable}: create Secret "orders-here" with key "value" in namespace "orders". Its value is not in cluster.toml`;
  for (const [label, toml] of [["kubernetes", HAND], ["knative", KNATIVE]]) {
    for (const [variable, elsewhere, asked] of [
      ["LOG_LEVEL", "debug", `  - ${create("LOG_LEVEL")}\n`],
      ["PAYMENTS_URL", "http://", `  - ${create("PAYMENTS_URL")}. cluster.toml says it holds the address of connection "payments", with "/v1" appended: write the address for this placement into it. `],
    ]) {
      const lowered = async (declared) => {
        let text;
        await inDir(declared, async (dir) => {
          await lowerDir({ root: dir, env: "local" });
          text = readFileSync(join(dir, "orders.yaml"), "utf8");
        });
        return { row: containerOf(text).env.filter((e) => e.name === variable), holds: wordsOf(writtenYaml(text)).some((s) => s.includes(elsewhere)), header: `${header(text)}\n` };
      };
      const as = `${variable} on ${label}`;
      const plain = await lowered(toml);
      assert.ok(plain.row[0].value.includes(elsewhere) && plain.holds, as);
      const here = await lowered(readHere(toml, variable));
      assert.deepEqual(here.row, [{ name: variable, valueFrom: { secretKeyRef: { name: "orders-here", key: "value" } } }], as);
      // What it is elsewhere is in no value and no comment of the file.
      assert.equal(here.holds, false, as);
      assert.ok(here.header.includes(asked), here.header);
      assert.equal(here.header.match(new RegExp(`env ${variable}\\b`, "g")).length, 1, here.header);
    }
  }
});

test("a variable read from a secret in one environment is what its env row says in every other", async () => {
  const LOCAL = '[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "orders.yaml"';
  const PROD = `[[bundles.placements]]\nenv = "prod"\nkind = "cloudRun"${["LOG_LEVEL", "PAYMENTS_URL"].map((v) => SECRET_ROW(`variable = "${v}"\n${HERE}`)).join("")}`;
  const toml = HAND.replace(LOCAL, () => `${PROD}\n\n${LOCAL}`);
  assert.notEqual(toml, HAND);
  const { bundles } = await parseTomlToCluster(toml);
  const orders = bundles.find((b) => b.name === "orders");
  const sources = (env) => Object.fromEntries(orders.kind.external.env.map((row) => [row.name, envSource(row, orders, env)]));
  assert.deepEqual(sources("prod"), { PAYMENTS_URL: "secret", LOG_LEVEL: "secret", DB_PASSWORD: "secret" });
  assert.deepEqual([...secretReads(bundles, "prod")], ["PAYMENTS_URL", "LOG_LEVEL"].map((v) => [`orders\u0000${v}`, { secret: "orders-here", key: "value" }])
    .concat([["orders\u0000DB_PASSWORD", { secret: "orders-db", key: "latest" }]]));
  // The secret holds the address of the connection its env row names.
  assert.deepEqual([...secretBorne(bundles, "prod")], [["orders\u0000payments", { secret: "orders-here", env: "PAYMENTS_URL" }]]);
  for (const env of ["local", "staging", undefined]) {
    assert.deepEqual(sources(env), { PAYMENTS_URL: "connection", LOG_LEVEL: "value", DB_PASSWORD: "secret" }, String(env));
    assert.deepEqual([...secretReads(bundles, env).keys()], ["orders\u0000DB_PASSWORD"], String(env));
    assert.deepEqual([...secretBorne(bundles, env)], [], String(env));
  }
  assert.deepEqual(await parseTomlToCluster(clusterToToml(await parseTomlToCluster(toml))), await parseTomlToCluster(toml));
});

test("`cluster k8s` takes such a variable from the Secret its placement names, and says that the address is there", async () => {
  for (const [label, toml] of [["kubernetes", HAND], ["knative", KNATIVE]]) {
    for (const variable of ["LOG_LEVEL", "PAYMENTS_URL"]) {
      await inDir(readHere(toml, variable), async (dir) => {
        await lowerDir({ root: dir, env: "local" });
        const { notes } = await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s") });
        const said = notes.filter((n) => n.text.includes(variable)).map((n) => [n.kind, n.text]);
        assert.deepEqual(said, [
          ["declared", `"orders" container "orders" env ${variable} comes from key "value" of Secret "orders-here", as cluster.toml declares. No manifest read here defines it, so its value is not read`],
          ...(variable === "PAYMENTS_URL"
            ? [["unknown", 'connection "payments" from "orders" to "payments": cluster.toml says its address is in secret "orders-here" (env PAYMENTS_URL), and no value read here names it, so this edge is declared, not observed']]
            : []),
        ], label);
      });
    }
  }
});

test("`cluster k8s` names the secret that holds an address as this environment calls it", async () => {
  const toml = IN_SECRET.replace('manifest = "orders.yaml"', () => `manifest = "orders.yaml"${SECRET_ROW('variable = "PAYMENTS_URL"\nsecret = "payments-url-local"')}`);
  assert.notEqual(toml, IN_SECRET);
  await inDir(toml, async (dir) => {
    await lowerDir({ root: dir, env: "local" });
    assert.deepEqual(containerOf(readFileSync(join(dir, "orders.yaml"), "utf8")).env.find((e) => e.name === "PAYMENTS_URL").valueFrom, { secretKeyRef: { name: "payments-url-local", key: "latest" } });
    const lines = [];
    assert.equal(await clusterMain(["k8s", "--dir", dir, "--env", "local", "--out", join(dir, "k8s")], { log: (l) => lines.push(l), errLog: (l) => lines.push(l) }), 0);
    assert.match(lines.join("\n"), /cluster\.toml says its address is in secret "payments-url-local" \(env PAYMENTS_URL\)/);
  });
});
